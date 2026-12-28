import { z } from 'zod';
import {
  ExecutionModeSchema,
  Sha256HexSchema,
  type ExecutionMode,
} from '@contracts/identity';
import type {
  DeliverableDraftView,
  DeliverableOpportunityView,
  ServerApprovalDecisionView,
  ServerDownloadReceiptView,
  ServerReleaseView,
  ServerReopenVerificationView,
  ServerSessionActorView,
} from './model';

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export type ClientFailureKind =
  | 'revoked'
  | 'forbidden'
  | 'conflict'
  | 'precondition'
  | 'validation'
  | 'gone'
  | 'server'
  | 'network'
  | 'timeout'
  | 'missing_receipt';

export interface ClientFailure {
  ok: false;
  kind: ClientFailureKind;
  status: number;
  code: string;
  message: string;
  requestId: string | null;
  clearClientCache: boolean;
  payload?: unknown;
}

export type ClientResult<T> = { ok: true; status: number; data: T } | ClientFailure;

export interface ApprovalStageConfirmation {
  draftId: string;
  version: number;
  renderedSha256: string;
  confirmationId: string;
  confirmedAt: string;
}

export interface ServerDeliverablesSnapshot {
  actor: ServerSessionActorView;
  executionMode: ExecutionMode;
  sessionPolicyEpoch: number;
  controlEpoch: number;
  opportunities: DeliverableOpportunityView[];
  releases: ServerReleaseView[];
  drafts: DeliverableDraftView[];
}

export interface ApprovedDraftReceiptResult {
  draft: DeliverableDraftView;
  receiptId: string;
  requestId: string | null;
  approvedAt: string;
  reverifiedFromServer: true;
}

export interface ServerRequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  ifMatchVersion?: number;
  idempotencyKey?: string;
  operationId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function randomHex(length: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, length);
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(Math.ceil(length / 2));
    crypto.getRandomValues(bytes);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, length);
  }
  return Math.random().toString(16).slice(2).padEnd(length, '0').slice(0, length);
}

export function createClientIdempotencyKey(prefix: string): string {
  return `idem_${prefix}_${randomHex(16)}`;
}

export function createClientOperationId(prefix: string): string {
  return `op_${prefix}_${randomHex(14)}`;
}

export function createClientConfirmationId(stage: 1 | 2): string {
  return `conf_s${stage}_${randomHex(14)}`;
}

