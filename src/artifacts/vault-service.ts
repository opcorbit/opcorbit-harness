import { randomUUID } from 'node:crypto';
import type { Actor } from '@contracts/identity';
import {
  LocalFileReopenVerificationSchema,
  type LocalFileReopenVerification,
} from '@contracts/deliverables';
import type { UniformNotFoundError } from '@contracts/http-sse';
import {
  ArtifactDownloadAuthCheckSchema,
  ArtifactRecordSchema,
  type ArtifactDownloadAuthCheck,
  type ArtifactRecord,
} from '@contracts/releases';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  constantTimeSha256Equals,
  constantWorkLookup,
  getReleaseStore,
  sha256Bytes,
  type ReleaseStore,
} from '@/domain/releases';

export interface StoredArtifactEntry {
  record: ArtifactRecord;
  bytes: Uint8Array;
  visibleToOperator: boolean;
  /** Server-persisted release/control epoch at artifact registration/save time (F04). */
  originalReleaseEpoch: number;
  controlEpoch: number;
  sessionId: string | null;
  supersededByArtifactId: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
}

export interface DownloadReceiptRecord {
  serverReleaseReceiptId: string;
  artifactId: string;
  releaseId: string;
  tenantId: string;
  projectId: string;
  requestedByActorId: string;
  serverReleasedSha256: string;
  byteLength: number;
  originalReleaseEpoch: number;
  sessionId: string | null;
  serverReceiptOnlyDoesNotProveLocalSave: true;
  issuedAt: string;
}

export interface StoreImmutableArtifactInput {
  artifactId?: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  releaseId: string;
  artifactKind: ArtifactRecord['artifactKind'];
  version?: number;
  content: string | Uint8Array;
  evidenceVersion: number;
  policyEpoch: number;
  originalReleaseEpoch?: number;
  controlEpoch?: number;
  sessionId?: string | null;
  approvalStatus: ArtifactRecord['approvalStatus'];
  visibleToOperator?: boolean;
  createdAt?: string;
}

export type StoreArtifactResult =
  | { ok: true; record: ArtifactRecord }
  | { ok: false; code: 'ARTIFACT_IMMUTABLE' | 'INVALID_ARTIFACT'; message: string };

export type FetchArtifactAction = 'preview' | 'download';

export type AuthorizeAndFetchArtifactResult =
  | {
      ok: true;
      record: ArtifactRecord;
      bytes: Uint8Array;
      contentUtf8: string;
      receipt: DownloadReceiptRecord;
      authCheck: ArtifactDownloadAuthCheck;
    }
  | {
      ok: false;
      status: 404;
      code: 'RESOURCE_NOT_FOUND';
      error: UniformNotFoundError;
      serializedBody: string;
    }
  | {
      ok: false;
      status: 403 | 409 | 410;
      code:
        | 'ARTIFACT_REVOKED_OR_SUPERSEDED'
        | 'ARTIFACT_NOT_APPROVED_FOR_DOWNLOAD'
        | 'RELEASE_INVALID_OR_EXPIRED'
        | 'CONTROL_EPOCH_REVOKED'
        | 'EPOCH_OR_VERSION_STALE'
        | 'SOURCE_UNREADABLE_FROZEN'
        | 'INTEGRITY_DIGEST_MISMATCH';
      message: string;
    };

export interface VerifyReopenedBytesInput {
  actor: Actor;
  artifactId: string;
  releaseId: string;
  serverReleaseReceiptId?: string;
  reopenedBytes: Uint8Array | string;
  /**
   * Authoritative current server C01 control/release epoch (NEVER copied from client!).
   * Verified strictly against server-persisted `entry.originalReleaseEpoch`.
   */
  currentControlEpoch?: number;
  /** Optional server-side check for whether the artifact's originating session or caller session was revoked. */
  isSessionRevoked?: (sessionId: string) => boolean;
  callerSessionId?: string | null;
  verifiedAt?: string;
}

export type VerifyReopenedBytesResult =
  | {
      ok: true;
      verification: LocalFileReopenVerification & {
        originalReleaseEpoch?: number;
        currentControlEpoch?: number;
      };
    }
  | {
      ok: false;
      status: 404;
      code: 'RESOURCE_NOT_FOUND';
      error: UniformNotFoundError;
      serializedBody: string;
    }
  | {
      ok: false;
      status: 409 | 410 | 422;
      code:
        | 'RECEIPT_NOT_FOUND_OR_MISMATCH'
        | 'ARTIFACT_REVOKED_OR_SUPERSEDED'
        | 'CONTROL_EPOCH_REVOKED'
        | 'EPOCH_OR_VERSION_STALE'
        | 'EMPTY_REOPENED_FILE'
        | 'SOURCE_UNREADABLE_FROZEN';
      message: string;
    };

