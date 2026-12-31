/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B1 Role Domain Service (`ROLE`: B09).
 *
 * Guarantees:
 * - Partitioned `botRevision` ownership only: NEVER overwrites access, model, or knowledge.
 * - Manager-only writes (`owner`, bot owner, or explicit `managerActorIds`; blocks `readonly`/`reviewer`
 *   with 403 `READ_ONLY_ROLE` and non-manager `member` with 403 `FORBIDDEN`).
 * - Conditional optimistic-lock updates (`expectedBotRevision === current.botRevision`):
 *   competing stale writer ALWAYS receives `409 REVISION_CONFLICT` with `currentRevision` and
 *   NEVER overwrites the committed newer revision (`v2`).
 * - Immutable revision history (`wb30_bot_role_revisions`) & `BotRoleSnapshotReadPort` so Wave A1
 *   pins `latestRunBotRevision === savedRevision` on new runs while older runs keep their snapshot.
 * - Strictly isolated trials (`isolation: 'profile-trial-only'`) running on `OfflineExecutorPort`
 *   in a dedicated trial namespace with `realModelCalls === 0`, `formalMessageCountImpact: 0`,
 *   `externalDispatchCount: 0`, and ZERO mutation to formal `botRevision` or formal history.
 * - Metadata-only sanitized audit records (zero credentials, zero raw instruction/trial bodies).
 */

import {
  WB30_OFFLINE_EXECUTION_CHANNEL,
  assertNoForbiddenKeys,
  executeIdempotentCommand,
  hashCanonicalPayload,
  isValidWb30Identifier,
  parseCmd,
  parseSpace,
  sha256Hex,
  wb30Err,
  wb30Ok,
  type AuditPort,
  type BotPolicyPort,
  type ClockPort,
  type OfflineExecutorObservation,
  type OfflineExecutorPort,
  type OperationStorePort,
  type OutboxPort,
  type TransactionRunnerPort,
  type Wb30ActorContext,
  type Wb30AuthorizeFn,
  type Wb30Cmd,
  type Wb30Result,
  type Wb30RunUsage,
  type Wb30Space,
  type Wb30TransactionContext,
} from '../core/index.ts';
import { InMemoryRoleStore } from './store.ts';
import {
  WB30_ROLE_DEFAULT_TRIAL_DISCLOSURE,
  WB30_ROLE_TRIAL_ISOLATION,
  type BotRoleDraftInput,
  type BotRoleRecord,
  type BotRoleRevisionRecord,
  type BotRoleRevisionSnapshot,
  type BotRoleSnapshotReadPort,
  type BotTrialRecord,
  type CreateBotTrialInput,
  type CreateBotTrialViewResult,
  type GetBotRoleInput,
  type GetBotRoleViewResult,
  type PatchBotRoleInput,
  type PatchBotRoleViewResult,
  type RoleRevisionHistoryEntry,
  type RoleStorePort,
} from './types.ts';

export interface RoleServicePorts {
  readonly authorize: Wb30AuthorizeFn;
  readonly operationStore: OperationStorePort;
  readonly auditStore: AuditPort;
  readonly outboxStore: OutboxPort;
  readonly clock: ClockPort;
  readonly transactionRunner: TransactionRunnerPort;
  readonly executor: OfflineExecutorPort;
  readonly store?: RoleStorePort;
  /**
   * Optional cross-slice `BotPolicyPort` (from Wave A4) to enforce lifecycle/editability
   * constraints (e.g., blocking edits on deactivated/unknown bots).
   */
  readonly botPolicyPort?: BotPolicyPort;
  /**
   * Optional custom manager authorization hook (deny-overrides on top of base manager rules).
   */
  readonly canManageBot?: (
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      space: Wb30Space;
      roleRecord: BotRoleRecord;
    }>,
  ) => Promise<Wb30Result<boolean>>;
  /**
   * Optional transactional callback when a new formal `botRevision` commits so I-B
   * can synchronize `botRevision` to other read models without touching access/model/knowledge.
   */
  readonly onRoleRevisionCommitted?: (
    snapshot: BotRoleRevisionSnapshot,
    tx: Wb30TransactionContext,
  ) => Promise<void>;
  readonly trialDisclosure?: string;
}

export interface RoleService extends BotRoleSnapshotReadPort {
  readonly roleSnapshotPort: BotRoleSnapshotReadPort;
  readonly store: RoleStorePort;

  getBotRole(
    actor: Wb30ActorContext,
    input: GetBotRoleInput,
  ): Promise<Wb30Result<GetBotRoleViewResult>>;

  patchBotRole(
    actor: Wb30ActorContext,
    cmd: PatchBotRoleInput,
  ): Promise<Wb30Result<PatchBotRoleViewResult>>;

  createBotTrial(
    actor: Wb30ActorContext,
    cmd: CreateBotTrialInput,
  ): Promise<Wb30Result<CreateBotTrialViewResult>>;