export function createClientDraftId(opportunityId: string): string {
  const shortOpp = opportunityId.replace(/^opp_/, '').replace(/[^a-z0-9_-]/gi, '').toLowerCase();
  return `drf_${shortOpp || 'opp'}_${randomHex(10)}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

/**
 * Strict two-stage confirmation state helpers (non-skippable, bound to exact draftId/version/sha256).
 */
export function beginApprovalStage1(
  draft: DeliverableDraftView,
  nowMs: number = Date.now(),
): ApprovalStageConfirmation | null {
  if (draft.status !== 'draft_pending_review') {
    return null;
  }
  return {
    draftId: draft.draftId,
    version: draft.version,
    renderedSha256: draft.renderedSha256,
    confirmationId: createClientConfirmationId(1),
    confirmedAt: new Date(nowMs).toISOString(),
  };
}

export function completeApprovalStage2(
  draft: DeliverableDraftView,
  stage1: ApprovalStageConfirmation | null,
  nowMs: number = Date.now(),
): ApprovalStageConfirmation | null {
  if (draft.status !== 'draft_pending_review') return null;
  if (!stage1) return null;
  if (
    stage1.draftId !== draft.draftId ||
    stage1.version !== draft.version ||
    stage1.renderedSha256 !== draft.renderedSha256
  ) {
    return null;
  }
  const stage1Ms = Date.parse(stage1.confirmedAt);
  if (!Number.isFinite(stage1Ms)) return null;
  const stage2Ms = Math.max(nowMs, stage1Ms + 1000);
  let confirmationId = createClientConfirmationId(2);
  if (confirmationId === stage1.confirmationId) {
    confirmationId = `${confirmationId}_2`;
  }
  return {
    draftId: draft.draftId,
    version: draft.version,
    renderedSha256: draft.renderedSha256,
    confirmationId,
    confirmedAt: new Date(stage2Ms).toISOString(),
  };
}

export function isApprovalConfirmationReady(
  draft: DeliverableDraftView | null,
  stage1: ApprovalStageConfirmation | null,
  stage2: ApprovalStageConfirmation | null,
): boolean {
  if (!draft || draft.status !== 'draft_pending_review') return false;
  if (!stage1 || !stage2) return false;
  if (
    stage1.draftId !== draft.draftId ||
    stage2.draftId !== draft.draftId ||
    stage1.version !== draft.version ||
    stage2.version !== draft.version ||
    stage1.renderedSha256 !== draft.renderedSha256 ||
    stage2.renderedSha256 !== draft.renderedSha256
  ) {
    return false;
  }
  if (stage1.confirmationId === stage2.confirmationId) return false;
  const t1 = Date.parse(stage1.confirmedAt);
  const t2 = Date.parse(stage2.confirmedAt);
  return Number.isFinite(t1) && Number.isFinite(t2) && t2 > t1;
}

function classifyHttpStatus(status: number, code: string): ClientFailureKind {
  if (status === 401) return 'revoked';
  if (status === 403) return 'forbidden';
  if (status === 409) return 'conflict';
  if (status === 410) return 'gone';
  if (status === 412) return 'precondition';
  if (status === 422 || status === 400) return 'validation';
  if (code.includes('CONFLICT') || code.includes('STALE')) return 'conflict';
  return 'server';
}

export async function requestServerJson(
  path: string,
  options: ServerRequestOptions = {},
): Promise<
  | { ok: true; status: number; headers: Headers; json: unknown }
  | ClientFailure
> {
  if (!path.startsWith('/')) {
    return {
      ok: false,
      kind: 'validation',
      status: 0,
      code: 'SAME_ORIGIN_REQUIRED',
      message: '仅允许访问同源服务端接口路径',
      requestId: null,
      clearClientCache: false,
    };
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Requested-With': 'OpcOrbit-SameOrigin',
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.ifMatchVersion !== undefined) {
    headers['If-Match'] = `"v${options.ifMatchVersion}"`;
  }
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  if (options.operationId) {
    headers['X-Operation-Id'] = options.operationId;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  try {
    const response = await fetchFn(path, {
      method: options.method ?? 'GET',
      credentials: 'same-origin',
      headers,
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsedJson: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = null;
      }
    }

    if (!response.ok) {
      const errObj =
        parsedJson && typeof parsedJson === 'object'
          ? (parsedJson as Record<string, unknown>)
          : null;
      const code =
        typeof errObj?.['code'] === 'string'
          ? errObj['code']
          : `HTTP_${response.status}`;
      const message =
        typeof errObj?.['message'] === 'string' && errObj['message'].trim().length > 0
          ? errObj['message']
          : `服务端返回 HTTP ${response.status}（${response.statusText || '请求未通过'}）`;
      const requestId =
        typeof errObj?.['requestId'] === 'string' ? errObj['requestId'] : null;
      const clearClientCache =
        response.status === 401 || errObj?.['clearClientCache'] === true;

      return {
        ok: false,
        kind: classifyHttpStatus(response.status, code),
        status: response.status,
        code,
        message,
        requestId,
        clearClientCache,
        payload: parsedJson,
      };
    }

    if (parsedJson === null) {
      return {
        ok: false,
        kind: 'missing_receipt',
        status: response.status,
        code: 'INVALID_SERVER_RESPONSE',
        message: '服务端响应体为空或非有效 JSON，拒绝将操作标记为成功。',
        requestId: response.headers.get('x-request-id'),
        clearClientCache: false,
      };
    }

    return {
      ok: true,
      status: response.status,
      headers: response.headers,
      json: parsedJson,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return {
        ok: false,
        kind: 'timeout',
        status: 0,
        code: 'REQUEST_TIMEOUT',
        message: `请求服务端超时（>${Math.round(timeoutMs / 1000)}s），未确认落库，请检查网络并重新拉取服务端状态。`,
        requestId: null,
        clearClientCache: false,
      };
    }
    return {
      ok: false,
      kind: 'network',
      status: 0,
      code: 'NETWORK_UNAVAILABLE',
      message:
        err instanceof Error && err.message
          ? `无法连接服务端（${err.message}），未确认落库，已保持未批状态。`
          : '当前网络断开或无法连接服务端，未确认落库，已保持未批状态。',
      requestId: null,
      clearClientCache: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

// --- Strict Zod Schemas for Authoritative Server Payloads ---

const ServerApprovalDecisionSchema = z.object({
  decisionId: z.string().min(6).max(128),
  receiptId: z.string().min(6).max(128).optional(),
  reviewerActorId: z.string().min(3).max(64),
  approverActorId: z.string().min(3).max(64),
  sodMode: z.enum(['two_person', 'single_person_self_review']),
  selfReviewMarker: z.boolean(),
  approvedVersion: z.number().int().positive(),
  approvedRenderedSha256: Sha256HexSchema,
  approvedAt: z.string().min(10),
  receiptSignature: z.string().min(6).optional(),
});

const ServerDraftRecordSchema = z.object({
  draftId: z.string().min(6).max(128),
  tenantId: z.string().min(3),
  projectId: z.string().min(3),
  opportunityId: z.string().min(3),
  releaseId: z.string().min(6),
  artifactId: z.string().min(6).nullable(),
  version: z.number().int().positive(),
  status: z.enum([
    'draft_rendering',
    'draft_pending_review',
    'returned_for_revision',
    'approved_internal_only',
    'invalidated',
  ]),
  title: z.string().min(1),
  sections: z.array(
    z.object({
      sectionKey: z.enum([
        'service_overview',
        'required_inputs_checklist',
        'deliverable_scope_boundary',
        'internal_review_watermark',
      ]),
      heading: z.string().min(1),
      bodyMarkdown: z.string().min(1),
    }),
  ),
  renderedSha256: Sha256HexSchema,
  evidenceVersion: z.number().int().positive(),
  policyEpoch: z.number().int().nonnegative(),
  returnReason: z.string().nullable(),
  reviewerActorId: z.string().nullable(),
  createdAt: z.string().optional(),
  updatedAt: z.string(),
});

const ServerManagedDraftSchema = z.object({
  record: ServerDraftRecordSchema,
  markdown: z.string().min(1),
  priorDraftId: z.string().nullable().optional(),
  requiredChanges: z.array(z.string()).optional(),
  approvalDecision: ServerApprovalDecisionSchema.nullable(),
});

const ServerManagedReleaseSchema = z.object({
  record: z.object({
    releaseId: z.string().min(6),
    tenantId: z.string().min(3),
    projectId: z.string().min(3),
    opportunityId: z.string().min(3),
    fields: z.object({
      serviceName: z.string().min(1),
      requiredInputs: z.array(z.string().min(1)).min(1),
      deliverableScope: z.string().min(1),
    }),
    threeFieldValueDigest: Sha256HexSchema,
    approverId: z.string().min(3),
    evidenceVersion: z.number().int().positive(),
    policyEpoch: z.number().int().nonnegative(),
    status: z.enum(['active', 'invalidated', 'expired', 'revoked']),
    issuedAt: z.string(),
    expiresAt: z.string(),
  }),
  version: z.number().int().positive(),
  serverReceiptId: z.string().min(6).nullable().optional(),
  sodMode: z.enum(['two_person', 'single_person_self_review']),
  sodAuditTrail: z.object({
    selfReviewMarker: z.boolean(),
    stage1ConfirmationId: z.string(),
    stage2ConfirmationId: z.string(),
  }),
});

// Codex P2-02 + Grok P2-4: Unknown-outcome idempotency key reuse cache
const pendingApprovalMutationKeys = new Map<
  string,
  { operationId: string; idempotencyKey: string }
>();

export function clearPendingApprovalIdempotencyKeys(): void {
  pendingApprovalMutationKeys.clear();
}

function acquirePendingMutationKey(
  cacheKey: string,
  prefix: string,
): { operationId: string; idempotencyKey: string } {
  const existing = pendingApprovalMutationKeys.get(cacheKey);
  if (existing) return existing;
  const fresh = {
    operationId: createClientOperationId(prefix),
    idempotencyKey: createClientIdempotencyKey(prefix),
  };
  pendingApprovalMutationKeys.set(cacheKey, fresh);
  return fresh;
}

function isUnknownTransportOutcome(res: {
  ok: false;
  kind: string;
  status: number;
}): boolean {
  return (
    res.kind === 'timeout' ||
    res.kind === 'network' ||
    res.status === 0 ||
    res.status >= 500
  );
}

const SessionGetEnvelopeSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().optional(),
  meta: z
    .object({
      policyEpoch: z.number().int().nonnegative().optional(),
      controlEpoch: z.number().int().nonnegative().optional(),
    })
    .optional(),
  data: z.object({
    actor: z.object({
      actorId: z.string(),
      tenantId: z.string(),
      displayName: z.string(),
      role: z.string(),
      allowedProjectIds: z.array(z.string()),
    }),
    session: z
      .object({
        policyEpoch: z.number().int().nonnegative(),
        controlEpoch: z.number().int().nonnegative(),
      })
      .nullable()
      .optional(),
    executionMode: ExecutionModeSchema,
  }),
});

const OpportunitiesGetEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    opportunities: z.array(
      z.object({
        opportunityId: z.string(),
        projectId: z.string(),
        title: z.string(),
        evidenceVersion: z.number().int().positive(),
        policyEpoch: z.number().int().nonnegative(),
        controlEpoch: z.number().int().positive().optional(),
        buyerVerified: z.boolean(),
        missingEvidence: z
          .array(
            z.object({
              description: z.string(),
              blocksStage04Release: z.boolean(),
            }),
          )
          .optional(),
      }),
    ),
  }),
});

const ReleasesGetEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    releases: z.array(ServerManagedReleaseSchema),
  }),
});

const DeliverablesGetEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    deliverables: z.array(ServerManagedDraftSchema),
  }),
});

const DeliverableSingleGetEnvelopeSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().optional(),
  data: z.object({
    deliverable: ServerManagedDraftSchema,
  }),
});

const ApproveSuccessEnvelopeSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().optional(),
  data: z.object({
    approvalSigned: z.literal(true),
    deliverable: ServerManagedDraftSchema,
    externalMessagesSent: z.literal(0).optional(),
    serverReceipt: z.object({
      receiptId: z.string().min(6),
      signature: z.string().min(6).optional(),
    }),
  }),
});

const DownloadArtifactEnvelopeSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().optional(),
  data: z.object({
    artifact: z.object({
      artifactId: z.string().min(6),
      releaseId: z.string().min(6),
      sha256Digest: Sha256HexSchema,
      byteLength: z.number().int().positive(),
      approvalStatus: z.string(),
    }),
    contentUtf8: z.string().min(1),
    receipt: z.object({
      serverReleaseReceiptId: z.string().min(6).max(128),
      artifactId: z.string().min(6),
      releaseId: z.string().min(6),
      serverReleasedSha256: Sha256HexSchema,
      byteLength: z.number().int().positive(),
      serverReceiptOnlyDoesNotProveLocalSave: z.literal(true),
      issuedAt: z.string().min(10),
    }),
  }),
});

const VerifyReopenEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    verification: z.object({
      artifactId: z.string(),
      releaseId: z.string(),
      serverReleaseReceiptId: z.string().min(6),
      serverReleasedSha256: Sha256HexSchema,
      reopenedLocalSha256: Sha256HexSchema,
      reopenedByteLength: z.number().int().positive(),
      serverReceiptOnlyDoesNotProveLocalSave: z.literal(true),
      verified: z.boolean(),
      verifiedAt: z.string(),
    }),
  }),
});

export function mapServerReleaseToView(
  raw: z.infer<typeof ServerManagedReleaseSchema>,
): ServerReleaseView {
  return {
    releaseId: raw.record.releaseId,
    tenantId: raw.record.tenantId,
    projectId: raw.record.projectId,
    opportunityId: raw.record.opportunityId,
    approverId: raw.record.approverId,
    serviceName: raw.record.fields.serviceName,
    requiredInputs: [...raw.record.fields.requiredInputs],
    deliverableScope: raw.record.fields.deliverableScope,
    threeFieldValueDigest: raw.record.threeFieldValueDigest,
    evidenceVersion: raw.record.evidenceVersion,
    policyEpoch: raw.record.policyEpoch,
    status: raw.record.status,
    version: raw.version,
    sodMode: raw.sodMode,
    selfReviewMarker: raw.sodAuditTrail.selfReviewMarker,
    issuedAt: raw.record.issuedAt,
    expiresAt: raw.record.expiresAt,
  };
}

export function mapServerDraftToView(
  raw: z.infer<typeof ServerManagedDraftSchema>,
  releasesById?: ReadonlyMap<string, ServerReleaseView>,
): DeliverableDraftView {
  const rel = releasesById?.get(raw.record.releaseId);
  const approvalDecision: ServerApprovalDecisionView | null =
    raw.approvalDecision
      ? {
          decisionId: raw.approvalDecision.decisionId,
          receiptId: raw.approvalDecision.receiptId?.trim() || null,
          reviewerActorId: raw.approvalDecision.reviewerActorId,
          approverActorId: raw.approvalDecision.approverActorId,
          sodMode: raw.approvalDecision.sodMode,
          selfReviewMarker: raw.approvalDecision.selfReviewMarker,
          approvedVersion: raw.approvalDecision.approvedVersion,
          approvedRenderedSha256: raw.approvalDecision.approvedRenderedSha256,
          approvedAt: raw.approvalDecision.approvedAt,
          receiptSignature: raw.approvalDecision.receiptSignature ?? null,
        }
      : null;

  const isSingle =
    approvalDecision?.sodMode === 'single_person_self_review' ||
    rel?.sodMode === 'single_person_self_review';

  const normalizedStatus: DeliverableDraftView['status'] =
    raw.record.status === 'draft_rendering'
      ? 'draft_pending_review'
      : raw.record.status;

  return {
    draftId: raw.record.draftId,
    projectId: raw.record.projectId,
    opportunityId: raw.record.opportunityId,
    releaseId: raw.record.releaseId,
    artifactId: raw.record.artifactId ?? '',
    version: raw.record.version,
    evidenceVersion: raw.record.evidenceVersion,
    policyEpoch: raw.record.policyEpoch,
    status: normalizedStatus,
    title: raw.record.title,
    sections: raw.record.sections.map((sec) => ({
      sectionKey: sec.sectionKey,
      heading: sec.heading,
      bodyMarkdown: sec.bodyMarkdown,
    })),
    markdown: raw.markdown,
    renderedSha256: raw.record.renderedSha256,
    returnReason: raw.record.returnReason,
    requiredChanges: raw.requiredChanges ?? [],
    approverActorId:
      approvalDecision?.approverActorId ?? rel?.approverId ?? 'approver_a',
    approverName:
      approvalDecision?.approverActorId ?? rel?.approverId ?? 'approver_a',
    reviewerName: raw.record.reviewerActorId,
    sodModeLabel: isSingle ? '小微单人自审（已标记）' : '默认双人分权复核',
    selfReviewMarker: Boolean(
      approvalDecision?.selfReviewMarker ?? rel?.selfReviewMarker ?? false,
    ),
    updatedAt: raw.record.updatedAt,
    approvalDecision,
    persistedOnServer: true,
  };
}

/**
 * Validates that an approval HTTP 200 payload contains a real, integrity-bound
 * server persistence receipt matching the exact draft, version, and SHA-256.
 */
export function validateApprovalResponsePayload(params: {
  payload: unknown;
  expectedDraftId: string;
  expectedVersion: number;
  expectedRenderedSha256: string;
  releasesById?: ReadonlyMap<string, ServerReleaseView>;
}):
  | {
      ok: true;
      draft: DeliverableDraftView;
      receiptId: string;
      requestId: string | null;
      approvedAt: string;
    }
  | ClientFailure {
  const parsed = ApproveSuccessEnvelopeSchema.safeParse(params.payload);
  if (!parsed.success) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: 200,
      code: 'MISSING_SERVER_APPROVAL_RECEIPT',
      message:
        '服务端审批响应缺少合法的落库结构或回执字段，拒绝将稿件标记为已批准。',
      requestId: null,
      clearClientCache: false,
    };
  }

  const { deliverable, serverReceipt } = parsed.data.data;
  const rec = deliverable.record;
  const decision = deliverable.approvalDecision;

  if (rec.status !== 'approved_internal_only') {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: 200,
      code: 'SERVER_STATUS_NOT_APPROVED',
      message: `服务端返回状态为 ${rec.status} 而非 approved_internal_only，拒绝标记为已批准。`,
      requestId: parsed.data.requestId ?? null,
      clearClientCache: false,
    };
  }

  if (
    rec.draftId !== params.expectedDraftId ||
    rec.version !== params.expectedVersion ||
    rec.renderedSha256 !== params.expectedRenderedSha256
  ) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: 200,
      code: 'APPROVAL_TARGET_MISMATCH',
      message:
        '服务端返回的草稿编号、版本或 SHA-256 摘要与本次待批目标不一致，已阻断状态切换。',
      requestId: parsed.data.requestId ?? null,
      clearClientCache: false,
    };
  }

  if (
    !decision ||
    decision.decisionId.trim().length < 6 ||
    decision.approvedVersion !== params.expectedVersion ||
    decision.approvedRenderedSha256 !== params.expectedRenderedSha256
  ) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: 200,
      code: 'MISSING_SERVER_APPROVAL_RECEIPT',
      message:
        '服务端响应缺少有效的真落库审批回执（decisionId 或绑定摘要缺失），绝不伪造回执或标记已批准。',
      requestId: parsed.data.requestId ?? null,
      clearClientCache: false,
    };
  }

  const receiptId = serverReceipt.receiptId.trim();
  if (
    receiptId.length < 6 ||
    (decision.receiptId && decision.receiptId.trim() !== receiptId)
  ) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: 200,
      code: 'MISSING_SERVER_APPROVAL_RECEIPT',
      message:
        '服务端响应缺少一致的 serverReceipt.receiptId，拒绝用 decisionId 冒充持久化回执。',
      requestId: parsed.data.requestId ?? null,
      clearClientCache: false,
    };
  }

  return {
    ok: true,
    draft: mapServerDraftToView(deliverable, params.releasesById),
    receiptId,
    requestId: parsed.data.requestId ?? null,
    approvedAt: decision.approvedAt,
  };
}

export async function fetchDeliverablesServerSnapshot(opts?: {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<ServerDeliverablesSnapshot>> {
  const reqOpts: ServerRequestOptions = {
    method: 'GET',
    fetchImpl: opts?.fetchImpl,
    timeoutMs: opts?.timeoutMs,
  };

  const [sessionRes, oppRes, relRes, drfRes] = await Promise.all([
    requestServerJson('/api/v1/session', reqOpts),
    requestServerJson('/api/v1/opportunities', reqOpts),
    requestServerJson('/api/v1/releases', reqOpts),
    requestServerJson('/api/v1/deliverables', reqOpts),
  ]);

  if (!sessionRes.ok) return sessionRes;
  if (!oppRes.ok) return oppRes;
  if (!relRes.ok) return relRes;
  if (!drfRes.ok) return drfRes;

  const parsedSession = SessionGetEnvelopeSchema.safeParse(sessionRes.json);
  const parsedOpps = OpportunitiesGetEnvelopeSchema.safeParse(oppRes.json);
  const parsedRels = ReleasesGetEnvelopeSchema.safeParse(relRes.json);
  const parsedDrafts = DeliverablesGetEnvelopeSchema.safeParse(drfRes.json);

  if (
    !parsedSession.success ||
    !parsedOpps.success ||
    !parsedRels.success ||
    !parsedDrafts.success
  ) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: 200,
      code: 'INVALID_SERVER_SNAPSHOT',
      message: '服务端返回的交付件或放行状态结构校验失败，请重试拉取。',
      requestId: null,
      clearClientCache: false,
    };
  }

  const releases = parsedRels.data.data.releases.map(mapServerReleaseToView);
  const releasesById = new Map(releases.map((r) => [r.releaseId, r]));
  const drafts = parsedDrafts.data.data.deliverables
    .map((d) => mapServerDraftToView(d, releasesById))
    .sort((a, b) => a.version - b.version || a.updatedAt.localeCompare(b.updatedAt));

  const opportunities: DeliverableOpportunityView[] =
    parsedOpps.data.data.opportunities.map((opp) => {
      const oppReleases = releases.filter(
        (r) => r.opportunityId === opp.opportunityId,
      );
      const activeRel =
        oppReleases.find((r) => r.status === 'active') ??
        oppReleases[oppReleases.length - 1] ??
        null;
      const oppDrafts = drafts.filter(
        (d) => d.opportunityId === opp.opportunityId,
      );
      const latestDraft = oppDrafts[oppDrafts.length - 1] ?? null;
      const blocking = opp.missingEvidence?.find((m) => m.blocksStage04Release);

      return {
        opportunityId: opp.opportunityId,
        projectId: opp.projectId,
        title: opp.title,
        evidenceVersion: opp.evidenceVersion,
        policyEpoch: opp.policyEpoch,
        controlEpoch:
          opp.controlEpoch ??
          parsedSession.data.data.session?.controlEpoch ??
          parsedSession.data.meta?.controlEpoch ??
          1,
        buyerVerified: opp.buyerVerified,
        missingBlockingDescription: blocking?.description ?? null,
        defaultServiceName:
          activeRel?.serviceName ?? `${opp.title} · 内部核对服务`,
        defaultRequiredInputs: activeRel?.requiredInputs ?? [
          '脱敏台账摘要',
          '范围核对清单',
        ],
        defaultDeliverableScope:
          activeRel?.deliverableScope ?? '内部品牌单页草稿（仅限内部审阅）',
        activeReleaseId: activeRel?.releaseId ?? null,
        activeReleaseStatus: activeRel?.status ?? 'invalidated',
        activeArtifactId: latestDraft?.artifactId || null,
        activeArtifactStatus: latestDraft?.status ?? 'draft_pending_review',
      };
    });

  return {
    ok: true,
    status: 200,
    data: {
      actor: parsedSession.data.data.actor,
      executionMode: parsedSession.data.data.executionMode,
      sessionPolicyEpoch:
        parsedSession.data.data.session?.policyEpoch ??
        parsedSession.data.meta?.policyEpoch ??
        1,
      controlEpoch:
        parsedSession.data.data.session?.controlEpoch ??
        parsedSession.data.meta?.controlEpoch ??
        1,
      opportunities,
      releases,
      drafts,
    },
  };
}

/**
 * Real two-stage confirmed approval call -> strict receipt check -> mandatory server re-read.
 */
export async function submitDeliverableApproval(params: {
  draft: DeliverableDraftView;
  currentActorId: string;
  releaseApproverActorId: string;
  expectedControlEpoch: number;
  singlePersonMode: boolean;
  singlePersonOptInAt: string | null;
  stage1: ApprovalStageConfirmation | null;
  stage2: ApprovalStageConfirmation | null;
  releasesById?: ReadonlyMap<string, ServerReleaseView>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<ApprovedDraftReceiptResult>> {
  if (!isApprovalConfirmationReady(params.draft, params.stage1, params.stage2)) {
    return {
      ok: false,
      kind: 'validation',
      status: 422,
      code: 'TWO_STAGE_CONFIRMATION_REQUIRED',
      message: '必须依次完成两阶段显式确认（不可跳步）后才可提交服务端审批。',
      requestId: null,
      clearClientCache: false,
    };
  }

  // Codex P0-04: expectedControlEpoch is strictly mandatory (fail closed; never omit or silently default!)
  if (
    typeof params.expectedControlEpoch !== 'number' ||
    !Number.isInteger(params.expectedControlEpoch) ||
    params.expectedControlEpoch < 1
  ) {
    return {
      ok: false,
      kind: 'validation',
      status: 422,
      code: 'CONTROL_EPOCH_REQUIRED',
      message:
        '缺少有效的服务端控制纪元（expectedControlEpoch），请先重新拉取服务端状态后再提交审批。',
      requestId: null,
      clearClientCache: false,
    };
  }

  const stage1 = params.stage1!;
  const stage2 = params.stage2!;
  // Codex P2-02 + Grok P2-4: Reuse exact (operationId, idempotencyKey) across unknown-outcome retries
  const retryCacheKey = `approve:${params.draft.draftId}:v${params.draft.version}:${params.draft.renderedSha256}:${params.expectedControlEpoch}:${stage1.confirmationId}:${stage2.confirmationId}`;
  const { operationId, idempotencyKey } = acquirePendingMutationKey(
    retryCacheKey,
    'approve',
  );

  const stage1ActorId = params.singlePersonMode
    ? params.currentActorId
    : params.releaseApproverActorId;
  const stage2ActorId = params.currentActorId;

  const optInAt = params.singlePersonMode
    ? (() => {
        const s1Ms = Date.parse(stage1.confirmedAt);
        const rawMs = params.singlePersonOptInAt
          ? Date.parse(params.singlePersonOptInAt)
          : NaN;
        if (Number.isFinite(rawMs) && rawMs <= s1Ms) {
          return params.singlePersonOptInAt;
        }
        return new Date(Math.max(0, s1Ms - 1000)).toISOString();
      })()
    : null;

  const writeRes = await requestServerJson(
    `/api/v1/deliverables/${encodeURIComponent(params.draft.draftId)}/approve`,
    {
      method: 'POST',
      ifMatchVersion: params.draft.version,
      idempotencyKey,
      operationId,
      timeoutMs: params.timeoutMs,
      fetchImpl: params.fetchImpl,
      body: {
        operationId,
        projectId: params.draft.projectId,
        opportunityId: params.draft.opportunityId,
        expectedPolicyEpoch: params.draft.policyEpoch,
        policyEpoch: params.draft.policyEpoch,
        expectedControlEpoch: params.expectedControlEpoch,
        evidenceVersion: params.draft.evidenceVersion,
        expectedRenderedSha256: params.draft.renderedSha256,
        ifMatchVersion: params.draft.version,
        smeSinglePersonModeEnabled: params.singlePersonMode,
        requestSinglePersonSelfReview: params.singlePersonMode,
        singlePersonModeOptInAt: optInAt,
        stage1Confirmation: {
          confirmationId: stage1.confirmationId,
          actorId: stage1ActorId,
          stage: 1,
          actionSummary: `第一阶段核认稿件 ${params.draft.draftId} v${params.draft.version} 渲染摘要`,
          confirmedAt: stage1.confirmedAt,
        },
        stage2Confirmation: {
          confirmationId: stage2.confirmationId,
          actorId: stage2ActorId,
          stage: 2,
          actionSummary: `第二阶段独立内部核准 ${params.draft.draftId} v${params.draft.version}（禁止外发）`,
          confirmedAt: stage2.confirmedAt,
        },
        externalSend: false,
      },
    },
  );

  if (!writeRes.ok) {
    if (!isUnknownTransportOutcome(writeRes)) {
      pendingApprovalMutationKeys.delete(retryCacheKey);
    }
    return writeRes;
  }

  pendingApprovalMutationKeys.delete(retryCacheKey);

  const validatedWrite = validateApprovalResponsePayload({
    payload: writeRes.json,
    expectedDraftId: params.draft.draftId,
    expectedVersion: params.draft.version,
    expectedRenderedSha256: params.draft.renderedSha256,
    releasesById: params.releasesById,
  });

  if (!validatedWrite.ok) {
    return validatedWrite;
  }

  // Mandatory authoritative server re-read after approval write
  const rereadRes = await requestServerJson(
    `/api/v1/deliverables/${encodeURIComponent(params.draft.draftId)}`,
    {
      method: 'GET',
      timeoutMs: params.timeoutMs,
      fetchImpl: params.fetchImpl,
    },
  );

  if (!rereadRes.ok) {
    return {
      ok: false,
      kind: rereadRes.kind,
      status: rereadRes.status,
      code: 'POST_APPROVAL_REREAD_FAILED',
      message: `审批写入后重读服务端权威状态失败（${rereadRes.message}），在重读核实前不展示已落库批准。`,
      requestId: rereadRes.requestId ?? validatedWrite.requestId,
      clearClientCache: rereadRes.clearClientCache,
    };
  }

  const parsedReread = DeliverableSingleGetEnvelopeSchema.safeParse(
    rereadRes.json,
  );
  if (!parsedReread.success) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: rereadRes.status,
      code: 'POST_APPROVAL_REREAD_INVALID',
      message: '重读服务端交付件状态结构异常，未确认落库批准，请点击重新拉取。',
      requestId: validatedWrite.requestId,
      clearClientCache: false,
    };
  }

  const rereadDraft = parsedReread.data.data.deliverable;
  const rereadReceiptId = rereadDraft.approvalDecision?.receiptId?.trim() || null;
  if (
    rereadDraft.record.status !== 'approved_internal_only' ||
    rereadDraft.record.version !== params.draft.version ||
    rereadDraft.record.renderedSha256 !== params.draft.renderedSha256 ||
    !rereadDraft.approvalDecision ||
    rereadDraft.approvalDecision.decisionId.trim().length < 6 ||
    !rereadReceiptId ||
    rereadReceiptId !== validatedWrite.receiptId
  ) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: rereadRes.status,
      code: 'POST_APPROVAL_STATE_NOT_PERSISTED',
      message:
        '服务端重读结果未确认已批准落库状态或 serverReceipt.receiptId 不一致，已保持未批状态。',
      requestId: parsedReread.data.requestId ?? validatedWrite.requestId,
      clearClientCache: false,
    };
  }

  return {
    ok: true,
    status: 200,
    data: {
      draft: mapServerDraftToView(rereadDraft, params.releasesById),
      receiptId: validatedWrite.receiptId,
      requestId: validatedWrite.requestId,
      approvedAt: validatedWrite.approvedAt,
      reverifiedFromServer: true,
    },
  };
}

/**
 * Real server artifact download & server release receipt verification.
 * Never forges a receipt locally.
 */
export async function requestServerDownloadReceipt(params: {
  artifactId: string;
  releaseId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<ServerDownloadReceiptView>> {
  if (!params.artifactId) {
    return {
      ok: false,
      kind: 'validation',
      status: 422,
      code: 'MISSING_ARTIFACT_ID',
      message: '当前草稿尚未绑定服务端不可变产物编号，禁止放行下载。',
      requestId: null,
      clearClientCache: false,
    };
  }

  const res = await requestServerJson(
    `/api/v1/artifacts/${encodeURIComponent(params.artifactId)}?mode=download`,
    {
      method: 'GET',
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    },
  );
  if (!res.ok) return res;

  const parsed = DownloadArtifactEnvelopeSchema.safeParse(res.json);
  if (!parsed.success) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: res.status,
      code: 'MISSING_SERVER_RELEASE_RECEIPT',
      message:
        '服务端下载响应缺少有效的服务端放行回执（serverReleaseReceiptId），禁止放行或本地伪造回执。',
      requestId: res.headers.get('x-request-id'),
      clearClientCache: false,
    };
  }

  const { artifact, contentUtf8, receipt } = parsed.data.data;
  const headerReceipt = res.headers.get('x-server-release-receipt');
  if (headerReceipt && headerReceipt !== receipt.serverReleaseReceiptId) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: res.status,
      code: 'RECEIPT_HEADER_MISMATCH',
      message: '服务端响应头与正文的放行回执号不一致，已拒绝本次放行下载。',
      requestId: parsed.data.requestId ?? null,
      clearClientCache: false,
    };
  }

  if (
    receipt.artifactId !== params.artifactId ||
    receipt.releaseId !== params.releaseId ||
    receipt.serverReleasedSha256 !== artifact.sha256Digest
  ) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: res.status,
      code: 'RECEIPT_TARGET_MISMATCH',
      message: '服务端放行回执与当前交付件编号或 SHA-256 摘要不匹配，已阻断下载。',
      requestId: parsed.data.requestId ?? null,
      clearClientCache: false,
    };
  }

  return {
    ok: true,
    status: res.status,
    data: {
      receiptId: receipt.serverReleaseReceiptId,
      artifactId: receipt.artifactId,
      releaseId: receipt.releaseId,
      releasedSha256: receipt.serverReleasedSha256,
      byteLength: receipt.byteLength,
      releasedAt: receipt.issuedAt,
      contentUtf8,
      requestId: parsed.data.requestId ?? null,
    },
  };
}

export async function submitServerReopenVerification(params: {
  artifactId: string;
  releaseId: string;
  serverReleaseReceiptId: string;
  reopenedBytes: Uint8Array;
  label: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<ServerReopenVerificationView>> {
  const operationId = createClientOperationId('reopen');
  const idempotencyKey = createClientIdempotencyKey('reopen');

  const res = await requestServerJson(
    `/api/v1/artifacts/${encodeURIComponent(params.artifactId)}/verify-reopen`,
    {
      method: 'POST',
      idempotencyKey,
      operationId,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      body: {
        operationId,
        releaseId: params.releaseId,
        serverReleaseReceiptId: params.serverReleaseReceiptId,
        reopenedContentBase64: bytesToBase64(params.reopenedBytes),
      },
    },
  );
  if (!res.ok) {
    // W0-A fail-closed contract: tampered bytes return HTTP 409 DIGEST_MISMATCH with data.verification (verified=false)
    if (res.status === 409 && res.code === 'DIGEST_MISMATCH' && res.payload) {
      const tamperEnvelope = z
        .object({
          ok: z.literal(false),
          code: z.literal('DIGEST_MISMATCH'),
          data: z.object({
            verification: VerifyReopenEnvelopeSchema.shape.data.shape.verification,
          }),
        })
        .safeParse(res.payload);
      if (
        tamperEnvelope.success &&
        tamperEnvelope.data.data.verification.serverReleaseReceiptId ===
          params.serverReleaseReceiptId &&
        tamperEnvelope.data.data.verification.verified === false
      ) {
        const v = tamperEnvelope.data.data.verification;
        return {
          ok: true,
          status: 409,
          data: {
            verified: false,
            localSha256: v.reopenedLocalSha256,
            byteLength: v.reopenedByteLength,
            receiptId: v.serverReleaseReceiptId,
            verifiedAt: v.verifiedAt,
            message: `${params.label}：服务端重开校验失败（HTTP 409 DIGEST_MISMATCH · 回执 ${v.serverReleaseReceiptId}），本地文件 SHA-256 与服务端放行摘要不一致，禁止标记为已安全保存！`,
          },
        };
      }
    }
    return res;
  }

  const parsed = VerifyReopenEnvelopeSchema.safeParse(res.json);
  if (
    !parsed.success ||
    parsed.data.data.verification.serverReleaseReceiptId !==
      params.serverReleaseReceiptId
  ) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: res.status,
      code: 'INVALID_REOPEN_VERIFICATION_RESPONSE',
      message: '服务端重开校验回执缺失或回执号不匹配，禁止标记为已核验通过。',
      requestId: null,
      clearClientCache: false,
    };
  }

  const v = parsed.data.data.verification;
  return {
    ok: true,
    status: res.status,
    data: {
      verified: v.verified,
      localSha256: v.reopenedLocalSha256,
      byteLength: v.reopenedByteLength,
      receiptId: v.serverReleaseReceiptId,
      verifiedAt: v.verifiedAt,
      message: v.verified
        ? `${params.label}：服务端重开校验通过（回执 ${v.serverReleaseReceiptId}），本地文件 SHA-256 与服务端放行摘要完全一致。`
        : `${params.label}：服务端重开校验失败（回执 ${v.serverReleaseReceiptId}），本地文件 SHA-256 与服务端放行摘要不一致，禁止标记为已安全保存！`,
    },
  };
}

export async function submitIssueReleaseAndGenerateDraft(params: {
  opportunity: DeliverableOpportunityView;
  currentActor: ServerSessionActorView;
  reviewerActorId: string;
  expectedControlEpoch?: number;
  fields: {
    serviceName: string;
    requiredInputs: string[];
    deliverableScope: string;
  };
  checklist: {
    serviceNameApproved: boolean;
    requiredInputsApproved: boolean;
    deliverableScopeApproved: boolean;
    expiresAtReviewed: boolean;
  };
  singlePersonMode: boolean;
  singlePersonOptInAt: string | null;
  stage1ConfirmedAt: string;
  stage2ConfirmedAt: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<
  ClientResult<{
    release: ServerReleaseView;
    draft: DeliverableDraftView;
    serverReceiptId: string;
  }>
> {
  // Codex P0-04: Require authoritative positive integer expectedControlEpoch (never default to 1!)
  const expectedControlEpoch =
    params.expectedControlEpoch ?? params.opportunity.controlEpoch;
  if (
    typeof expectedControlEpoch !== 'number' ||
    !Number.isInteger(expectedControlEpoch) ||
    expectedControlEpoch < 1
  ) {
    return {
      ok: false,
      kind: 'validation',
      status: 422,
      code: 'CONTROL_EPOCH_REQUIRED',
      message:
        '缺少有效的服务端商机控制纪元（expectedControlEpoch），请先重新拉取服务端状态后再签发 03→04 放行许可。',
      requestId: null,
      clearClientCache: false,
    };
  }

  // Codex P2-02 + Grok P2-4: Reuse exact (operationId, idempotencyKey) across unknown-outcome retries
  const releaseCacheKey = `release:${params.opportunity.opportunityId}:v${params.opportunity.evidenceVersion}:e${expectedControlEpoch}:${params.fields.serviceName}:${params.stage1ConfirmedAt}:${params.stage2ConfirmedAt}`;
  const { operationId: relOperationId, idempotencyKey: relIdemKey } =
    acquirePendingMutationKey(releaseCacheKey, 'release');

  const stage1Ms = Date.parse(params.stage1ConfirmedAt);
  const optInAt = params.singlePersonMode
    ? (() => {
        const rawMs = params.singlePersonOptInAt
          ? Date.parse(params.singlePersonOptInAt)
          : NaN;
        if (Number.isFinite(rawMs) && rawMs <= stage1Ms) {
          return params.singlePersonOptInAt;
        }
        return new Date(Math.max(0, stage1Ms - 1000)).toISOString();
      })()
    : null;

  const relRes = await requestServerJson('/api/v1/releases', {
    method: 'POST',
    ifMatchVersion: params.opportunity.evidenceVersion,
    idempotencyKey: relIdemKey,
    operationId: relOperationId,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
    body: {
      operationId: relOperationId,
      projectId: params.opportunity.projectId,
      opportunityId: params.opportunity.opportunityId,
      issuer: 'main_ts_control_plane',
      fields: params.fields,
      checklist: params.checklist,
      purpose: 'release_issue_03_to_04',
      expectedEvidenceVersion: params.opportunity.evidenceVersion,
      expectedControlEpoch,
      reviewerActorId: params.singlePersonMode
        ? params.currentActor.actorId
        : params.reviewerActorId,
      smeSinglePersonModeEnabled: params.singlePersonMode,
      requestSinglePersonSelfReview: params.singlePersonMode,
      singlePersonModeOptInAt: optInAt,
      stage1Confirmation: {
        confirmationId: createClientConfirmationId(1),
        actorId: params.currentActor.actorId,
        stage: 1,
        actionSummary: `第一阶段核认 ${params.opportunity.opportunityId} 三字段摘要`,
        confirmedAt: params.stage1ConfirmedAt,
      },
      stage2Confirmation: {
        confirmationId: createClientConfirmationId(2),
        actorId: params.singlePersonMode
          ? params.currentActor.actorId
          : params.reviewerActorId,
        stage: 2,
        actionSummary: `第二阶段独立确认签发 ${params.opportunity.opportunityId} 素材放行许可`,
        confirmedAt: params.stage2ConfirmedAt,
      },
    },
  });

  if (!relRes.ok) {
    if (!isUnknownTransportOutcome(relRes)) {
      pendingApprovalMutationKeys.delete(releaseCacheKey);
    }
    return relRes;
  }

  pendingApprovalMutationKeys.delete(releaseCacheKey);

  // Codex P1-05: Strictly require approvalSigned === true, serverReceipt.receiptId (^rel_rcpt_),
  // and exact parity with release.serverReceiptId BEFORE creating any draft!
  const relEnvelope = z
    .object({
      ok: z.literal(true),
      data: z.object({
        approvalSigned: z.literal(true),
        serverReceipt: z.object({
          receiptId: z.string().regex(/^rel_rcpt_[a-zA-Z0-9_-]{4,}$/),
        }),
        release: ServerManagedReleaseSchema,
      }),
    })
    .safeParse(relRes.json);

  if (!relEnvelope.success) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: relRes.status,
      code: 'MISSING_SERVER_RELEASE_RECEIPT',
      message:
        '服务端放行响应缺少 approvalSigned=true 或持久化 serverReceipt.receiptId，拒绝展示放行成功或继续起稿。',
      requestId: null,
      clearClientCache: false,
    };
  }

  const serverReceiptId = relEnvelope.data.data.serverReceipt.receiptId.trim();
  const managedReleaseReceiptId =
    relEnvelope.data.data.release.serverReceiptId?.trim() ?? null;
  if (
    !managedReleaseReceiptId ||
    managedReleaseReceiptId !== serverReceiptId
  ) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: relRes.status,
      code: 'SERVER_RELEASE_RECEIPT_MISMATCH',
      message:
        '服务端放行许可 release.serverReceiptId 与 serverReceipt.receiptId 不一致，已阻断后续草稿生成。',
      requestId: null,
      clearClientCache: false,
    };
  }

  const releaseView = mapServerReleaseToView(relEnvelope.data.data.release);
  const draftRes = await submitGenerateDraftFromRelease({
    release: releaseView,
    requestedByActorId: params.currentActor.actorId,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });

  if (!draftRes.ok) return draftRes;

  return {
    ok: true,
    status: 201,
    data: {
      release: releaseView,
      draft: draftRes.data,
      serverReceiptId,
    },
  };
}

export async function submitGenerateDraftFromRelease(params: {
  release: ServerReleaseView;
  requestedByActorId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<DeliverableDraftView>> {
  const operationId = createClientOperationId('render');
  const idempotencyKey = createClientIdempotencyKey('render');
  const draftId = createClientDraftId(params.release.opportunityId);

  const res = await requestServerJson('/api/v1/deliverables', {
    method: 'POST',
    idempotencyKey,
    operationId,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
    body: {
      operationId,
      draftId,
      tenantId: params.release.tenantId,
      projectId: params.release.projectId,
      opportunityId: params.release.opportunityId,
      releaseId: params.release.releaseId,
      threeFieldValueDigest: params.release.threeFieldValueDigest,
      approvedFields: {
        serviceName: params.release.serviceName,
        requiredInputs: params.release.requiredInputs,
        deliverableScope: params.release.deliverableScope,
      },
      evidenceVersion: params.release.evidenceVersion,
      policyEpoch: params.release.policyEpoch,
      rawOpportunitySourceAttached: false,
      rawEvidenceExcerptsAttached: false,
      stage04ReadOnlyBoundary: true,
      requestedByActorId: params.requestedByActorId,
      requestedAt: new Date().toISOString(),
    },
  });

  if (!res.ok) return res;

  const parsed = DeliverableSingleGetEnvelopeSchema.safeParse(res.json);
  if (!parsed.success) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: res.status,
      code: 'MISSING_SERVER_DRAFT_RECORD',
      message: '服务端未返回有效的品牌单页草稿记录，拒绝展示生成成功。',
      requestId: null,
      clearClientCache: false,
    };
  }

  const map = new Map([[params.release.releaseId, params.release]]);
  return {
    ok: true,
    status: res.status,
    data: mapServerDraftToView(parsed.data.data.deliverable, map),
  };
}

export async function submitReturnDeliverableForRevision(params: {
  draft: DeliverableDraftView;
  returnReason: string;
  requiredChanges: string[];
  releasesById?: ReadonlyMap<string, ServerReleaseView>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<DeliverableDraftView>> {
  const operationId = createClientOperationId('return');
  const idempotencyKey = createClientIdempotencyKey('return');

  const res = await requestServerJson(
    `/api/v1/deliverables/${encodeURIComponent(params.draft.draftId)}/return`,
    {
      method: 'POST',
      ifMatchVersion: params.draft.version,
      idempotencyKey,
      operationId,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      body: {
        operationId,
        releaseId: params.draft.releaseId,
        returnReason: params.returnReason,
        requiredChanges: params.requiredChanges,
        ifMatchVersion: params.draft.version,
      },
    },
  );
  if (!res.ok) return res;

  const parsed = DeliverableSingleGetEnvelopeSchema.safeParse(res.json);
  if (!parsed.success) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: res.status,
      code: 'INVALID_RETURN_RESPONSE',
      message: '服务端退回修订响应格式异常，请重新拉取最新状态。',
      requestId: null,
      clearClientCache: false,
    };
  }
  return {
    ok: true,
    status: res.status,
    data: mapServerDraftToView(parsed.data.data.deliverable, params.releasesById),
  };
}

export async function submitRedraftDeliverable(params: {
  draft: DeliverableDraftView;
  revisionIntent:
    | 'clarify_scope_boundary'
    | 'refine_internal_watermark'
    | 'format_checklist_clarity'
    | 'tighten_wording_within_release';
  revisionNote: string;
  releasesById?: ReadonlyMap<string, ServerReleaseView>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<DeliverableDraftView>> {
  const operationId = createClientOperationId('redraft');
  const idempotencyKey = createClientIdempotencyKey('redraft');

  const res = await requestServerJson(
    `/api/v1/deliverables/${encodeURIComponent(params.draft.draftId)}/redraft`,
    {
      method: 'POST',
      ifMatchVersion: params.draft.version,
      idempotencyKey,
      operationId,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      body: {
        operationId,
        revisionIntent: params.revisionIntent,
        revisionNote: params.revisionNote,
        requiresNewBusinessFacts: false,
        ifMatchVersion: params.draft.version,
      },
    },
  );
  if (!res.ok) return res;

  const parsed = DeliverableSingleGetEnvelopeSchema.safeParse(res.json);
  if (!parsed.success) {
    return {
      ok: false,
      kind: 'missing_receipt',
      status: res.status,
      code: 'INVALID_REDRAFT_RESPONSE',
      message: '服务端修订重稿响应格式异常，请重新拉取最新状态。',
      requestId: null,
      clearClientCache: false,
    };
  }
  return {
    ok: true,
    status: res.status,
    data: mapServerDraftToView(parsed.data.data.deliverable, params.releasesById),
  };
}

export async function submitExternalSendProbe(params: {
  draftId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ blockedMessage: string; status: number; clearClientCache: boolean }> {
  const res = await requestServerJson(
    `/api/v1/deliverables/${encodeURIComponent(params.draftId)}/external-send`,
    {
      method: 'POST',
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      body: {},
    },
  );
  if (!res.ok) {
    return {
      blockedMessage: res.message,
      status: res.status,
      clearClientCache: res.clearClientCache,
    };
  }
  return {
    blockedMessage:
      '禁止外发（仅内部签收）：系统已拦截对外发送与自动分享请求，未向任何客户发送消息。',
    status: res.status,
    clearClientCache: false,
  };
}

export async function submitOpportunityCascadeInvalidation(params: {
  opportunity: DeliverableOpportunityView;
  activeRelease: ServerReleaseView | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<{ message: string }>> {
  const operationId = createClientOperationId('invalidate');
  const idempotencyKey = createClientIdempotencyKey('invalidate');

  if (params.activeRelease) {
    const res = await requestServerJson(
      `/api/v1/releases/${encodeURIComponent(params.activeRelease.releaseId)}/revoke`,
      {
        method: 'POST',
        ifMatchVersion: params.activeRelease.version,
        idempotencyKey,
        operationId,
        fetchImpl: params.fetchImpl,
        timeoutMs: params.timeoutMs,
        body: {
          operationId,
          reason: 'evidence_revised',
          cascadeOpportunityEvidenceRevision: true,
        },
      },
    );
    if (!res.ok) return res;
    return {
      ok: true,
      status: res.status,
      data: {
        message: `服务端已完成「${params.opportunity.title}」联动失效：关联放行许可、单页草稿与下载链接均已作废，其他商机保持不受影响。已保存本地副本无法远程追回，须手工处置。`,
      },
    };
  }

  const res = await requestServerJson(
    `/api/v1/opportunities/${encodeURIComponent(params.opportunity.opportunityId)}/invalidate`,
    {
      method: 'POST',
      ifMatchVersion: params.opportunity.evidenceVersion,
      idempotencyKey,
      operationId,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      body: {
        operationId,
        triggerReason: 'evidence_revised',
      },
    },
  );
  if (!res.ok) return res;
  return {
    ok: true,
    status: res.status,
    data: {
      message: `服务端已完成「${params.opportunity.title}」依据换版联动失效，已重新拉取最新权威状态。`,
    },
  };
}

export async function submitSupplementBuyerEvidence(params: {
  opportunity: DeliverableOpportunityView;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClientResult<{ message: string }>> {
  const operationId = createClientOperationId('evidence');
  const idempotencyKey = createClientIdempotencyKey('evidence');

  const res = await requestServerJson(
    `/api/v1/opportunities/${encodeURIComponent(params.opportunity.opportunityId)}/evidence`,
    {
      method: 'POST',
      ifMatchVersion: params.opportunity.evidenceVersion,
      idempotencyKey,
      operationId,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      body: {
        operationId,
        sourceTitle: '买单人角色确认依据补充记录',
        excerpt: '已补充提交买单人角色确认说明，待服务端复核并更新证据版本。',
        observedDate: new Date().toISOString().slice(0, 10),
        expired: false,
        verifiesBuyerRole: true,
      },
    },
  );
  if (!res.ok) return res;
  return {
    ok: true,
    status: res.status,
    data: {
      message: '已向服务端提交买单人依据补充记录，并已重新拉取最新商机状态。',
    },
  };
}