function buildDummyArtifactEntry(): StoredArtifactEntry {
  const bytes = new TextEncoder().encode('placeholder-artifact');
  return {
    record: {
      artifactId: 'art_dummy_placeholder',
      tenantId: 'tenant_dummy_000',
      projectId: 'proj_dummy_000',
      opportunityId: 'opp_dummy_000',
      releaseId: 'rel_dummy_placeholder',
      artifactKind: 'brand_onepager_04',
      version: 1,
      sha256Digest: sha256Bytes(bytes),
      byteLength: bytes.byteLength,
      storageZone: 'isolated_immutable_vault',
      evidenceVersion: 1,
      policyEpoch: 1,
      approvalStatus: 'approved_internal_only',
      externalDistributionForbidden: true,
      createdAt: '2026-12-27T00:00:00.000Z',
    },
    bytes,
    visibleToOperator: false,
    originalReleaseEpoch: 1,
    controlEpoch: 1,
    sessionId: null,
    supersededByArtifactId: null,
    revokedAt: null,
    revocationReason: null,
  };
}

function isArtifactTerminal(entry: StoredArtifactEntry): boolean {
  return (
    entry.record.approvalStatus === 'invalidated' ||
    entry.revokedAt !== null ||
    entry.supersededByArtifactId !== null
  );
}

export class ArtifactVaultService {
  private readonly releaseStore: ReleaseStore;
  private readonly entries = new Map<string, StoredArtifactEntry>();
  private readonly receipts = new Map<string, DownloadReceiptRecord>();
  private readonly dummyEntry = buildDummyArtifactEntry();

  constructor(releaseStore: ReleaseStore = getReleaseStore()) {
    this.releaseStore = releaseStore;
    this.seedFromFixtures();
    this.releaseStore.registerCascadeListener({
      invalidateByOpportunity: (opportunityId, reason, invalidatedAt) => ({
        invalidatedDraftIds: [],
        invalidatedArtifactIds: this.invalidateByOpportunity(
          opportunityId,
          reason,
          invalidatedAt,
        ),
      }),
      invalidateByRelease: (releaseId, reason, invalidatedAt) => ({
        invalidatedDraftIds: [],
        invalidatedArtifactIds: this.invalidateByRelease(
          releaseId,
          reason,
          invalidatedAt,
        ),
      }),
    });
  }

  private seedFromFixtures(): void {
    const fixtures = loadSyntheticFixtures();
    const seedNow = '2026-12-27T10:00:00.000Z';

    for (const opp of Object.values(fixtures.opportunities)) {
      for (const art of opp.artifacts) {
        const rel = opp.releases.find((r) => r.releaseId === art.releaseId);
        const markdown = [
          `# ${rel?.serviceName ?? opp.title}（内部审阅单页）`,
          '',
          `> 仅内部审阅使用 · 禁止对外发送客户`,
          '',
          `## 服务概览`,
          rel?.serviceName ?? opp.title,
          '',
          `## 所需输入清单`,
          ...(rel?.requiredInputs ?? ['脱敏业务输入']).map((item) => `- ${item}`),
          '',
          `## 交付范围边界`,
          rel?.deliverableScope ?? '内部审阅版品牌单页',
          '',
          `## 内部校验水印`,
          `放行编号：${art.releaseId} | 版本：v${art.version} | 仅限内部签收`,
        ].join('\n');

        const bytes = new TextEncoder().encode(markdown);
        const sha256Digest = sha256Bytes(bytes);

        const record = ArtifactRecordSchema.parse({
          artifactId: art.artifactId,
          tenantId: opp.tenantId,
          projectId: opp.projectId,
          opportunityId: opp.opportunityId,
          releaseId: art.releaseId,
          artifactKind: art.artifactKind,
          version: art.version,
          sha256Digest,
          byteLength: bytes.byteLength,
          storageZone: 'isolated_immutable_vault',
          evidenceVersion: art.evidenceVersion,
          policyEpoch: art.policyEpoch,
          approvalStatus: art.approvalStatus,
          externalDistributionForbidden: true,
          createdAt: seedNow,
        });

        this.entries.set(art.artifactId, {
          record,
          bytes,
          visibleToOperator: art.visibleToOperator,
          originalReleaseEpoch: 1,
          controlEpoch: 1,
          sessionId: null,
          supersededByArtifactId: null,
          revokedAt: null,
          revocationReason: null,
        });
      }
    }
  }