  listBotTrials(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<readonly BotTrialRecord[]>>;
}

const PATCH_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'expectedBotRevision',
  'draft',
  'changeLabel',
]);

const TRIAL_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'expectedBotRevision',
  'draft',
  'input',
  'isolation',
]);

const DRAFT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'instruction',
  'roleLabel',
]);

const MAX_NAME_LEN = 128;
const MAX_DESCRIPTION_LEN = 512;
const MAX_ROLE_LABEL_LEN = 128;
const MAX_INSTRUCTION_LEN = 16_000;
const MAX_CHANGE_LABEL_LEN = 128;
const MAX_TRIAL_INPUT_LEN = 8_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function validateAllowedOwnKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): Wb30Result<void> {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains unexpected or disallowed field "${key}". Role endpoints only accept role partition fields.`,
      );
    }
  }
  return wb30Ok(undefined);
}

function sameSpace(a: Wb30Space, b: Wb30Space): boolean {
  if (a.kind === 'personal') {
    return b.kind === 'personal';
  }
  return b.kind === 'project' && a.projectId === b.projectId;
}

function spaceKey(space: Wb30Space): string {
  return space.kind === 'personal' ? 'personal' : `project:${space.projectId}`;
}

function extractBaseCmd(input: Record<string, unknown>): Wb30Result<Wb30Cmd> {
  return parseCmd({
    operationId: readOwn(input, 'operationId'),
    space: readOwn(input, 'space'),
    expectedRevision: readOwn(input, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
  });
}

function parseRoleDraft(
  raw: unknown,
  operationId?: string,
): Wb30Result<BotRoleDraftInput> {
  const guard = assertNoForbiddenKeys(raw, 'draft');
  if (!guard.ok) return guard;
  if (!isPlainRecord(raw)) {
    return wb30Err('VALIDATION_ERROR', 'draft must be a plain object.', {
      operationId,
    });
  }
  const keyCheck = validateAllowedOwnKeys(raw, DRAFT_ALLOWED_KEYS, 'draft');
  if (!keyCheck.ok) return keyCheck;

  const rawInstruction = readOwn(raw, 'instruction');
  if (
    typeof rawInstruction !== 'string' ||
    rawInstruction.trim().length === 0 ||
    rawInstruction.length > MAX_INSTRUCTION_LEN
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      `draft.instruction must be a non-empty string (<= ${MAX_INSTRUCTION_LEN} chars).`,
      { operationId },
    );
  }

  const rawRoleLabel = readOwn(raw, 'roleLabel');
  if (
    typeof rawRoleLabel !== 'string' ||
    rawRoleLabel.trim().length === 0 ||
    rawRoleLabel.trim().length > MAX_ROLE_LABEL_LEN
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      `draft.roleLabel must be a non-empty string (<= ${MAX_ROLE_LABEL_LEN} chars).`,
      { operationId },
    );
  }

  let name: string | undefined;
  if (Object.hasOwn(raw, 'name') && raw.name !== undefined) {
    if (
      typeof raw.name !== 'string' ||
      raw.name.trim().length === 0 ||
      raw.name.trim().length > MAX_NAME_LEN
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        `draft.name must be a non-empty string (<= ${MAX_NAME_LEN} chars) when provided.`,
        { operationId },
      );
    }
    name = raw.name.trim();
  }

  let description: string | undefined;
  if (Object.hasOwn(raw, 'description') && raw.description !== undefined) {
    if (
      typeof raw.description !== 'string' ||
      raw.description.length > MAX_DESCRIPTION_LEN
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        `draft.description must be a string (<= ${MAX_DESCRIPTION_LEN} chars) when provided.`,
        { operationId },
      );
    }
    description = raw.description.trim();
  }

  return wb30Ok(
    Object.freeze({
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      instruction: rawInstruction,
      roleLabel: rawRoleLabel.trim(),
    }),
  );
}

function resolveOptionalExpectedBotRevision(
  baseCmd: Wb30Cmd,
  rawExpectedBotRevision: unknown,
): Wb30Result<string | null> {
  let explicitRev: string | null = null;
  if (rawExpectedBotRevision !== undefined && rawExpectedBotRevision !== null) {
    if (!isValidWb30Identifier(rawExpectedBotRevision)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'expectedBotRevision must be null or a valid revision identifier.',
        { operationId: baseCmd.operationId },
      );
    }
    explicitRev = rawExpectedBotRevision;
  }

  if (
    explicitRev !== null &&
    baseCmd.expectedRevision !== null &&
    explicitRev !== baseCmd.expectedRevision
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'expectedBotRevision must match cmd.expectedRevision when both are specified.',
      { operationId: baseCmd.operationId },
    );
  }

  return wb30Ok(explicitRev ?? baseCmd.expectedRevision);
}

function isBotVisibleInSpace(
  role: BotRoleRecord,
  actor: Wb30ActorContext,
  space: Wb30Space,
): boolean {
  if (role.tenantId !== actor.tenantId) {
    return false;
  }
  if (!role.allowedSpaces.some((allowed) => sameSpace(allowed, space))) {
    return false;
  }
  if (space.kind === 'personal') {
    return role.ownerActorId === actor.actorId;
  }
  return true;
}

function isBaseRoleManager(
  actor: Wb30ActorContext,
  role: BotRoleRecord,
  space: Wb30Space,
): boolean {
  if (actor.role !== 'owner' && actor.role !== 'member') {
    return false;
  }
  if (space.kind === 'personal') {
    return role.ownerActorId === actor.actorId;
  }
  if (actor.role === 'owner') {
    return true;
  }
  if (role.ownerActorId === actor.actorId) {
    return true;
  }
  return role.managerActorIds.includes(actor.actorId);
}

function toHistoryEntry(rev: BotRoleRevisionRecord): RoleRevisionHistoryEntry {
  return Object.freeze({
    botRevision: rev.botRevision,
    revision: rev.botRevision,
    version: rev.version,
    name: rev.name,
    description: rev.description,
    roleLabel: rev.roleLabel,
    label: rev.changeLabel,
    date: rev.createdAt,
    createdAt: rev.createdAt,
    actorId: rev.actorId,
    operationId: rev.operationId,
  });
}

function buildDefaultChangeLabel(
  previous: BotRoleRecord,
  next: Readonly<{
    name: string;
    description: string;
    instruction: string;
    roleLabel: string;
  }>,
): string {
  const instructionChanged = previous.instruction !== next.instruction;
  const metaChanged =
    previous.name !== next.name ||
    previous.description !== next.description ||
    previous.roleLabel !== next.roleLabel;
  if (instructionChanged && metaChanged) {
    return '更新角色信息与工作指令';
  }
  if (instructionChanged) {
    return '修改工作指令';
  }
  if (metaChanged) {
    return '更新角色信息';
  }
  return '保存角色版本';
}

function estimateOfflineTrialTokens(
  instruction: string,
  input: string,
  reply: string,
): Readonly<{ inputTokens: number; outputTokens: number }> {
  const inputChars = instruction.length + input.length;
  const inputTokens = Math.max(12, Math.ceil(inputChars / 3));
  const outputTokens = Math.max(16, Math.ceil(reply.length / 3));
  return Object.freeze({ inputTokens, outputTokens });
}

function synthesizeIsolatedTrialReply(params: {
  name: string;
  roleLabel: string;
  instruction: string;
  input: string;
  draftRevision: string;
}): string {
  const firstLine =
    params.instruction
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? params.instruction.trim();
  const compactRule =
    firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine;
  const compactInput =
    params.input.length > 120
      ? `${params.input.slice(0, 120)}…`
      : params.input;

  return [
    `[隔离试聊 · 离线模拟 · ${params.draftRevision}]`,
    `角色草稿：${params.name}（${params.roleLabel}）；遵循指令要点：「${compactRule}」。`,
    `试聊回应：已针对「${compactInput}」生成隔离预览结果。本条试聊不写入正式对话历史、不改变正式版本、不触发任何外发或真实模型调用。`,
  ].join('\n');
}

interface CompletableOfflineExecutor extends OfflineExecutorPort {
  completeRun?(
    runId: string,
    options?: Readonly<{
      inputTokens?: number;
      outputTokens?: number;
      costCents?: number | null;
      currency?: string | null;
    }>,
  ): OfflineExecutorObservation;
}

export function createRoleService(ports: RoleServicePorts): RoleService {
  const {
    authorize,
    operationStore,
    auditStore,
    outboxStore,
    clock,
    transactionRunner,
    executor,
    botPolicyPort,
    canManageBot,
    onRoleRevisionCommitted,
  } = ports;
  const store = ports.store ?? new InMemoryRoleStore();
  const trialDisclosure =
    ports.trialDisclosure ?? WB30_ROLE_DEFAULT_TRIAL_DISCLOSURE;

  async function resolveVisibleRoleAndSpace(
    actor: Wb30ActorContext,
    botId: string,
    requestedSpace: Wb30Space | null | undefined,
    tx?: Wb30TransactionContext,
  ): Promise<Wb30Result<Readonly<{ role: BotRoleRecord; space: Wb30Space }>>> {
    if (!isValidWb30Identifier(botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }

    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) {
      return baseAuth;
    }

    let parsedSpace: Wb30Space | null = null;
    if (requestedSpace !== undefined && requestedSpace !== null) {
      const spaceRes = parseSpace(requestedSpace);
      if (!spaceRes.ok) {
        return spaceRes;
      }
      parsedSpace = spaceRes.data;
      const spaceAuth = await authorize(actor, parsedSpace);
      if (!spaceAuth.ok) {
        return spaceAuth;
      }
    }

    const role = await store.getRole(actor.tenantId, botId, tx);
    if (!role) {
      return wb30Err('NOT_FOUND', `Bot role "${botId}" was not found.`);
    }

    if (parsedSpace !== null) {
      if (!isBotVisibleInSpace(role, actor, parsedSpace)) {
        return wb30Err(
          'NOT_FOUND',
          `Bot role "${botId}" is not visible in the requested space.`,
        );
      }
      return wb30Ok(Object.freeze({ role, space: parsedSpace }));
    }

    let sawDeniedProject = false;
    for (const candidate of role.allowedSpaces) {
      if (candidate.kind === 'personal') {
        if (role.ownerActorId !== actor.actorId) {
          continue;
        }
        const authRes = await authorize(actor, candidate);
        if (authRes.ok) {
          return wb30Ok(Object.freeze({ role, space: candidate }));
        }
        return authRes;
      }
      const authRes = await authorize(actor, candidate);
      if (authRes.ok) {
        return wb30Ok(Object.freeze({ role, space: candidate }));
      }
      if (authRes.error.code === 'ACTOR_REVOKED' || authRes.error.code === 'UNAUTHENTICATED') {
        return authRes;
      }
      sawDeniedProject = true;
    }

    if (sawDeniedProject) {
      return wb30Err(
        'FORBIDDEN',
        `Actor "${actor.actorId}" is not authorized to access bot "${botId}".`,
      );
    }

    return wb30Err('NOT_FOUND', `Bot role "${botId}" was not found.`);
  }

  async function evaluateManagerPermission(
    actor: Wb30ActorContext,
    role: BotRoleRecord,
    space: Wb30Space,
  ): Promise<Wb30Result<boolean>> {
    if (!isBaseRoleManager(actor, role, space)) {
      return wb30Ok(false);
    }
    if (botPolicyPort) {
      const policyRes = await botPolicyPort.getBotPolicy(actor, {
        botId: role.botId,
        space,
      });
      if (!policyRes.ok) {
        return policyRes;
      }
      if (!policyRes.data.capabilities.canEdit) {
        return wb30Err(
          'CAPABILITY_UNSUPPORTED',
          `Bot "${role.botId}" cannot be edited in its current lifecycle/capability state (${policyRes.data.capabilities.unavailableReason ?? policyRes.data.lifecycle}).`,
        );
      }
    }
    if (canManageBot) {
      const customRes = await canManageBot(actor, {
        botId: role.botId,
        space,
        roleRecord: role,
      });
      if (!customRes.ok) {
        return customRes;
      }
      if (!customRes.data) {
        return wb30Ok(false);
      }
    }
    return wb30Ok(true);
  }

  async function getBotRole(
    actor: Wb30ActorContext,
    input: GetBotRoleInput,
  ): Promise<Wb30Result<GetBotRoleViewResult>> {
    const resolved = await resolveVisibleRoleAndSpace(
      actor,
      input.botId,
      input.space,
    );
    if (!resolved.ok) {
      return resolved;
    }
    const { role, space } = resolved.data;

    let canManage = false;
    const manageCheck = await evaluateManagerPermission(actor, role, space);
    if (manageCheck.ok) {
      canManage = manageCheck.data;
    } else if (manageCheck.error.code !== 'CAPABILITY_UNSUPPORTED') {
      return manageCheck;
    }

    const revisions = await store.listRevisions(actor.tenantId, role.botId);
    const history = Object.freeze(revisions.map(toHistoryEntry));

    return wb30Ok(
      Object.freeze({
        botId: role.botId,
        space,
        botRevision: role.botRevision,
        name: role.name,
        description: role.description,
        instruction: role.instruction,
        roleLabel: role.roleLabel,
        trialAvailable: role.trialAvailable,
        trialDisclosure,
        canManage,
        history,
        updatedAt: role.updatedAt,
      }),
      200,
    );
  }

  async function getCurrentRoleSnapshot(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<BotRoleRevisionSnapshot>> {
    const resolved = await resolveVisibleRoleAndSpace(
      actor,
      input.botId,
      input.space,
    );
    if (!resolved.ok) {
      return resolved;
    }
    const { role } = resolved.data;
    const snapshot = await store.getRevision(
      actor.tenantId,
      role.botId,
      role.botRevision,
    );
    if (!snapshot) {
      return wb30Ok(
        Object.freeze({
          tenantId: role.tenantId,
          botId: role.botId,
          space: role.space,
          botRevision: role.botRevision,
          version: role.botVersion,
          name: role.name,
          description: role.description,
          instruction: role.instruction,
          roleLabel: role.roleLabel,
          instructionSha256: sha256Hex(role.instruction),
          changeLabel: '当前角色快照',
          actorId: role.updatedByActorId,
          operationId: null,
          createdAt: role.updatedAt,
        }),
        200,
      );
    }
    return wb30Ok(snapshot, 200);
  }

  async function getRoleRevisionSnapshot(
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      botRevision: string;
      space?: Wb30Space | null;
    }>,
  ): Promise<Wb30Result<BotRoleRevisionSnapshot>> {
    if (!isValidWb30Identifier(input.botRevision)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'botRevision must be a valid revision identifier.',
      );
    }
    const resolved = await resolveVisibleRoleAndSpace(
      actor,
      input.botId,
      input.space,
    );
    if (!resolved.ok) {
      return resolved;
    }
    const snapshot = await store.getRevision(
      actor.tenantId,
      resolved.data.role.botId,
      input.botRevision,
    );
    if (!snapshot) {
      return wb30Err(
        'NOT_FOUND',
        `Role revision "${input.botRevision}" was not found for bot "${input.botId}".`,
      );
    }
    return wb30Ok(snapshot, 200);
  }

  async function patchBotRole(
    actor: Wb30ActorContext,
    cmd: PatchBotRoleInput,
  ): Promise<Wb30Result<PatchBotRoleViewResult>> {
    const guard = assertNoForbiddenKeys(cmd, 'patchBotRole');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }
    const keyCheck = validateAllowedOwnKeys(
      cmd,
      PATCH_ALLOWED_KEYS,
      'patchBotRole',
    );
    if (!keyCheck.ok) return keyCheck;

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const rawBotId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(rawBotId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }
    const botId = rawBotId;

    const expectedRevRes = resolveOptionalExpectedBotRevision(
      baseCmd,
      readOwn(cmd, 'expectedBotRevision'),
    );
    if (!expectedRevRes.ok) return expectedRevRes;
    const expectedBotRevision = expectedRevRes.data;

    const draftRes = parseRoleDraft(readOwn(cmd, 'draft'), baseCmd.operationId);
    if (!draftRes.ok) return draftRes;
    const draft = draftRes.data;

    let changeLabel: string | undefined;
    if (Object.hasOwn(cmd, 'changeLabel') && cmd.changeLabel !== undefined) {
      if (
        typeof cmd.changeLabel !== 'string' ||
        cmd.changeLabel.trim().length === 0 ||
        cmd.changeLabel.trim().length > MAX_CHANGE_LABEL_LEN
      ) {
        return wb30Err(
          'VALIDATION_ERROR',
          `changeLabel must be a non-empty string (<= ${MAX_CHANGE_LABEL_LEN} chars) when provided.`,
          { operationId: baseCmd.operationId },
        );
      }
      changeLabel = cmd.changeLabel.trim();
    }

    const canonicalPayload = {
      botId,
      expectedBotRevision,
      draft,
      ...(changeLabel !== undefined ? { changeLabel } : {}),
    };

    return executeIdempotentCommand({
      actor,
      action: 'wb30.role.patch',
      cmd: baseCmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        botId,
        expectedBotRevision,
        roleLabel: draft.roleLabel,
        instructionSha256: sha256Hex(draft.instruction),
        instructionLength: draft.instruction.length,
      },
      execute: async (tx, parsedCmd) => {
        if (expectedBotRevision === null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message:
                'An explicit expectedRevision or expectedBotRevision is required for conditional role updates.',
              retryable: false,
            },
            resourceId: botId,
          };
        }

        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Policy epoch is stale; refresh before saving role.',
              retryable: false,
            },
            resourceId: botId,
          };
        }

        const current = await store.getRole(actor.tenantId, botId, tx);
        if (!current || !isBotVisibleInSpace(current, actor, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Bot role "${botId}" was not found in the requested space.`,
              retryable: false,
            },
            resourceId: botId,
          };
        }

        if (parsedCmd.expectedPolicyEpoch < current.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Bot policy epoch advanced; refresh before saving role.',
              retryable: false,
              currentRevision: current.botRevision,
            },
            resourceId: botId,
            revision: current.botRevision,
          };
        }

        const manageRes = await evaluateManagerPermission(
          actor,
          current,
          parsedCmd.space,
        );
        if (!manageRes.ok) {
          return {
            ok: false,
            error: manageRes.error,
            resourceId: botId,
            revision: current.botRevision,
          };
        }
        if (!manageRes.data) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: `Actor "${actor.actorId}" is not permitted to manage role settings for bot "${botId}".`,
              retryable: false,
            },
            resourceId: botId,
            revision: current.botRevision,
          };
        }

        if (expectedBotRevision !== current.botRevision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected botRevision "${expectedBotRevision}" does not match current "${current.botRevision}". Local draft preserved; committed revision was not overwritten.`,
              retryable: false,
              currentRevision: current.botRevision,
            },
            resourceId: botId,
            revision: current.botRevision,
            auditMetadata: {
              botId,
              expectedBotRevision,
              currentBotRevision: current.botRevision,
            },
          };
        }

        const now = clock.nowIso();
        const nextVersion = current.botVersion + 1;
        const nextBotRevision = `botrev-${nextVersion}`;
        const nextName = draft.name !== undefined ? draft.name : current.name;
        const nextDescription =
          draft.description !== undefined
            ? draft.description
            : current.description;
        const nextInstruction = draft.instruction;
        const nextRoleLabel = draft.roleLabel;
        const instructionSha256 = sha256Hex(nextInstruction);
        const resolvedLabel =
          changeLabel ??
          buildDefaultChangeLabel(current, {
            name: nextName,
            description: nextDescription,
            instruction: nextInstruction,
            roleLabel: nextRoleLabel,
          });

        const nextRole: BotRoleRecord = Object.freeze({
          ...current,
          botVersion: nextVersion,
          botRevision: nextBotRevision,
          name: nextName,
          description: nextDescription,
          instruction: nextInstruction,
          roleLabel: nextRoleLabel,
          updatedByActorId: actor.actorId,
          updatedAt: now,
        });

        const revisionEntry: BotRoleRevisionRecord = Object.freeze({
          tenantId: current.tenantId,
          botId: current.botId,
          space: parsedCmd.space,
          botRevision: nextBotRevision,
          version: nextVersion,
          name: nextName,
          description: nextDescription,
          instruction: nextInstruction,
          roleLabel: nextRoleLabel,
          instructionSha256,
          changeLabel: resolvedLabel,
          actorId: actor.actorId,
          operationId: parsedCmd.operationId,
          createdAt: now,
        });

        const cas = await store.compareAndSwapRole(
          {
            tenantId: actor.tenantId,
            botId,
            expectedBotRevision,
            nextRole,
            revisionEntry,
          },
          tx,
        );

        if (cas.status === 'not_found') {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Bot role "${botId}" was not found.`,
              retryable: false,
            },
            resourceId: botId,
          };
        }

        if (cas.status === 'conflict') {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected botRevision "${expectedBotRevision}" does not match current "${cas.currentBotRevision}".`,
              retryable: false,
              currentRevision: cas.currentBotRevision,
            },
            resourceId: botId,
            revision: cas.currentBotRevision,
          };
        }

        if (onRoleRevisionCommitted) {
          await onRoleRevisionCommitted(cas.revisionEntry, tx);
        }

        const historyEntry = toHistoryEntry(cas.revisionEntry);

        return {
          ok: true,
          resourceId: botId,
          revision: nextBotRevision,
          httpStatus: 200,
          auditMetadata: {
            botId,
            previousBotRevision: current.botRevision,
            botRevision: nextBotRevision,
            version: nextVersion,
            roleLabel: nextRoleLabel,
            instructionSha256,
            instructionLength: nextInstruction.length,
            changeLabel: resolvedLabel,
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              botId,
              botRevision: nextBotRevision,
              previousBotRevision: current.botRevision,
              version: nextVersion,
              name: nextName,
              description: nextDescription,
              instruction: nextInstruction,
              roleLabel: nextRoleLabel,
              updatedAt: now,
              historyEntry,
            }),
          outboxEvents: [
            {
              eventType: 'wb30.role.revision.updated',
              payload: {
                botId,
                previousBotRevision: current.botRevision,
                botRevision: nextBotRevision,
                version: nextVersion,
                roleLabel: nextRoleLabel,
                instructionSha256,
              },
            },
          ],
        };
      },
    });
  }

  async function createBotTrial(
    actor: Wb30ActorContext,
    cmd: CreateBotTrialInput,
  ): Promise<Wb30Result<CreateBotTrialViewResult>> {
    const guard = assertNoForbiddenKeys(cmd, 'createBotTrial');
    if (!guard.ok) return guard;
    if (!isPlainRecord(cmd)) {
      return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
    }
    const keyCheck = validateAllowedOwnKeys(
      cmd,
      TRIAL_ALLOWED_KEYS,
      'createBotTrial',
    );
    if (!keyCheck.ok) return keyCheck;

    const baseCmdRes = extractBaseCmd(cmd);
    if (!baseCmdRes.ok) return baseCmdRes;
    const baseCmd = baseCmdRes.data;

    const rawBotId = readOwn(cmd, 'botId');
    if (!isValidWb30Identifier(rawBotId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
        operationId: baseCmd.operationId,
      });
    }
    const botId = rawBotId;

    const rawIsolation = readOwn(cmd, 'isolation');
    if (rawIsolation !== WB30_ROLE_TRIAL_ISOLATION) {
      return wb30Err(
        'VALIDATION_ERROR',
        `isolation must be strictly "${WB30_ROLE_TRIAL_ISOLATION}".`,
        { operationId: baseCmd.operationId },
      );
    }

    const expectedRevRes = resolveOptionalExpectedBotRevision(
      baseCmd,
      readOwn(cmd, 'expectedBotRevision'),
    );
    if (!expectedRevRes.ok) return expectedRevRes;
    const requestedBaseRevision = expectedRevRes.data;

    const draftRes = parseRoleDraft(readOwn(cmd, 'draft'), baseCmd.operationId);
    if (!draftRes.ok) return draftRes;
    const draft = draftRes.data;

    const rawInput = readOwn(cmd, 'input');
    if (
      typeof rawInput !== 'string' ||
      rawInput.trim().length === 0 ||
      rawInput.length > MAX_TRIAL_INPUT_LEN
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        `input must be a non-empty string (<= ${MAX_TRIAL_INPUT_LEN} chars).`,
        { operationId: baseCmd.operationId },
      );
    }
    const inputText = rawInput.trim();

    const canonicalPayload = {
      botId,
      expectedBotRevision: requestedBaseRevision,
      draft,
      input: inputText,
      isolation: WB30_ROLE_TRIAL_ISOLATION,
    };

    return executeIdempotentCommand({
      actor,
      action: 'wb30.role.trial.create',
      cmd: baseCmd,
      payload: canonicalPayload,
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        botId,
        expectedBotRevision: requestedBaseRevision,
        isolation: WB30_ROLE_TRIAL_ISOLATION,
        inputLength: inputText.length,
        instructionLength: draft.instruction.length,
        formalMessageCountImpact: 0,
        externalDispatchCount: 0,
      },
      execute: async (tx, parsedCmd) => {
        if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Policy epoch is stale; refresh before running isolated trial.',
              retryable: false,
            },
            resourceId: botId,
          };
        }

        const current = await store.getRole(actor.tenantId, botId, tx);
        if (!current || !isBotVisibleInSpace(current, actor, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Bot role "${botId}" was not found in the requested space.`,
              retryable: false,
            },
            resourceId: botId,
          };
        }

        const manageRes = await evaluateManagerPermission(
          actor,
          current,
          parsedCmd.space,
        );
        if (!manageRes.ok) {
          return {
            ok: false,
            error: manageRes.error,
            resourceId: botId,
            revision: current.botRevision,
          };
        }
        if (!manageRes.data) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: `Actor "${actor.actorId}" is not permitted to run role draft trials for bot "${botId}".`,
              retryable: false,
            },
            resourceId: botId,
            revision: current.botRevision,
          };
        }

        if (!current.trialAvailable) {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_UNSUPPORTED',
              httpStatus: 422,
              message: `Isolated role trial is not enabled for bot "${botId}".`,
              retryable: false,
            },
            resourceId: botId,
            revision: current.botRevision,
          };
        }

        // Verify requestedBaseRevision (when provided) refers to either the current or a real historical revision.
        const trialBaseRevision = requestedBaseRevision ?? current.botRevision;
        if (trialBaseRevision !== current.botRevision) {
          const baseSnapshot = await store.getRevision(
            actor.tenantId,
            botId,
            trialBaseRevision,
            tx,
          );
          if (!baseSnapshot) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Trial base revision "${trialBaseRevision}" does not exist for bot "${botId}" (current "${current.botRevision}").`,
                retryable: false,
                currentRevision: current.botRevision,
              },
              resourceId: botId,
              revision: current.botRevision,
            };
          }
        }

        const now = clock.nowIso();
        const trialName = draft.name !== undefined ? draft.name : current.name;
        const trialDescription =
          draft.description !== undefined
            ? draft.description
            : current.description;
        const draftSha256 = hashCanonicalPayload({
          baseBotRevision: trialBaseRevision,
          name: trialName,
          description: trialDescription,
          instruction: draft.instruction,
          roleLabel: draft.roleLabel,
        });
        const draftRevision = `trialdraft_${draftSha256.slice(0, 16)}`;
        const trialNamespace = `trial:${actor.tenantId}:${spaceKey(parsedCmd.space)}:${botId}:${actor.actorId}`;
        const trialId = `trial_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${botId}:${parsedCmd.operationId}:trial`,
        ).slice(0, 24)}`;
        const runId = `trialrun_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${botId}:${parsedCmd.operationId}:run`,
        ).slice(0, 24)}`;
        const requestId = `trialreq_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${botId}:${parsedCmd.operationId}:req`,
        ).slice(0, 24)}`;

        const reply = synthesizeIsolatedTrialReply({
          name: trialName,
          roleLabel: draft.roleLabel,
          instruction: draft.instruction,
          input: inputText,
          draftRevision,
        });
        const tokenEstimate = estimateOfflineTrialTokens(
          draft.instruction,
          inputText,
          reply,
        );

        const realCallsBefore = executor.realModelCalls;
        let observation = await executor.startRun({
          runId,
          requestId,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          ref: Object.freeze({
            space: parsedCmd.space,
            botId,
            conversationId: `trial-ns:${trialId}`,
            messageId: `trial-msg:${trialId}`,
            revision: draftRevision,
          }),
          configuredModelId: 'profile-trial-offline',
          promptText: `[profile-trial-only:${draftRevision}] ${inputText}`,
          contextMessageIds: Object.freeze([]),
          contextSelections: Object.freeze([]),
          knowledgeRefs: Object.freeze([]),
          noTransfer: true,
        });

        // Finalize offline trial run with zero external cost when executor supports synchronous completion.
        const completable = executor as CompletableOfflineExecutor;
        if (
          observation.state === 'running' &&
          typeof completable.completeRun === 'function'
        ) {
          observation = completable.completeRun(runId, {
            inputTokens: tokenEstimate.inputTokens,
            outputTokens: tokenEstimate.outputTokens,
            costCents: 0,
            currency: 'CNY',
          });
        }

        // Fail-closed: isolated trials MUST strictly run offline with realModelCalls === 0.
        if (
          executor.realModelCalls !== 0 ||
          executor.realModelCalls !== realCallsBefore ||
          observation.actualExecutionChannel !== WB30_OFFLINE_EXECUTION_CHANNEL
        ) {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_UNSUPPORTED',
              httpStatus: 422,
              message:
                'Isolated role trial requires offline-stub execution with zero real model calls.',
              retryable: false,
            },
            resourceId: botId,
            revision: current.botRevision,
          };
        }

        const totalTokens =
          tokenEstimate.inputTokens + tokenEstimate.outputTokens;
        const usage: Wb30RunUsage =
          observation.usage.state === 'confirmed'
            ? observation.usage
            : Object.freeze({
                state: 'confirmed',
                requestId,
                receiptId: `usage_${sha256Hex(`${requestId}:${totalTokens}`).slice(0, 20)}`,
                inputTokens: tokenEstimate.inputTokens,
                outputTokens: tokenEstimate.outputTokens,
                totalTokens,
                costCents: 0,
                currency: 'CNY',
              });

        const trialRecord: BotTrialRecord = Object.freeze({
          trialId,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          botId,
          space: parsedCmd.space,
          operationId: parsedCmd.operationId,
          trialNamespace,
          isolation: WB30_ROLE_TRIAL_ISOLATION,
          baseBotRevision: current.botRevision,
          draftRevision,
          draftSha256,
          runId,
          requestId,
          inputLength: inputText.length,
          reply,
          actualExecutionChannel: observation.actualExecutionChannel,
          actualModelVersion: observation.actualModelVersion,
          usage,
          formalMessageCountImpact: 0,
          externalDispatchCount: 0,
          realModelCalls: 0,
          createdAt: now,
        });

        await store.saveTrial(trialRecord, tx);

        return {
          ok: true,
          resourceId: trialId,
          revision: draftRevision,
          httpStatus: 201,
          auditMetadata: {
            botId,
            trialId,
            runId,
            requestId,
            trialNamespace,
            isolation: WB30_ROLE_TRIAL_ISOLATION,
            baseBotRevision: current.botRevision,
            draftRevision,
            draftSha256,
            inputLength: inputText.length,
            actualExecutionChannel: observation.actualExecutionChannel,
            actualModelVersion: observation.actualModelVersion,
            formalMessageCountImpact: 0,
            externalDispatchCount: 0,
            realModelCalls: 0,
            ...(usage.state === 'confirmed'
              ? {
                  inputTokens: usage.inputTokens,
                  outputTokens: usage.outputTokens,
                  totalTokens: usage.totalTokens,
                }
              : {}),
          },
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              botId,
              trialId,
              requestId,
              baseBotRevision: current.botRevision,
              draftRevision,
              trialNamespace,
              isolation: WB30_ROLE_TRIAL_ISOLATION,
              reply,
              actualExecutionChannel: observation.actualExecutionChannel,
              actualModelVersion: observation.actualModelVersion,
              usage,
              formalMessageCountImpact: 0,
              externalDispatchCount: 0,
              realModelCalls: 0,
              createdAt: now,
            }),
          // Isolated trials NEVER emit external dispatch outbox events.
          outboxEvents: [],
        };
      },
    });
  }

  async function listBotTrials(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<readonly BotTrialRecord[]>> {
    const resolved = await resolveVisibleRoleAndSpace(
      actor,
      input.botId,
      input.space,
    );
    if (!resolved.ok) {
      return resolved;
    }
    const trials = await store.listTrialsByBot(
      actor.tenantId,
      resolved.data.role.botId,
      actor.actorId,
    );
    return wb30Ok(trials, 200);
  }

  const roleSnapshotPort: BotRoleSnapshotReadPort = Object.freeze({
    getCurrentRoleSnapshot,
    getRoleRevisionSnapshot,
  });

  return Object.freeze({
    roleSnapshotPort,
    store,
    getBotRole,
    getCurrentRoleSnapshot,
    getRoleRevisionSnapshot,
    patchBotRole,
    createBotTrial,
    listBotTrials,
  });
}