  canActorAccessArtifact(actor: Actor, entry: StoredArtifactEntry): boolean {
    if (!actor.active) return false;
    if (actor.tenantId !== entry.record.tenantId) return false;
    if (!actor.allowedProjectIds.includes(entry.record.projectId)) {
      return false;
    }
    if (!entry.visibleToOperator && actor.role !== 'sme_owner') {
      return false;
    }
    return true;
  }

  listAuthorizedArtifacts(actor: Actor): ArtifactRecord[] {
    const out: ArtifactRecord[] = [];
    for (const entry of this.entries.values()) {
      if (this.canActorAccessArtifact(actor, entry)) {
        out.push(structuredClone(entry.record));
      }
    }
    return out.sort((a, b) => a.artifactId.localeCompare(b.artifactId));
  }

  /**
   * Stores an immutable artifact in `isolated_immutable_vault`.
   * Overwriting an existing artifactId is strictly forbidden.
   */
  storeImmutableArtifact(input: StoreImmutableArtifactInput): StoreArtifactResult {
    let resolvedVersion = input.version;
    if (resolvedVersion === undefined) {
      let maxVersion = 0;
      for (const existing of this.entries.values()) {
        if (existing.record.releaseId === input.releaseId) {
          maxVersion = Math.max(maxVersion, existing.record.version);
        }
      }
      resolvedVersion = maxVersion + 1;
    }

    const artifactId =
      input.artifactId ??
      `art_${input.opportunityId.replace(/^opp_/, '')}_v${resolvedVersion}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

    if (this.entries.has(artifactId)) {
      return {
        ok: false,
        code: 'ARTIFACT_IMMUTABLE',
        message: `Artifact ${artifactId} already exists in isolated_immutable_vault and cannot be overwritten`,
      };
    }

    const rawBytes =
      typeof input.content === 'string'
        ? new TextEncoder().encode(input.content)
        : new Uint8Array(input.content);

    if (rawBytes.byteLength === 0) {
      return {
        ok: false,
        code: 'INVALID_ARTIFACT',
        message: 'Artifact content bytes cannot be empty',
      };
    }

    const sha256Digest = sha256Bytes(rawBytes);
    const parsed = ArtifactRecordSchema.safeParse({
      artifactId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      opportunityId: input.opportunityId,
      releaseId: input.releaseId,
      artifactKind: input.artifactKind,
      version: resolvedVersion,
      sha256Digest,
      byteLength: rawBytes.byteLength,
      storageZone: 'isolated_immutable_vault',
      evidenceVersion: input.evidenceVersion,
      policyEpoch: input.policyEpoch,
      approvalStatus: input.approvalStatus,
      externalDistributionForbidden: true,
      createdAt: input.createdAt ?? new Date().toISOString(),
    });

    if (!parsed.success) {
      return {
        ok: false,
        code: 'INVALID_ARTIFACT',
        message:
          parsed.error.issues[0]?.message ?? 'Artifact metadata validation failed',
      };
    }

    const originalReleaseEpoch = input.originalReleaseEpoch ?? input.controlEpoch ?? 1;
    const controlEpoch = input.controlEpoch ?? originalReleaseEpoch;

    this.entries.set(artifactId, {
      record: parsed.data,
      bytes: new Uint8Array(rawBytes),
      visibleToOperator: input.visibleToOperator ?? true,
      originalReleaseEpoch,
      controlEpoch,
      sessionId: input.sessionId ?? null,
      supersededByArtifactId: null,
      revokedAt: null,
      revocationReason: null,
    });

    return {
      ok: true,
      record: structuredClone(parsed.data),
    };
  }

  /**
   * Registers an F04 immutable artifact with server-persisted `originalReleaseEpoch`,
   * immutable bytes/SHA-256, and an initial server release receipt.
   */
  registerF04Artifact(params: {
    actor: Actor;
    artifactId?: string;
    projectId: string;
    opportunityId: string;
    releaseId: string;
    artifactKind?: ArtifactRecord['artifactKind'];
    content: string | Uint8Array;
    originalReleaseEpoch: number;
    sessionId?: string | null;
    visibleToOperator?: boolean;
    now?: string;
  }):
    | {
        ok: true;
        entry: StoredArtifactEntry;
        receipt: DownloadReceiptRecord;
      }
    | {
        ok: false;
        status: 403 | 404 | 409 | 422;
        code: string;
        message: string;
      } {
    const opp = this.releaseStore.opportunities.get(params.opportunityId);
    if (
      !opp ||
      opp.tenantId !== params.actor.tenantId ||
      opp.projectId !== params.projectId ||
      !this.releaseStore.canActorAccessOpportunity(params.actor, opp)
    ) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    const managedRel = this.releaseStore.releases.get(params.releaseId);
    if (
      !managedRel ||
      managedRel.record.tenantId !== params.actor.tenantId ||
      managedRel.record.projectId !== params.projectId ||
      managedRel.record.opportunityId !== params.opportunityId
    ) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (managedRel.record.status !== 'active') {
      return {
        ok: false,
        status: 409,
        code: 'RELEASE_INVALID_OR_EXPIRED',
        message: `关联放行许可 ${params.releaseId} 已失效或已撤销，禁止登记不可变工件`,
      };
    }

    const now = params.now ?? new Date().toISOString();
    if (Date.parse(now) >= Date.parse(managedRel.record.expiresAt)) {
      return {
        ok: false,
        status: 409,
        code: 'RELEASE_INVALID_OR_EXPIRED',
        message: `关联放行许可 ${params.releaseId} 已过期`,
      };
    }

    const stored = this.storeImmutableArtifact({
      artifactId: params.artifactId,
      tenantId: params.actor.tenantId,
      projectId: params.projectId,
      opportunityId: params.opportunityId,
      releaseId: params.releaseId,
      artifactKind: params.artifactKind ?? 'brand_onepager_04',
      content: params.content,
      evidenceVersion: opp.evidenceVersion,
      policyEpoch: opp.policyEpoch,
      originalReleaseEpoch: params.originalReleaseEpoch,
      controlEpoch: params.originalReleaseEpoch,
      sessionId: params.sessionId ?? null,
      approvalStatus: 'approved_internal_only',
      visibleToOperator: params.visibleToOperator ?? true,
      createdAt: now,
    });

    if (!stored.ok) {
      return {
        ok: false,
        status: stored.code === 'ARTIFACT_IMMUTABLE' ? 409 : 422,
        code: stored.code,
        message: stored.message,
      };
    }

    const entry = this.entries.get(stored.record.artifactId)!;
    const serverReleaseReceiptId = `rcpt_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const receipt: DownloadReceiptRecord = {
      serverReleaseReceiptId,
      artifactId: stored.record.artifactId,
      releaseId: params.releaseId,
      tenantId: params.actor.tenantId,
      projectId: params.projectId,
      requestedByActorId: params.actor.actorId,
      serverReleasedSha256: stored.record.sha256Digest,
      byteLength: stored.record.byteLength,
      originalReleaseEpoch: params.originalReleaseEpoch,
      sessionId: params.sessionId ?? null,
      serverReceiptOnlyDoesNotProveLocalSave: true,
      issuedAt: now,
    };
    this.receipts.set(serverReleaseReceiptId, receipt);

    return {
      ok: true,
      entry: {
        ...entry,
        record: structuredClone(entry.record),
        bytes: new Uint8Array(entry.bytes),
      },
      receipt: structuredClone(receipt),
    };
  }

  getEntrySnapshot(artifactId: string): StoredArtifactEntry | null {
    const entry = this.entries.get(artifactId);
    if (!entry) return null;
    return {
      ...entry,
      record: structuredClone(entry.record),
      bytes: new Uint8Array(entry.bytes),
    };
  }

  restoreEntrySnapshot(
    artifactId: string,
    snapshot: StoredArtifactEntry | null,
    receiptIdToDelete?: string | null,
  ): void {
    if (snapshot) {
      this.entries.set(artifactId, {
        ...snapshot,
        record: structuredClone(snapshot.record),
        bytes: new Uint8Array(snapshot.bytes),
      });
    } else {
      this.entries.delete(artifactId);
    }
    if (receiptIdToDelete) {
      this.receipts.delete(receiptIdToDelete);
    }
  }

  hydrateFromPersisted(
    entries: readonly StoredArtifactEntry[],
    receipts: readonly DownloadReceiptRecord[],
  ): void {
    for (const entry of entries) {
      const existing = this.entries.get(entry.record.artifactId);
      if (existing && isArtifactTerminal(existing)) {
        // A persisted reread can predate a withdrawal already applied here.
        // Keep the live entry and accept only additional terminal facts.
        if (entry.record.approvalStatus === 'invalidated') {
          existing.record.approvalStatus = 'invalidated';
        }
        existing.revokedAt ??= entry.revokedAt;
        existing.revocationReason ??= entry.revocationReason;
        existing.supersededByArtifactId ??= entry.supersededByArtifactId;

        if (
          existing.bytes.byteLength === 0 &&
          entry.bytes.byteLength === existing.record.byteLength
        ) {
          const bytes = new Uint8Array(entry.bytes);
          if (constantTimeSha256Equals(sha256Bytes(bytes), existing.record.sha256Digest)) {
            existing.bytes = bytes;
          }
        }
        continue;
      }

      const effectiveBytes =
        entry.bytes.byteLength > 0
          ? new Uint8Array(entry.bytes)
          : existing
            ? new Uint8Array(existing.bytes)
            : new Uint8Array(0);
      this.entries.set(entry.record.artifactId, {
        ...entry,
        record: structuredClone(entry.record),
        bytes: effectiveBytes,
      });
    }
    for (const receipt of receipts) {
      this.receipts.set(receipt.serverReleaseReceiptId, structuredClone(receipt));
    }
  }

  /**
   * Transitions approval status metadata for an immutable artifact without
   * mutating its stored bytes or SHA-256 digest.
   */
  updateArtifactApprovalStatus(params: {
    artifactId: string;
    approvalStatus: ArtifactRecord['approvalStatus'];
    supersededByArtifactId?: string | null;
    originalReleaseEpoch?: number;
    controlEpoch?: number;
  }): ArtifactRecord | null {
    const entry = this.entries.get(params.artifactId);
    if (!entry) return null;
    if (entry.record.approvalStatus === 'invalidated') {
      // Irreversible invalidation: never resurrect an invalidated artifact
      return structuredClone(entry.record);
    }
    entry.record.approvalStatus = params.approvalStatus;
    if (params.supersededByArtifactId !== undefined) {
      entry.supersededByArtifactId = params.supersededByArtifactId;
    }
    if (
      params.approvalStatus === 'approved_internal_only' &&
      params.originalReleaseEpoch !== undefined &&
      params.originalReleaseEpoch > entry.originalReleaseEpoch
    ) {
      entry.originalReleaseEpoch = params.originalReleaseEpoch;
    }
    if (
      params.approvalStatus === 'approved_internal_only' &&
      params.controlEpoch !== undefined &&
      params.controlEpoch > entry.controlEpoch
    ) {
      entry.controlEpoch = params.controlEpoch;
    }
    return structuredClone(entry.record);
  }

  /**
   * Per-request authorization + releaseId validity + policyEpoch + evidenceVersion
   * + SHA-256 integrity check for preview and download.
   *
   * - Unauthorized or nonexistent ID -> byte-identical G05 Uniform 404 (constant-work).
   * - Revoked / invalidated / superseded / expired authorized link -> 410 immediately (#06).
   */
  authorizeAndFetchArtifact(params: {
    actor: Actor;
    artifactId: string;
    action: FetchArtifactAction;
    requestId: string;
    currentControlEpoch?: number;
    callerSessionId?: string | null;
    isSessionRevoked?: (sessionId: string) => boolean;
    now?: string;
  }): AuthorizeAndFetchArtifactResult {
    const lookup = constantWorkLookup<StoredArtifactEntry>({
      targetId: params.artifactId,
      requestId: params.requestId,
      entries: this.entries.entries(),
      fallbackRecord: this.dummyEntry,
      isAuthorized: (candidate) =>
        this.canActorAccessArtifact(params.actor, candidate),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    const entry = lookup.value;
    const rec = entry.record;
    const now = params.now ?? new Date().toISOString();

    // 1. Immediately reject invalidated, revoked, or superseded links (410, #06)
    if (isArtifactTerminal(entry)) {
      return {
        ok: false,
        status: 410,
        code: 'ARTIFACT_REVOKED_OR_SUPERSEDED',
        message: entry.supersededByArtifactId
          ? `旧版本交付件已被 ${entry.supersededByArtifactId} 替代，禁止再次访问或下载`
          : '该交付件因证据换版或放行撤销已失效，系统内禁止再次取回旧内容',
      };
    }

    // 2. Re-verify backing opportunity & source readability (US-039)
    const opp = this.releaseStore.opportunities.get(rec.opportunityId);
    if (!opp) {
      return {
        ok: false,
        status: 410,
        code: 'RELEASE_INVALID_OR_EXPIRED',
        message: 'Backing opportunity missing for artifact',
      };
    }

    if (!opp.sourceReadable) {
      return {
        ok: false,
        status: 409,
        code: 'SOURCE_UNREADABLE_FROZEN',
        message:
          opp.sourceFreezeReason ??
          '证据来源当前不可读，已冻结预览与下载，待恢复并重验后方可放行',
      };
    }

    // 3. Re-verify releaseId status & expiry
    const managedRelease = this.releaseStore.releases.get(rec.releaseId);
    if (!managedRelease || managedRelease.record.status !== 'active') {
      return {
        ok: false,
        status: 410,
        code: 'ARTIFACT_REVOKED_OR_SUPERSEDED',
        message: `关联放行许可 ${rec.releaseId} 已失效或已撤销，禁止访问该交付件`,
      };
    }

    if (Date.parse(now) >= Date.parse(managedRelease.record.expiresAt)) {
      return {
        ok: false,
        status: 410,
        code: 'RELEASE_INVALID_OR_EXPIRED',
        message: `关联放行许可 ${rec.releaseId} 已过有效期，禁止继续访问或下载`,
      };
    }

    // 4. Re-verify policyEpoch & evidenceVersion match current opportunity state
    if (
      rec.policyEpoch !== opp.policyEpoch ||
      rec.evidenceVersion !== opp.evidenceVersion ||
      managedRelease.record.policyEpoch !== opp.policyEpoch ||
      managedRelease.record.evidenceVersion !== opp.evidenceVersion
    ) {
      return {
        ok: false,
        status: 410,
        code: 'EPOCH_OR_VERSION_STALE',
        message:
          '交付件所属证据版本或策略代次已过期，旧链接已立即拒绝，须基于最新有效版本重新核准',
      };
    }

    // 4b. F04 Real C01 Control Epoch & Session Revocation Check (fail-closed 410 on preview & download)
    if (
      params.currentControlEpoch !== undefined &&
      params.currentControlEpoch > entry.originalReleaseEpoch
    ) {
      return {
        ok: false,
        status: 410,
        code: 'CONTROL_EPOCH_REVOKED',
        message: `C01 撤权纪元已推进（当前纪元 ${params.currentControlEpoch} > 工件原始发行纪元 ${entry.originalReleaseEpoch}），旧工件禁止访问或预览`,
      };
    }

    if (params.isSessionRevoked) {
      if (entry.sessionId && params.isSessionRevoked(entry.sessionId)) {
        return {
          ok: false,
          status: 410,
          code: 'CONTROL_EPOCH_REVOKED',
          message: `工件关联签发会话 ${entry.sessionId} 已撤权，禁止访问或预览`,
        };
      }
      if (
        params.callerSessionId &&
        params.isSessionRevoked(params.callerSessionId)
      ) {
        return {
          ok: false,
          status: 410,
          code: 'CONTROL_EPOCH_REVOKED',
          message: '当前会话已撤权，禁止访问或预览',
        };
      }
    }

    // 5. Downloads require explicit internal approval (v1 returned for revision or draft cannot download!)
    if (
      params.action === 'download' &&
      rec.approvalStatus !== 'approved_internal_only'
    ) {
      return {
        ok: false,
        status: 403,
        code: 'ARTIFACT_NOT_APPROVED_FOR_DOWNLOAD',
        message:
          rec.approvalStatus === 'returned_for_revision'
            ? '已退回修订的历史版本禁止下载，请审阅修订后的新版本'
            : '交付件尚未完成独立内部核准，禁止下载保存',
      };
    }

    // 6. Recompute immutable byte SHA-256 on every fetch
    const actualDigest = sha256Bytes(entry.bytes);
    if (!constantTimeSha256Equals(actualDigest, rec.sha256Digest)) {
      return {
        ok: false,
        status: 409,
        code: 'INTEGRITY_DIGEST_MISMATCH',
        message: 'Immutable vault SHA-256 verification failed',
      };
    }

    const serverReleaseReceiptId = `rcpt_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const authCheck = ArtifactDownloadAuthCheckSchema.parse({
      artifactId: rec.artifactId,
      releaseId: rec.releaseId,
      requestedByActorId: params.actor.actorId,
      expectedSha256Digest: rec.sha256Digest,
      verifiedSha256Digest: actualDigest,
      currentPolicyEpoch: opp.policyEpoch,
      artifactPolicyEpoch: rec.policyEpoch,
      currentEvidenceVersion: opp.evidenceVersion,
      artifactEvidenceVersion: rec.evidenceVersion,
      serverReleaseReceiptId,
      localReopenDigestVerified: false,
      checkedAt: now,
    });

    const receipt: DownloadReceiptRecord = {
      serverReleaseReceiptId,
      artifactId: rec.artifactId,
      releaseId: rec.releaseId,
      tenantId: rec.tenantId,
      projectId: rec.projectId,
      requestedByActorId: params.actor.actorId,
      serverReleasedSha256: actualDigest,
      byteLength: entry.bytes.byteLength,
      originalReleaseEpoch: entry.originalReleaseEpoch,
      sessionId: entry.sessionId,
      serverReceiptOnlyDoesNotProveLocalSave: true,
      issuedAt: now,
    };

    this.receipts.set(serverReleaseReceiptId, receipt);

    const bytesCopy = new Uint8Array(entry.bytes);
    return {
      ok: true,
      record: structuredClone(rec),
      bytes: bytesCopy,
      contentUtf8: new TextDecoder().decode(bytesCopy),
      receipt: structuredClone(receipt),
      authCheck,
    };
  }

  /**
   * US-037 / #06 / #11 Local Reopen Verification:
   * Separates server release receipt from actual local file save proof by
   * hashing the reopened local bytes and comparing against serverReleasedSha256.
   */
  verifyReopenedBytes(
    input: VerifyReopenedBytesInput,
    requestId: string = `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  ): VerifyReopenedBytesResult {
    const lookup = constantWorkLookup<StoredArtifactEntry>({
      targetId: input.artifactId,
      requestId,
      entries: this.entries.entries(),
      fallbackRecord: this.dummyEntry,
      isAuthorized: (candidate) =>
        this.canActorAccessArtifact(input.actor, candidate),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    const entry = lookup.value;
    const rec = entry.record;
    const now = input.verifiedAt ?? new Date().toISOString();

    if (isArtifactTerminal(entry)) {
      return {
        ok: false,
        status: 410,
        code: 'ARTIFACT_REVOKED_OR_SUPERSEDED',
        message: '交付件已失效或已被替代，禁止继续核验旧版下载回执',
      };
    }

    const opp = this.releaseStore.opportunities.get(rec.opportunityId);
    if (!opp || !opp.sourceReadable) {
      return {
        ok: false,
        status: 409,
        code: 'SOURCE_UNREADABLE_FROZEN',
        message: '证据来源当前不可读，无法完成重开核验',
      };
    }

    if (
      rec.policyEpoch !== opp.policyEpoch ||
      rec.evidenceVersion !== opp.evidenceVersion
    ) {
      return {
        ok: false,
        status: 410,
        code: 'EPOCH_OR_VERSION_STALE',
        message: '交付件所属证据版本或策略代次已变更，旧版本不可再作为有效交付',
      };
    }

    // F04 Real Backing Release Verification (must still be active and non-expired)
    const managedRelease = this.releaseStore.releases.get(rec.releaseId);
    if (!managedRelease || managedRelease.record.status !== 'active') {
      return {
        ok: false,
        status: 410,
        code: 'ARTIFACT_REVOKED_OR_SUPERSEDED',
        message: `关联放行许可 ${rec.releaseId} 已失效或已撤销，禁止重开核验`,
      };
    }
    if (Date.parse(now) >= Date.parse(managedRelease.record.expiresAt)) {
      return {
        ok: false,
        status: 410,
        code: 'ARTIFACT_REVOKED_OR_SUPERSEDED',
        message: `关联放行许可 ${rec.releaseId} 已过有效期，禁止重开核验`,
      };
    }

    // F04 Real C01 Epoch & Session Revocation Check (NEVER self-compare currentReleaseEpoch!)
    if (
      input.currentControlEpoch !== undefined &&
      input.currentControlEpoch > entry.originalReleaseEpoch
    ) {
      return {
        ok: false,
        status: 410,
        code: 'CONTROL_EPOCH_REVOKED',
        message: `C01 撤权纪元已推进（当前纪元 ${input.currentControlEpoch} > 工件原始发行纪元 ${entry.originalReleaseEpoch}），旧工件禁止重开通过`,
      };
    }

    if (input.isSessionRevoked) {
      if (entry.sessionId && input.isSessionRevoked(entry.sessionId)) {
        return {
          ok: false,
          status: 410,
          code: 'CONTROL_EPOCH_REVOKED',
          message: `工件关联签发会话 ${entry.sessionId} 已撤权，禁止重开通过`,
        };
      }
      if (
        input.callerSessionId &&
        input.isSessionRevoked(input.callerSessionId)
      ) {
        return {
          ok: false,
          status: 410,
          code: 'CONTROL_EPOCH_REVOKED',
          message: '当前会话已撤权，禁止重开通过',
        };
      }
    }

    let expectedSha256 = rec.sha256Digest;
    let resolvedReceiptId = input.serverReleaseReceiptId ?? `rcpt_vault_${rec.artifactId}`;
    if (input.serverReleaseReceiptId) {
      const receipt = this.receipts.get(input.serverReleaseReceiptId);
      if (
        !receipt ||
        receipt.artifactId !== input.artifactId ||
        receipt.releaseId !== input.releaseId ||
        receipt.requestedByActorId !== input.actor.actorId
      ) {
        return {
          ok: false,
          status: 422,
          code: 'RECEIPT_NOT_FOUND_OR_MISMATCH',
          message: '未找到匹配的服务端放行回执，无法核验重开文件',
        };
      }
      if (
        input.currentControlEpoch !== undefined &&
        input.currentControlEpoch > receipt.originalReleaseEpoch
      ) {
        return {
          ok: false,
          status: 410,
          code: 'CONTROL_EPOCH_REVOKED',
          message: `回执原始发行纪元 (${receipt.originalReleaseEpoch}) 已落后于当前 C01 撤权纪元 (${input.currentControlEpoch})`,
        };
      }
      if (
        receipt.sessionId &&
        input.isSessionRevoked &&
        input.isSessionRevoked(receipt.sessionId)
      ) {
        return {
          ok: false,
          status: 410,
          code: 'CONTROL_EPOCH_REVOKED',
          message: `回执关联会话 ${receipt.sessionId} 已撤权`,
        };
      }
      expectedSha256 = receipt.serverReleasedSha256;
      resolvedReceiptId = receipt.serverReleaseReceiptId;
    } else if (rec.releaseId !== input.releaseId) {
      return {
        ok: false,
        status: 422,
        code: 'RECEIPT_NOT_FOUND_OR_MISMATCH',
        message: '提交的 releaseId 与服务端持久化不可变工件记录不匹配',
      };
    }

    const bytes =
      typeof input.reopenedBytes === 'string'
        ? new TextEncoder().encode(input.reopenedBytes)
        : new Uint8Array(input.reopenedBytes);

    if (bytes.byteLength === 0) {
      return {
        ok: false,
        status: 422,
        code: 'EMPTY_REOPENED_FILE',
        message: '重开文件为空字节，未证明本地已成功保存',
      };
    }

    const reopenedLocalSha256 = sha256Bytes(bytes);
    const verified =
      constantTimeSha256Equals(reopenedLocalSha256, expectedSha256) &&
      constantTimeSha256Equals(reopenedLocalSha256, rec.sha256Digest);

    const verification = LocalFileReopenVerificationSchema.parse({
      artifactId: rec.artifactId,
      releaseId: rec.releaseId,
      serverReleaseReceiptId: resolvedReceiptId,
      serverReleasedSha256: expectedSha256,
      reopenedLocalSha256,
      reopenedByteLength: bytes.byteLength,
      serverReceiptOnlyDoesNotProveLocalSave: true,
      verified,
      verifiedAt: now,
    });

    return {
      ok: true,
      verification: {
        ...verification,
        originalReleaseEpoch: entry.originalReleaseEpoch,
        currentControlEpoch: input.currentControlEpoch ?? entry.controlEpoch,
      },
    };
  }

  getReceipt(receiptId: string): DownloadReceiptRecord | null {
    const rec = this.receipts.get(receiptId);
    return rec ? structuredClone(rec) : null;
  }

  invalidateByOpportunity(
    opportunityId: string,
    reason: string,
    invalidatedAt: string,
  ): string[] {
    const ids: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.record.opportunityId === opportunityId) {
        entry.record.approvalStatus = 'invalidated';
        entry.revokedAt = entry.revokedAt ?? invalidatedAt;
        entry.revocationReason = reason;
        ids.push(entry.record.artifactId);
      }
    }
    return ids.sort();
  }

  invalidateByRelease(
    releaseId: string,
    reason: string,
    invalidatedAt: string,
  ): string[] {
    const ids: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.record.releaseId === releaseId) {
        entry.record.approvalStatus = 'invalidated';
        entry.revokedAt = entry.revokedAt ?? invalidatedAt;
        entry.revocationReason = reason;
        ids.push(entry.record.artifactId);
      }
    }
    return ids.sort();
  }
}

declare global {
  var __opcorbitArtifactVault: ArtifactVaultService | undefined;
}

export function getArtifactVault(): ArtifactVaultService {
  if (!globalThis.__opcorbitArtifactVault) {
    globalThis.__opcorbitArtifactVault = new ArtifactVaultService(
      getReleaseStore(),
    );
  }
  return globalThis.__opcorbitArtifactVault;
}

export function resetArtifactVault(
  releaseStore: ReleaseStore = getReleaseStore(),
): ArtifactVaultService {
  globalThis.__opcorbitArtifactVault = new ArtifactVaultService(releaseStore);
  return globalThis.__opcorbitArtifactVault;
}

export function verifyReopenedBytes(
  input: VerifyReopenedBytesInput,
  vault: ArtifactVaultService = getArtifactVault(),
): VerifyReopenedBytesResult {
  return vault.verifyReopenedBytes(input);
}
