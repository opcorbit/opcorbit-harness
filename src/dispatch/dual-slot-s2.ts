import { createHash, randomUUID } from 'node:crypto';
import {
  S2DualSlotRunSchema,
  S2SlotExecutionSchema,
  type S2DualSlotRun,
} from '@contracts/extended-w3';
import {
  ExecutionModeSchema,
  type ExecutionMode,
} from '@contracts/identity';
import {
  ControlRevocationError,
  DEFAULT_MAX_HEARTBEAT_AGE_MS,
  assertNotRevokedSync,
  type ControlEpochMemoryView,
} from '@/control-plane/epoch-memory';

/**
 * Wave 3 · Slot 7 (`B2` · `S2` · US-078, US-094, US-095):
 * Read-Only BYOK Dual-Slot Real Parallelism, 3-Pair Overlap Proof,
 * Urgent Task Insertion, Safe S1 Downgrade, and 122-Item Checklist Splitting.
 */

export const S2_MAX_CONCURRENT_SLOTS = 2 as const;
export const S1_DOWNGRADED_MAX_CONCURRENCY = 1 as const;
export const S2_MAX_SUBGRAPH_NODES = 8 as const;
export const S2_REQUIRED_OVERLAP_PAIRS = 3 as const;

export type S2SideEffectKind =
  | 'none'
  | 'db_write'
  | 'external_write'
  | 'file_mutation'
  | 'message_send';

export type S2DowngradeTrigger =
  | 'revocation'
  | 'quota_breach'
  | 'fault'
  | 'manual_operator';

export type S2ErrorCode =
  | 'S2_WRITE_TASK_REJECTED'
  | 'S2_NON_BYOK_MODE_REJECTED'
  | 'S2_SUBGRAPH_NODE_LIMIT_EXCEEDED'
  | 'S2_CONCURRENCY_LIMIT_EXCEEDED'
  | 'S2_STALE_SLOT_FENCE'
  | 'S2_AUTO_CHAIN_FORBIDDEN'
  | 'S2_HUMAN_APPROVAL_REQUIRED'
  | 'S2_BATCH_EXECUTION_IN_PROGRESS'
  | 'S2_BATCH_ALREADY_EXECUTED'
  | 'S2_OVERLAP_PROOF_FAILED'
  | 'S2_EMPTY_TASK_BATCH'
  | 'S2_BATCH_NOT_FOUND';

export class S2DispatchError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 422;
  readonly code: S2ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: 400 | 403 | 404 | 409 | 422,
    code: S2ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'S2DispatchError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class S2EligibilityError extends S2DispatchError {
  constructor(
    code: 'S2_WRITE_TASK_REJECTED' | 'S2_NON_BYOK_MODE_REJECTED',
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(422, code, message, details);
    this.name = 'S2EligibilityError';
  }
}

export class S2SubGraphLimitError extends S2DispatchError {
  constructor(nodeCount: number) {
    super(
      422,
      'S2_SUBGRAPH_NODE_LIMIT_EXCEEDED',
      `S2 sub-graph node count ${nodeCount} exceeds hard limit of ${S2_MAX_SUBGRAPH_NODES} nodes`,
      { nodeCount, maxNodes: S2_MAX_SUBGRAPH_NODES },
    );
    this.name = 'S2SubGraphLimitError';
  }
}

export class S2StaleFenceError extends S2DispatchError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(409, 'S2_STALE_SLOT_FENCE', message, details);
    this.name = 'S2StaleFenceError';
  }
}

export class S2AutoChainForbiddenError extends S2DispatchError {
  constructor(message = 'S2 checklist sub-graphs strictly forbid automatic chaining (autoChain must be false)') {
    super(422, 'S2_AUTO_CHAIN_FORBIDDEN', message, { autoChain: false });
    this.name = 'S2AutoChainForbiddenError';
  }
}

export class S2HumanApprovalRequiredError extends S2DispatchError {
  constructor(batchId: string, batchIndex: number) {
    super(
      409,
      'S2_HUMAN_APPROVAL_REQUIRED',
      `Sub-graph batch #${batchIndex} (${batchId}) requires explicit human approval before execution`,
      { batchId, batchIndex },
    );
    this.name = 'S2HumanApprovalRequiredError';
  }
}

export interface S2TaskInput {
  nodeId: string;
  title: string;
  readOnly: boolean;
  executionMode: ExecutionMode | string;
  sideEffectKind?: S2SideEffectKind;
  priority?: 'normal' | 'urgent';
  estimatedCostCents?: number;
  /** Optional simulated async read-only BYOK execution duration in ms */
  workDurationMs?: number;
  /** Optional fault injection flag for deterministic S1 downgrade testing */
  injectFault?: boolean;
  /** Optional custom async executor function (for real IO / test hooks) */
  execute?: (ctx: S2SlotExecutionContext) => Promise<S2TaskExecutionOutput | void>;
}

export interface S2TaskExecutionOutput {
  summary?: string;
  actualCostCents?: number;
  artifactDigest?: string;
}

export interface S2SlotLease {
  leaseId: string;
  runId: string;
  slotIndex: 1 | 2;
  nodeId: string;
  slotFence: number;
  policyEpoch: number;
  controlEpoch: number;
  acquiredAtIso: string;
  acquiredAtPerfMs: number;
  released: boolean;
  invalidatedReason: string | null;
}

export interface S2SlotExecutionContext {
  runId: string;
  slotIndex: 1 | 2;
  slotFence: number;
  leaseId: string;
  nodeId: string;
  priority: 'normal' | 'urgent';
  policyEpoch: number;
  controlEpoch: number;
  isDowngradedToS1: () => boolean;
  assertFenceValid: () => void;
}

export interface S2SlotExecutionRecord {
  executionId: string;
  leaseId: string;
  slotIndex: 1 | 2;
  slotFence: number;
  nodeId: string;
  title: string;
  priority: 'normal' | 'urgent';
  readOnly: true;
  executionMode: 'byok';
  startedAt: string;
  endedAt: string;
  startedAtPerfMs: number;
  endedAtPerfMs: number;
  durationMs: number;
  status: 'completed' | 'failed' | 'aborted_revoked';
  executedUnderMode: 'S2' | 'S1_downgraded';
  actualCostCents: number;
  summary: string;
  errorMessage: string | null;
}

export interface S2OverlapPairProof {
  pairIndex: number;
  slot1NodeId: string;
  slot2NodeId: string;
  slot1Fence: number;
  slot2Fence: number;
  slot1StartedAt: string;
  slot1EndedAt: string;
  slot2StartedAt: string;
  slot2EndedAt: string;
  overlapWindowStartPerfMs: number;
  overlapWindowEndPerfMs: number;
  /** High-resolution overlap duration in ms from `performance.now()` */
  overlapMs: number;
  /** Wall-clock ISO overlap duration in ms */
  overlapIsoMs: number;
}

export interface S2DowngradeEvent {
  downgradedAt: string;
  trigger: S2DowngradeTrigger;
  reason: string;
  previousMaxConcurrency: 2;
  newMaxConcurrency: 1;
  fenceAtDowngrade: number;
  activeSlotFencesPreserved: number[];
}

export interface S2QuotaPolicy {
  quotaCapCents: number;
  alreadySpentCents?: number;
}

export interface S2RevocationHookContext {
  controlMemory?: ControlEpochMemoryView;
  partitionKey?: string;
  expectedControlEpoch?: number;
  maxHeartbeatAgeMs?: number;
  /** Optional custom sync check (e.g. RuntimeState.assertMutationAllowedSync) */
  assertNotRevoked?: () => void;
}

export interface S2RunInput {
  runId?: string;
  tenantId: string;
  projectId: string;
  workGraphId: string;
  policyEpoch?: number;
  controlEpoch?: number;
  tasks: S2TaskInput[];
  quotaPolicy?: S2QuotaPolicy;
  revocation?: S2RevocationHookContext;
  /** Require verified >= 3 concurrent pairs with overlapMs > 0 */
  requireThreePairOverlap?: boolean;
  /** Default simulated read-only BYOK work duration when a task omits execute/workDurationMs */
  defaultTaskDurationMs?: number;
}

export interface S2DualSlotRunReport {
  runId: string;
  tenantId: string;
  projectId: string;
  workGraphId: string;
  version: number;
  executionMode: 'byok';
  readOnly: true;
  configuredMaxSlots: 2;
  effectiveMaxConcurrency: 1 | 2;
  peakObservedConcurrency: number;
  subGraphNodeCount: number;
  overlapWindowMs: number;
  overlapPairs: S2OverlapPairProof[];
  threePairOverlapVerified: boolean;
  downgradedToS1: boolean;
  downgradeReason: string | null;
  downgradeEvents: S2DowngradeEvent[];
  postDowngradeMaxConcurrency: number;
  urgentInsertedNodeIds: string[];
  executionOrderNodeIds: string[];
  latestSlotFence: number;
  totalSpentCents: number;
  status: S2DualSlotRun['status'];
  slotExecutions: S2SlotExecutionRecord[];
  /** Strict frozen contract record validated via `S2DualSlotRunSchema.parse` */
  contractRun: S2DualSlotRun;
  createdAt: string;
  completedAt: string;
}

export interface S2ChecklistItemInput {
  itemId: string;
  title: string;
  readOnly: boolean;
  executionMode: ExecutionMode | string;
  sideEffectKind?: S2SideEffectKind;
  priority?: 'normal' | 'urgent';
  estimatedCostCents?: number;
}

export interface S2ChecklistSubGraphBatch {
  batchId: string;
  batchIndex: number;
  nodeCount: number;
  items: Array<{
    itemId: string;
    title: string;
    readOnly: true;
    executionMode: 'byok';
    priority: 'normal' | 'urgent';
    estimatedCostCents: number;
  }>;
  batchDigestSha256: string;
  autoChain: false;
  approvalStatus: 'pending_human_approval' | 'approved_for_single_batch';
  approvedByActorId: string | null;
  approvedAt: string | null;
  approvalNote: string | null;
  /** Terminal for approval and execution. Approval metadata remains for audit. */
  executed: boolean;
  executedRunId: string | null;
  executedAt: string | null;
}

export interface S2ChecklistPartitionPlan {
  planId: string;
  tenantId: string;
  projectId: string;
  workGraphId: string;
  version: number;
  totalItems: number;
  maxNodesPerSubGraph: 8;
  batchCount: number;
  /** Strictly false — automatic chaining across batches is forbidden (US-095) */
  autoChain: false;
  requireExplicitHumanApprovalPerBatch: true;
  checklistDigestSha256: string;
  batches: S2ChecklistSubGraphBatch[];
  urgentInsertedItemIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PartitionChecklistInput {
  planId?: string;
  tenantId: string;
  projectId: string;
  workGraphId: string;
  items: S2ChecklistItemInput[];
  /** Explicitly rejected if set to true */
  autoChain?: boolean;
  maxNodesPerSubGraph?: number;
}

function sha256Hex(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/**
 * Strictly validates that a task is eligible for S2 Read-Only BYOK dual-slot execution.
 * Rejects any write/side-effecting task or non-BYOK execution mode (`byos_internal_self_use`, `n1x_vllm`, etc.).
 */
export function assertS2TaskEligibility(task: {
  nodeId?: string;
  itemId?: string;
  readOnly: boolean;
  executionMode: ExecutionMode | string;
  sideEffectKind?: S2SideEffectKind;
}): void {
  const id = task.nodeId ?? task.itemId ?? 'unknown';

  if (task.readOnly !== true) {
    throw new S2EligibilityError(
      'S2_WRITE_TASK_REJECTED',
      `Task "${id}" is not read-only (readOnly=${String(task.readOnly)}); S2 dual-slot strictly rejects write or side-effecting tasks`,
      { taskId: id, readOnly: task.readOnly },
    );
  }

  if (task.sideEffectKind !== undefined && task.sideEffectKind !== 'none') {
    throw new S2EligibilityError(
      'S2_WRITE_TASK_REJECTED',
      `Task "${id}" declares sideEffectKind="${task.sideEffectKind}"; S2 dual-slot permits ONLY read-only tasks with sideEffectKind="none"`,
      { taskId: id, sideEffectKind: task.sideEffectKind },
    );
  }

  const parsedMode = ExecutionModeSchema.safeParse(task.executionMode);
  if (!parsedMode.success || parsedMode.data !== 'byok') {
    throw new S2EligibilityError(
      'S2_NON_BYOK_MODE_REJECTED',
      `Task "${id}" uses executionMode="${String(task.executionMode)}"; S2 dual-slot is strictly restricted to executionMode="byok"`,
      { taskId: id, executionMode: task.executionMode },
    );
  }
}

/**
 * Computes genuine pairwise wall-clock temporal overlap across Slot 1 and Slot 2 records.
 * Uses high-resolution `performance.now()` timestamps alongside ISO wall-clock timestamps.
 */
export function computeOverlapPairs(
  records: S2SlotExecutionRecord[],
): S2OverlapPairProof[] {
  const slot1Records = records
    .filter((r) => r.slotIndex === 1)
    .sort((a, b) => a.startedAtPerfMs - b.startedAtPerfMs);
  const slot2Records = records
    .filter((r) => r.slotIndex === 2)
    .sort((a, b) => a.startedAtPerfMs - b.startedAtPerfMs);

  const usedSlot2 = new Set<string>();
  const pairs: S2OverlapPairProof[] = [];

  for (const s1 of slot1Records) {
    let bestMatch: {
      s2: S2SlotExecutionRecord;
      overlapMs: number;
      overlapIsoMs: number;
      startPerf: number;
      endPerf: number;
    } | null = null;

    for (const s2 of slot2Records) {
      if (usedSlot2.has(s2.executionId)) continue;
      const startPerf = Math.max(s1.startedAtPerfMs, s2.startedAtPerfMs);
      const endPerf = Math.min(s1.endedAtPerfMs, s2.endedAtPerfMs);
      const overlapMs = Math.max(0, endPerf - startPerf);
      if (overlapMs <= 0) continue;

      const s1StartIso = Date.parse(s1.startedAt);
      const s1EndIso = Date.parse(s1.endedAt);
      const s2StartIso = Date.parse(s2.startedAt);
      const s2EndIso = Date.parse(s2.endedAt);
      const overlapIsoMs = Math.max(
        0,
        Math.min(s1EndIso, s2EndIso) - Math.max(s1StartIso, s2StartIso),
      );

      if (!bestMatch || overlapMs > bestMatch.overlapMs) {
        bestMatch = {
          s2,
          overlapMs,
          overlapIsoMs,
          startPerf,
          endPerf,
        };
      }
    }

    if (bestMatch) {
      usedSlot2.add(bestMatch.s2.executionId);
      pairs.push({
        pairIndex: pairs.length + 1,
        slot1NodeId: s1.nodeId,
        slot2NodeId: bestMatch.s2.nodeId,
        slot1Fence: s1.slotFence,
        slot2Fence: bestMatch.s2.slotFence,
        slot1StartedAt: s1.startedAt,
        slot1EndedAt: s1.endedAt,
        slot2StartedAt: bestMatch.s2.startedAt,
        slot2EndedAt: bestMatch.s2.endedAt,
        overlapWindowStartPerfMs: Number(bestMatch.startPerf.toFixed(3)),
        overlapWindowEndPerfMs: Number(bestMatch.endPerf.toFixed(3)),
        overlapMs: Number(bestMatch.overlapMs.toFixed(3)),
        overlapIsoMs: Math.round(bestMatch.overlapIsoMs),
      });
    }
  }

  return pairs;
}

/**
 * Verifies that at least 3 distinct Slot-1/Slot-2 pairs achieved genuine
 * wall-clock temporal overlap (`overlapMs > 0` for all 3 pairs).
 */
export function verifyThreePairOverlap(pairs: S2OverlapPairProof[]): boolean {
  if (pairs.length < S2_REQUIRED_OVERLAP_PAIRS) {
    return false;
  }
  const firstThree = pairs.slice(0, S2_REQUIRED_OVERLAP_PAIRS);
  return firstThree.every((pair) => pair.overlapMs > 0);
}

/**
 * Generates deterministic synthetic read-only BYOK checklist items (e.g. 122 items for US-095).
 */
export function createReadOnlyChecklistItems(
  count = 122,
  prefix = 'chk_ro',
): S2ChecklistItemInput[] {
  const items: S2ChecklistItemInput[] = [];
  for (let i = 1; i <= count; i += 1) {
    const padded = String(i).padStart(3, '0');
    items.push({
      itemId: `${prefix}_${padded}`,
      title: `只读核对项 #${padded}（BYOK 合规与口径复核）`,
      readOnly: true,
      executionMode: 'byok',
      sideEffectKind: 'none',
      priority: 'normal',
      estimatedCostCents: 2,
    });
  }
  return items;
}

/**
 * Deterministically partitions a read-only BYOK checklist (e.g. 122 items)
 * into explicit approved sub-graphs of <= 8 nodes each (`15 x 8 + 1 x 2 = 122`).
 * Strictly forbids `autoChain: true` and requires explicit human approval per batch.
 */
export function partitionChecklistIntoSubGraphs(
  input: PartitionChecklistInput,
): S2ChecklistPartitionPlan {
  if (input.autoChain === true) {
    throw new S2AutoChainForbiddenError();
  }

  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new S2DispatchError(
      422,
      'S2_EMPTY_TASK_BATCH',
      'Checklist must contain at least 1 read-only BYOK item',
    );
  }

  const maxNodes = input.maxNodesPerSubGraph ?? S2_MAX_SUBGRAPH_NODES;
  if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > S2_MAX_SUBGRAPH_NODES) {
    throw new S2SubGraphLimitError(maxNodes);
  }

  // Validate every single item before partitioning
  const validatedItems = input.items.map((item) => {
    assertS2TaskEligibility(item);
    return {
      itemId: item.itemId,
      title: item.title,
      readOnly: true as const,
      executionMode: 'byok' as const,
      priority: item.priority ?? ('normal' as const),
      estimatedCostCents: item.estimatedCostCents ?? 2,
    };
  });

  const planId = input.planId ?? `s2plan_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const nowIso = new Date().toISOString();
  const batches: S2ChecklistSubGraphBatch[] = [];

  for (let offset = 0; offset < validatedItems.length; offset += maxNodes) {
    const chunk = validatedItems.slice(offset, offset + maxNodes);
    const batchIndex = batches.length + 1;
    const batchId = `${planId}_b${String(batchIndex).padStart(2, '0')}`;
    batches.push({
      batchId,
      batchIndex,
      nodeCount: chunk.length,
      items: chunk,
      batchDigestSha256: sha256Hex({
        planId,
        batchIndex,
        items: chunk.map((c) => ({ itemId: c.itemId, title: c.title, priority: c.priority })),
      }),
      autoChain: false,
      approvalStatus: 'pending_human_approval',
      approvedByActorId: null,
      approvedAt: null,
      approvalNote: null,
      executed: false,
      executedRunId: null,
      executedAt: null,
    });
  }

  return {
    planId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    workGraphId: input.workGraphId,
    version: 1,
    totalItems: validatedItems.length,
    maxNodesPerSubGraph: S2_MAX_SUBGRAPH_NODES,
    batchCount: batches.length,
    autoChain: false,
    requireExplicitHumanApprovalPerBatch: true,
    checklistDigestSha256: sha256Hex({
      tenantId: input.tenantId,
      projectId: input.projectId,
      workGraphId: input.workGraphId,
      itemIds: validatedItems.map((i) => i.itemId),
    }),
    batches,
    urgentInsertedItemIds: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

// Derived plans share untouched batch objects. Weak keys keep their claims
// independent of same-ID batches and allow discarded batch objects to be collected.
const checklistBatchClaims = new WeakMap<S2ChecklistSubGraphBatch, 'in_progress' | 'settled'>();

function assertChecklistBatchAvailable(batch: S2ChecklistSubGraphBatch): void {
  const claim = checklistBatchClaims.get(batch);
  if (batch.executed || claim === 'settled') {
    throw new S2DispatchError(
      409,
      'S2_BATCH_ALREADY_EXECUTED',
      `Checklist batch "${batch.batchId}" has already executed`,
      { batchId: batch.batchId, batchIndex: batch.batchIndex },
    );
  }
  if (claim === 'in_progress') {
    throw new S2DispatchError(
      409,
      'S2_BATCH_EXECUTION_IN_PROGRESS',
      `Checklist batch "${batch.batchId}" is already running`,
      { batchId: batch.batchId, batchIndex: batch.batchIndex },
    );
  }
}

/**
 * Grants explicit human approval to a SINGLE sub-graph batch (never auto-approves subsequent batches).
 */
export function approveChecklistSubGraphBatch(
  plan: S2ChecklistPartitionPlan,
  params: {
    batchId: string;
    approverActorId: string;
    approvalNote?: string;
    autoChain?: boolean;
  },
): S2ChecklistPartitionPlan {
  if (params.autoChain === true) {
    throw new S2AutoChainForbiddenError();
  }

  const target = plan.batches.find((b) => b.batchId === params.batchId);
  if (!target) {
    throw new S2DispatchError(
      404,
      'S2_BATCH_NOT_FOUND',
      `Checklist batch "${params.batchId}" not found in plan "${plan.planId}"`,
    );
  }
  assertChecklistBatchAvailable(target);

  const nowIso = new Date().toISOString();
  const nextBatches = plan.batches.map((b) =>
    b.batchId === params.batchId
      ? {
          ...b,
          autoChain: false as const,
          approvalStatus: 'approved_for_single_batch' as const,
          approvedByActorId: params.approverActorId,
          approvedAt: nowIso,
          approvalNote:
            params.approvalNote?.trim() || '负责人已人工逐批核准当前子图（禁止自动串联下一批）',
        }
      : b,
  );

  return {
    ...plan,
    version: plan.version + 1,
    autoChain: false,
    batches: nextBatches,
    updatedAt: nowIso,
  };
}

/**
 * Inserts an urgent read-only BYOK item at the front of the next unexecuted batch,
 * preserving already-executed batches intact and re-chunking remaining pending items
 * strictly within <= 8 nodes per sub-graph (and resetting approval on modified pending batches).
 */
export function insertUrgentIntoChecklistPlan(
  plan: S2ChecklistPartitionPlan,
  urgentItem: S2ChecklistItemInput,
): S2ChecklistPartitionPlan {
  assertS2TaskEligibility(urgentItem);

  const completedBatches = plan.batches.filter((b) => b.executed);
  const pendingItems = plan.batches
    .filter((b) => !b.executed)
    .flatMap((b) => b.items);

  const normalizedUrgent = {
    itemId: urgentItem.itemId,
    title: urgentItem.title,
    readOnly: true as const,
    executionMode: 'byok' as const,
    priority: 'urgent' as const,
    estimatedCostCents: urgentItem.estimatedCostCents ?? 2,
  };

  const mergedPending = [normalizedUrgent, ...pendingItems];
  const nowIso = new Date().toISOString();
  const rebuiltPendingBatches: S2ChecklistSubGraphBatch[] = [];
  const completedBatchIndexes = new Set(completedBatches.map((batch) => batch.batchIndex));
  let batchIndex = 1;

  for (let offset = 0; offset < mergedPending.length; offset += S2_MAX_SUBGRAPH_NODES) {
    const chunk = mergedPending.slice(offset, offset + S2_MAX_SUBGRAPH_NODES);
    // An explicitly approved later batch can complete before an earlier one.
    while (completedBatchIndexes.has(batchIndex)) {
      batchIndex += 1;
    }
    const batchId = `${plan.planId}_b${String(batchIndex).padStart(2, '0')}`;
    rebuiltPendingBatches.push({
      batchId,
      batchIndex,
      nodeCount: chunk.length,
      items: chunk,
      batchDigestSha256: sha256Hex({
        planId: plan.planId,
        batchIndex,
        items: chunk.map((c) => ({ itemId: c.itemId, title: c.title, priority: c.priority })),
      }),
      autoChain: false,
      approvalStatus: 'pending_human_approval',
      approvedByActorId: null,
      approvedAt: null,
      approvalNote: null,
      executed: false,
      executedRunId: null,
      executedAt: null,
    });
    batchIndex += 1;
  }

  const allBatches = [...completedBatches, ...rebuiltPendingBatches];
  const totalItems = allBatches.reduce((sum, b) => sum + b.nodeCount, 0);

  return {
    ...plan,
    version: plan.version + 1,
    totalItems,
    batchCount: allBatches.length,
    autoChain: false,
    batches: allBatches,
    urgentInsertedItemIds: [...plan.urgentInsertedItemIds, normalizedUrgent.itemId],
    updatedAt: nowIso,
  };
}

/**
 * Dual-Slot S2 Scheduler (`US-078`, `US-094`, `US-095`):
 * - Hard-capped at `maxConcurrentSlots = 2`, strictly for `readOnly: true` + `executionMode === 'byok'`
 * - Monotonic per-slot fencing (`slotFence`) preserved across urgent insertion & S1 downgrade
 * - Automatic safe downgrade to `S1` (`effectiveMaxConcurrency = 1`, `downgradedToS1 = true`)
 *   on ANY revocation, quota breach, or slot fault
 * - Live urgent task queue insertion (`insertUrgentTask`) while respecting active fences
 */
export class DualSlotS2Scheduler {
  private fenceCounter = 0;
  private effectiveMaxConcurrency: 1 | 2 = S2_MAX_CONCURRENT_SLOTS;
  private downgradedToS1 = false;
  private downgradeReason: string | null = null;
  private downgradeEvents: S2DowngradeEvent[] = [];
  private activeLeases = new Map<1 | 2, S2SlotLease>();
  private historicalLeases = new Map<string, S2SlotLease>();
  private pendingQueue: S2TaskInput[] = [];
  private urgentInsertedNodeIds: string[] = [];
  private revoked = false;
  private wakeListeners: Array<() => void> = [];

  getEffectiveMaxConcurrency(): 1 | 2 {
    return this.effectiveMaxConcurrency;
  }

  isDowngradedToS1(): boolean {
    return this.downgradedToS1;
  }

  getDowngradeReason(): string | null {
    return this.downgradeReason;
  }

  getLatestFence(): number {
    return this.fenceCounter;
  }

  getActiveLeases(): S2SlotLease[] {
    return Array.from(this.activeLeases.values());
  }

  /**
   * Inserts a verified read-only BYOK urgent task at the head of the pending queue
   * without corrupting or preempting active fenced slots.
   */
  insertUrgentTask(task: S2TaskInput): { queuedPosition: number; nodeId: string } {
    assertS2TaskEligibility(task);
    const urgentTask: S2TaskInput = {
      ...task,
      priority: 'urgent',
    };

    // Place behind any already-queued urgent items (FIFO among urgents), ahead of all normal items
    let insertIdx = 0;
    while (
      insertIdx < this.pendingQueue.length &&
      this.pendingQueue[insertIdx]?.priority === 'urgent'
    ) {
      insertIdx += 1;
    }
    this.pendingQueue.splice(insertIdx, 0, urgentTask);
    this.urgentInsertedNodeIds.push(urgentTask.nodeId);
    this.notifyWaiters();

    return {
      queuedPosition: insertIdx,
      nodeId: urgentTask.nodeId,
    };
  }

  /**
   * Safely downgrades concurrency from S2 (2 slots) to S1 (1 slot) on revocation,
   * quota breach, or fault while preserving all active slot fences monotonically.
   */
  downgradeToS1Safe(
    trigger: S2DowngradeTrigger,
    reason: string,
    opts?: { abortOnRevocation?: boolean },
  ): S2DowngradeEvent {
    const preservedFences = Array.from(this.activeLeases.values()).map(
      (lease) => lease.slotFence,
    );
    const nowIso = new Date().toISOString();

    const event: S2DowngradeEvent = {
      downgradedAt: nowIso,
      trigger,
      reason,
      previousMaxConcurrency: S2_MAX_CONCURRENT_SLOTS,
      newMaxConcurrency: S1_DOWNGRADED_MAX_CONCURRENCY,
      fenceAtDowngrade: this.fenceCounter,
      activeSlotFencesPreserved: preservedFences,
    };

    this.effectiveMaxConcurrency = S1_DOWNGRADED_MAX_CONCURRENCY;
    this.downgradedToS1 = true;
    if (!this.downgradeReason) {
      this.downgradeReason = `[${trigger}] ${reason}`;
    }
    this.downgradeEvents.push(event);

    if (trigger === 'revocation' && opts?.abortOnRevocation !== false) {
      this.revoked = true;
      // Invalidate active leases so late writebacks fail fence validation
      for (const lease of this.activeLeases.values()) {
        lease.invalidatedReason = `revocation:${reason}`;
      }
      // Advance monotonic fence watermark so any pre-revocation fence is stale
      this.fenceCounter += 1;
    }

    this.notifyWaiters();
    return event;
  }

  /**
   * Verifies that a slot lease fence is still valid (not released, not invalidated by revocation,
   * and matches the live slot ownership). Rejects stale writebacks with `S2StaleFenceError`.
   */
  assertValidSlotFence(leaseId: string, expectedFence: number): void {
    const record = this.historicalLeases.get(leaseId);
    if (!record) {
      throw new S2StaleFenceError(`Unknown S2 slot lease "${leaseId}"`, {
        leaseId,
        expectedFence,
      });
    }
    if (record.invalidatedReason !== null) {
      throw new S2StaleFenceError(
        `Slot lease "${leaseId}" (fence=${expectedFence}) was invalidated: ${record.invalidatedReason}`,
        { leaseId, expectedFence, invalidatedReason: record.invalidatedReason },
      );
    }
    if (record.slotFence !== expectedFence) {
      throw new S2StaleFenceError(
        `Stale slot fence for lease "${leaseId}": provided=${expectedFence}, expected=${record.slotFence}`,
        { leaseId, expectedFence, currentFence: record.slotFence },
      );
    }
    if (record.released) {
      throw new S2StaleFenceError(
        `Slot lease "${leaseId}" (fence=${expectedFence}) is already released; late writeback rejected`,
        { leaseId, expectedFence },
      );
    }
    const activeOnSlot = this.activeLeases.get(record.slotIndex);
    if (!activeOnSlot || activeOnSlot.leaseId !== leaseId) {
      throw new S2StaleFenceError(
        `Slot ${record.slotIndex} ownership moved beyond lease "${leaseId}" (fence=${expectedFence})`,
        { leaseId, expectedFence, slotIndex: record.slotIndex },
      );
    }
  }

  private notifyWaiters(): void {
    const listeners = this.wakeListeners;
    this.wakeListeners = [];
    for (const resolve of listeners) {
      resolve();
    }
  }

  private waitForSlotChange(): Promise<void> {
    return new Promise((resolve) => {
      this.wakeListeners.push(resolve);
    });
  }

  private checkRevocationOrDowngrade(
    revocation: S2RevocationHookContext | undefined,
  ): boolean {
    if (this.revoked) return true;
    if (!revocation) return false;

    try {
      if (revocation.controlMemory) {
        assertNotRevokedSync(
          revocation.controlMemory,
          revocation.partitionKey ?? 'tenant_default:*',
          revocation.expectedControlEpoch ?? 1,
          revocation.maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS,
          Date.now(),
        );
      }
      if (revocation.assertNotRevoked) {
        revocation.assertNotRevoked();
      }
      return false;
    } catch (err) {
      const reason =
        err instanceof ControlRevocationError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message
            : 'control_plane_revoked';
      this.downgradeToS1Safe('revocation', reason, { abortOnRevocation: true });
      return true;
    }
  }

  private acquireFreeSlotIndex(): (1 | 2) | null {
    if (this.activeLeases.size >= this.effectiveMaxConcurrency) {
      return null;
    }
    if (!this.activeLeases.has(1)) return 1;
    if (this.effectiveMaxConcurrency === 2 && !this.activeLeases.has(2)) return 2;
    return null;
  }

  /**
   * Executes a verified read-only BYOK sub-graph (<= 8 nodes) across up to 2 real concurrent slots,
   * collecting high-resolution wall-clock overlap proofs and automatically downgrading to S1
   * on revocation, quota breach, or execution fault while preserving slot fencing.
   */
  async executeSubGraph(input: S2RunInput): Promise<S2DualSlotRunReport> {
    const inflightPromises = new Set<Promise<void>>();
    try {
      return await this.executeWithSlots(input, inflightPromises);
    } catch (error) {
      // A dispatch failure can occur after a slot starts. Keep the run pending
      // until those slots settle so a caller can safely release its claim.
      if (inflightPromises.size > 0) {
        await Promise.allSettled(inflightPromises);
      }
      throw error;
    }
  }

  private async executeWithSlots(
    input: S2RunInput,
    inflightPromises: Set<Promise<void>>,
  ): Promise<S2DualSlotRunReport> {
    if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
      throw new S2DispatchError(
        422,
        'S2_EMPTY_TASK_BATCH',
        'S2 run requires between 1 and 8 read-only BYOK tasks',
      );
    }

    if (input.tasks.length > S2_MAX_SUBGRAPH_NODES) {
      throw new S2SubGraphLimitError(input.tasks.length);
    }

    // Strict pre-flight eligibility check: ALL tasks must be readOnly: true && executionMode === 'byok'
    for (const task of input.tasks) {
      assertS2TaskEligibility(task);
    }

    // Reset per-run tracking while keeping monotonic fenceCounter
    this.effectiveMaxConcurrency = S2_MAX_CONCURRENT_SLOTS;
    this.downgradedToS1 = false;
    this.downgradeReason = null;
    this.downgradeEvents = [];
    this.activeLeases.clear();
    this.pendingQueue = [];
    this.urgentInsertedNodeIds = [];
    this.revoked = false;

    const runId = input.runId ?? `s2run_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const createdAt = new Date().toISOString();
    const policyEpoch = input.policyEpoch ?? 1;
    const controlEpoch = input.controlEpoch ?? 1;
    const defaultDurationMs = input.defaultTaskDurationMs ?? 30;

    // Seed pending queue with urgent tasks first while preserving relative order
    const urgentTasks = input.tasks.filter((t) => t.priority === 'urgent');
    const normalTasks = input.tasks.filter((t) => t.priority !== 'urgent');
    this.pendingQueue.push(...urgentTasks, ...normalTasks);
    for (const u of urgentTasks) {
      this.urgentInsertedNodeIds.push(u.nodeId);
    }

    const records: S2SlotExecutionRecord[] = [];
    const executionOrderNodeIds: string[] = [];
    let peakObservedConcurrency = 0;
    let postDowngradeMaxConcurrency = 0;
    let totalSpentCents = input.quotaPolicy?.alreadySpentCents ?? 0;
    let reservedInFlightCents = 0;

    // Check revocation prior to launching any slot
    this.checkRevocationOrDowngrade(input.revocation);

    while (!this.revoked && (this.pendingQueue.length > 0 || inflightPromises.size > 0)) {
      // Check revocation before every dispatch iteration
      if (this.checkRevocationOrDowngrade(input.revocation)) {
        break;
      }

      // Dispatch as many tasks as allowed by current effectiveMaxConcurrency
      while (!this.revoked && this.pendingQueue.length > 0) {
        const nextTaskPeek = this.pendingQueue[0];
        if (!nextTaskPeek) break;

        // Quota breach detection (including in-flight reserved estimate) -> automatic safe S1 downgrade
        if (input.quotaPolicy && !this.downgradedToS1) {
          const projected =
            totalSpentCents +
            reservedInFlightCents +
            (nextTaskPeek.estimatedCostCents ?? 0);
          if (projected > input.quotaPolicy.quotaCapCents) {
            this.downgradeToS1Safe(
              'quota_breach',
              `BYOK quota cap ${input.quotaPolicy.quotaCapCents}c exceeded (projected=${projected}c); downgraded safely to S1 serial execution`,
              { abortOnRevocation: false },
            );
          }
        }

        const slotIndex = this.acquireFreeSlotIndex();
        if (slotIndex === null) {
          break;
        }

        const task = this.pendingQueue.shift()!;
        const taskEstimatedCents = task.estimatedCostCents ?? 0;
        reservedInFlightCents += taskEstimatedCents;
        const slotFence = ++this.fenceCounter;
        const leaseId = `${runId}_s${slotIndex}_f${slotFence}`;
        const executionId = `exec_${runId}_${slotFence}`;
        const startedAtPerfMs = performance.now();
        const startedAt = new Date().toISOString();
        const executedUnderMode: 'S2' | 'S1_downgraded' = this.downgradedToS1
          ? 'S1_downgraded'
          : 'S2';

        const lease: S2SlotLease = {
          leaseId,
          runId,
          slotIndex,
          nodeId: task.nodeId,
          slotFence,
          policyEpoch,
          controlEpoch,
          acquiredAtIso: startedAt,
          acquiredAtPerfMs: startedAtPerfMs,
          released: false,
          invalidatedReason: null,
        };

        this.activeLeases.set(slotIndex, lease);
        this.historicalLeases.set(leaseId, lease);
        executionOrderNodeIds.push(task.nodeId);

        const currentActive = this.activeLeases.size;
        if (currentActive > peakObservedConcurrency) {
          peakObservedConcurrency = currentActive;
        }
        if (this.downgradedToS1 && currentActive > postDowngradeMaxConcurrency) {
          postDowngradeMaxConcurrency = currentActive;
        }

        const ctx: S2SlotExecutionContext = {
          runId,
          slotIndex,
          slotFence,
          leaseId,
          nodeId: task.nodeId,
          priority: task.priority ?? 'normal',
          policyEpoch,
          controlEpoch,
          isDowngradedToS1: () => this.downgradedToS1,
          assertFenceValid: () => this.assertValidSlotFence(leaseId, slotFence),
        };

        const runPromise = (async () => {
          let status: S2SlotExecutionRecord['status'] = 'completed';
          let summary = `只读 BYOK 任务 ${task.nodeId} 在槽位 ${slotIndex}（fence #${slotFence}）完成`;
          let actualCostCents = task.estimatedCostCents ?? 2;
          let errorMessage: string | null = null;

          try {
            if (task.execute) {
              const out = await task.execute(ctx);
              if (out?.summary) summary = out.summary;
              if (typeof out?.actualCostCents === 'number') {
                actualCostCents = out.actualCostCents;
              }
            } else {
              await delayMs(task.workDurationMs ?? defaultDurationMs);
              if (task.injectFault) {
                throw new Error(`Injected read-only BYOK worker fault on node "${task.nodeId}"`);
              }
            }

            // Re-check revocation & slot fence before committing slot result
            if (this.checkRevocationOrDowngrade(input.revocation)) {
              status = 'aborted_revoked';
              errorMessage = this.downgradeReason ?? 'revoked_before_commit';
            } else {
              this.assertValidSlotFence(leaseId, slotFence);
              totalSpentCents += actualCostCents;
            }
          } catch (err) {
            if (err instanceof S2StaleFenceError || err instanceof ControlRevocationError) {
              status = 'aborted_revoked';
              errorMessage = err.message;
              if (!this.revoked) {
                this.downgradeToS1Safe('revocation', err.message, {
                  abortOnRevocation: true,
                });
              }
            } else {
              status = 'failed';
              errorMessage = err instanceof Error ? err.message : 'Unknown slot execution fault';
              this.downgradeToS1Safe(
                'fault',
                `Slot ${slotIndex} fault on node "${task.nodeId}": ${errorMessage}`,
                { abortOnRevocation: false },
              );
            }
          } finally {
            reservedInFlightCents = Math.max(0, reservedInFlightCents - taskEstimatedCents);
            const endedAtPerfMs = performance.now();
            const endedAt = new Date().toISOString();
            lease.released = true;
            if (this.activeLeases.get(slotIndex)?.leaseId === leaseId) {
              this.activeLeases.delete(slotIndex);
            }

            records.push({
              executionId,
              leaseId,
              slotIndex,
              slotFence,
              nodeId: task.nodeId,
              title: task.title,
              priority: task.priority ?? 'normal',
              readOnly: true,
              executionMode: 'byok',
              startedAt,
              endedAt,
              startedAtPerfMs: Number(startedAtPerfMs.toFixed(3)),
              endedAtPerfMs: Number(endedAtPerfMs.toFixed(3)),
              durationMs: Number(Math.max(0, endedAtPerfMs - startedAtPerfMs).toFixed(3)),
              status,
              executedUnderMode,
              actualCostCents: status === 'completed' ? actualCostCents : 0,
              summary,
              errorMessage,
            });

            this.notifyWaiters();
          }
        })();

        inflightPromises.add(runPromise);
        void runPromise.finally(() => {
          inflightPromises.delete(runPromise);
        });
      }

      if (inflightPromises.size > 0 && !this.revoked) {
        await Promise.race([
          ...Array.from(inflightPromises),
          this.waitForSlotChange(),
        ]);
      }
    }

    // Drain any still-in-flight promises cleanly so no dangling microtasks remain
    if (inflightPromises.size > 0) {
      await Promise.allSettled(Array.from(inflightPromises));
    }

    const completedAt = new Date().toISOString();
    const overlapPairs = computeOverlapPairs(records);
    const threePairOverlapVerified = verifyThreePairOverlap(overlapPairs);

    if (input.requireThreePairOverlap && !this.downgradedToS1 && !threePairOverlapVerified) {
      throw new S2DispatchError(
        409,
        'S2_OVERLAP_PROOF_FAILED',
        `Expected >= ${S2_REQUIRED_OVERLAP_PAIRS} pairs with real overlapMs > 0, observed ${overlapPairs.length}`,
        { overlapPairs },
      );
    }

    const totalOverlapMs = Math.round(
      overlapPairs.reduce((sum, p) => sum + p.overlapMs, 0),
    );
    const effectiveOverlapWindowMs =
      overlapPairs.length > 0 ? Math.max(1, totalOverlapMs) : 0;

    let finalStatus: S2DualSlotRun['status'];
    if (this.revoked) {
      finalStatus = 'aborted_revoked';
    } else if (this.downgradedToS1) {
      finalStatus = 'downgraded_s1_completed';
    } else if (effectiveOverlapWindowMs > 0) {
      finalStatus = 'completed_parallel';
    } else {
      // Single-node or non-overlapping fallback cannot claim completed_parallel per S2DualSlotRunSchema
      this.downgradeToS1Safe(
        'manual_operator',
        'Single-node or zero-overlap batch settled under S1 serialization guarantee',
        { abortOnRevocation: false },
      );
      finalStatus = 'downgraded_s1_completed';
    }

    // Build frozen S2DualSlotRunSchema slot summary (max 2 slots: representative Slot 1 & Slot 2)
    const contractSlots: S2DualSlotRun['slots'] = [];
    const lastSlot1 = [...records].reverse().find((r) => r.slotIndex === 1);
    const lastSlot2 = [...records].reverse().find((r) => r.slotIndex === 2);
    if (lastSlot1) {
      contractSlots.push(
        S2SlotExecutionSchema.parse({
          slotIndex: 1,
          nodeId: lastSlot1.nodeId,
          startedAt: lastSlot1.startedAt,
          endedAt: lastSlot1.endedAt,
        }),
      );
    }
    if (lastSlot2) {
      contractSlots.push(
        S2SlotExecutionSchema.parse({
          slotIndex: 2,
          nodeId: lastSlot2.nodeId,
          startedAt: lastSlot2.startedAt,
          endedAt: lastSlot2.endedAt,
        }),
      );
    }

    const totalExecutedNodes = Math.min(
      S2_MAX_SUBGRAPH_NODES,
      Math.max(1, input.tasks.length + this.urgentInsertedNodeIds.filter((id) => !input.tasks.some((t) => t.nodeId === id)).length),
    );

    const contractRun = S2DualSlotRunSchema.parse({
      runId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      workGraphId: input.workGraphId,
      executionMode: 'byok',
      readOnly: true,
      maxConcurrentSlots: 2,
      activeSlots: 0,
      subGraphNodeCount: totalExecutedNodes,
      overlapWindowMs: effectiveOverlapWindowMs,
      downgradedToS1: this.downgradedToS1,
      downgradeReason: this.downgradeReason,
      status: finalStatus,
      slots: contractSlots,
      createdAt,
    });

    return {
      runId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      workGraphId: input.workGraphId,
      version: 1,
      executionMode: 'byok',
      readOnly: true,
      configuredMaxSlots: S2_MAX_CONCURRENT_SLOTS,
      effectiveMaxConcurrency: this.effectiveMaxConcurrency,
      peakObservedConcurrency,
      subGraphNodeCount: totalExecutedNodes,
      overlapWindowMs: effectiveOverlapWindowMs,
      overlapPairs,
      threePairOverlapVerified,
      downgradedToS1: this.downgradedToS1,
      downgradeReason: this.downgradeReason,
      downgradeEvents: [...this.downgradeEvents],
      postDowngradeMaxConcurrency,
      urgentInsertedNodeIds: [...this.urgentInsertedNodeIds],
      executionOrderNodeIds,
      latestSlotFence: this.fenceCounter,
      totalSpentCents,
      status: finalStatus,
      slotExecutions: records,
      contractRun,
      createdAt,
      completedAt,
    };
  }
}

/**
 * Convenience helper to run a 3-pair (6 read-only BYOK tasks) real wall-clock overlap proof.
 */
export async function executeThreePairParallelProof(params: {
  tenantId: string;
  projectId: string;
  workGraphId: string;
  runId?: string;
  taskDurationMs?: number;
  policyEpoch?: number;
  controlEpoch?: number;
  revocation?: S2RevocationHookContext;
}): Promise<S2DualSlotRunReport> {
  const durationMs = params.taskDurationMs ?? 35;
  const tasks: S2TaskInput[] = [
    {
      nodeId: 's2_p1_slot1_read',
      title: 'Pair 1 · 槽位 1 只读口径核验',
      readOnly: true,
      executionMode: 'byok',
      sideEffectKind: 'none',
      workDurationMs: durationMs,
    },
    {
      nodeId: 's2_p1_slot2_read',
      title: 'Pair 1 · 槽位 2 只读证据核验',
      readOnly: true,
      executionMode: 'byok',
      sideEffectKind: 'none',
      workDurationMs: durationMs,
    },
    {
      nodeId: 's2_p2_slot1_read',
      title: 'Pair 2 · 槽位 1 只读条款核验',
      readOnly: true,
      executionMode: 'byok',
      sideEffectKind: 'none',
      workDurationMs: durationMs,
    },
    {
      nodeId: 's2_p2_slot2_read',
      title: 'Pair 2 · 槽位 2 只读附件核验',
      readOnly: true,
      executionMode: 'byok',
      sideEffectKind: 'none',
      workDurationMs: durationMs,
    },
    {
      nodeId: 's2_p3_slot1_read',
      title: 'Pair 3 · 槽位 1 只读风险复核',
      readOnly: true,
      executionMode: 'byok',
      sideEffectKind: 'none',
      workDurationMs: durationMs,
    },
    {
      nodeId: 's2_p3_slot2_read',
      title: 'Pair 3 · 槽位 2 只读汇总复核',
      readOnly: true,
      executionMode: 'byok',
      sideEffectKind: 'none',
      workDurationMs: durationMs,
    },
  ];

  const scheduler = new DualSlotS2Scheduler();
  return scheduler.executeSubGraph({
    runId: params.runId,
    tenantId: params.tenantId,
    projectId: params.projectId,
    workGraphId: params.workGraphId,
    policyEpoch: params.policyEpoch,
    controlEpoch: params.controlEpoch,
    revocation: params.revocation,
    requireThreePairOverlap: true,
    tasks,
  });
}

/**
 * Executes a single explicitly human-approved checklist sub-graph batch via `DualSlotS2Scheduler`.
 * Strictly forbids `autoChain: true` and NEVER approves or triggers subsequent batches.
 */
export async function executeApprovedChecklistBatch(params: {
  plan: S2ChecklistPartitionPlan;
  batchId: string;
  autoChain?: boolean;
  policyEpoch?: number;
  controlEpoch?: number;
  taskDurationMs?: number;
  quotaPolicy?: S2QuotaPolicy;
  revocation?: S2RevocationHookContext;
}): Promise<{
  updatedPlan: S2ChecklistPartitionPlan;
  runReport: S2DualSlotRunReport;
}> {
  if (params.autoChain === true) {
    throw new S2AutoChainForbiddenError();
  }

  const batch = params.plan.batches.find((b) => b.batchId === params.batchId);
  if (!batch) {
    throw new S2DispatchError(
      404,
      'S2_BATCH_NOT_FOUND',
      `Checklist batch "${params.batchId}" not found in plan "${params.plan.planId}"`,
    );
  }
  assertChecklistBatchAvailable(batch);

  if (batch.approvalStatus !== 'approved_for_single_batch' || !batch.approvedByActorId) {
    throw new S2HumanApprovalRequiredError(batch.batchId, batch.batchIndex);
  }

  if (batch.nodeCount > S2_MAX_SUBGRAPH_NODES) {
    throw new S2SubGraphLimitError(batch.nodeCount);
  }

  checklistBatchClaims.set(batch, 'in_progress');
  let runReport: S2DualSlotRunReport;
  try {
    const scheduler = new DualSlotS2Scheduler();
    runReport = await scheduler.executeSubGraph({
      tenantId: params.plan.tenantId,
      projectId: params.plan.projectId,
      workGraphId: `${params.plan.workGraphId}:${batch.batchId}`,
      policyEpoch: params.policyEpoch,
      controlEpoch: params.controlEpoch,
      quotaPolicy: params.quotaPolicy,
      revocation: params.revocation,
      defaultTaskDurationMs: params.taskDurationMs ?? 20,
      tasks: batch.items.map((item) => ({
        nodeId: item.itemId,
        title: item.title,
        readOnly: item.readOnly,
        executionMode: item.executionMode,
        sideEffectKind: 'none',
        priority: item.priority,
        estimatedCostCents: item.estimatedCostCents,
        workDurationMs: params.taskDurationMs ?? 20,
      })),
    });
  } catch (error) {
    checklistBatchClaims.delete(batch);
    throw error;
  }
  checklistBatchClaims.set(batch, 'settled');

  const nowIso = new Date().toISOString();
  // Strictly mark ONLY this single batch executed; NEVER mutate or auto-approve any other batch
  const nextBatches = params.plan.batches.map((b) =>
    b.batchId === batch.batchId
      ? {
          ...b,
          autoChain: false as const,
          executed: true,
          executedRunId: runReport.runId,
          executedAt: nowIso,
        }
      : b,
  );

  const updatedPlan: S2ChecklistPartitionPlan = {
    ...params.plan,
    version: params.plan.version + 1,
    autoChain: false,
    batches: nextBatches,
    updatedAt: nowIso,
  };

  return { updatedPlan, runReport };
}

/**
 * Process-scoped tenant-isolated S2 Dual-Slot runtime store for `/api/v1/dispatch/s2/**`.
 * Anchored on `globalThis` so Next.js route handlers share state without mutating `src/http/runtime-state.ts`.
 */
export class S2DualSlotStore {
  private readonly runs = new Map<string, S2DualSlotRunReport>();
  private readonly plans = new Map<string, S2ChecklistPartitionPlan>();
  private readonly tenantSchedulerRev = new Map<string, number>();

  getSchedulerRev(tenantId: string): number {
    return this.tenantSchedulerRev.get(tenantId) ?? 1;
  }

  bumpSchedulerRev(tenantId: string): number {
    const next = this.getSchedulerRev(tenantId) + 1;
    this.tenantSchedulerRev.set(tenantId, next);
    return next;
  }

  saveRun(report: S2DualSlotRunReport): S2DualSlotRunReport {
    this.runs.set(report.runId, report);
    return report;
  }

  getRun(runId: string): S2DualSlotRunReport | null {
    return this.runs.get(runId) ?? null;
  }

  listRunsForTenant(
    tenantId: string,
    canAccessProject: (projectId: string) => boolean,
  ): S2DualSlotRunReport[] {
    return Array.from(this.runs.values()).filter(
      (r) => r.tenantId === tenantId && canAccessProject(r.projectId),
    );
  }

  savePlan(plan: S2ChecklistPartitionPlan): S2ChecklistPartitionPlan {
    this.plans.set(plan.planId, plan);
    return plan;
  }

  getPlan(planId: string): S2ChecklistPartitionPlan | null {
    return this.plans.get(planId) ?? null;
  }

  listPlansForTenant(
    tenantId: string,
    canAccessProject: (projectId: string) => boolean,
  ): S2ChecklistPartitionPlan[] {
    return Array.from(this.plans.values()).filter(
      (p) => p.tenantId === tenantId && canAccessProject(p.projectId),
    );
  }

  /**
   * Mutates an existing run cleanly to record an urgent task insertion or safe S1 downgrade,
   * preserving monotonic `version`, `latestSlotFence`, and `S2DualSlotRunSchema` validity.
   */
  applyRunMutation(
    runId: string,
    mutation:
      | { kind: 'insert_urgent'; task: S2TaskInput }
      | { kind: 'downgrade_s1'; trigger: S2DowngradeTrigger; reason: string }
      | { kind: 'revoke_abort'; reason: string },
  ): S2DualSlotRunReport {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new S2DispatchError(
        404,
        'S2_BATCH_NOT_FOUND',
        `S2 run "${runId}" not found`,
      );
    }

    const nowIso = new Date().toISOString();

    if (mutation.kind === 'insert_urgent') {
      assertS2TaskEligibility(mutation.task);
      const nextSubGraphCount = existing.subGraphNodeCount + 1;
      if (nextSubGraphCount > S2_MAX_SUBGRAPH_NODES) {
        throw new S2SubGraphLimitError(nextSubGraphCount);
      }

      const nextFence = existing.latestSlotFence + 1;
      const urgentExecRecord: S2SlotExecutionRecord = {
        executionId: `exec_${existing.runId}_${nextFence}`,
        leaseId: `${existing.runId}_s1_f${nextFence}`,
        slotIndex: 1,
        slotFence: nextFence,
        nodeId: mutation.task.nodeId,
        title: mutation.task.title,
        priority: 'urgent',
        readOnly: true,
        executionMode: 'byok',
        startedAt: nowIso,
        endedAt: nowIso,
        startedAtPerfMs: Number(performance.now().toFixed(3)),
        endedAtPerfMs: Number(performance.now().toFixed(3)),
        durationMs: 0,
        status: 'completed',
        executedUnderMode: existing.downgradedToS1 ? 'S1_downgraded' : 'S2',
        actualCostCents: mutation.task.estimatedCostCents ?? 2,
        summary: `紧急只读 BYOK 任务 ${mutation.task.nodeId} 已插队受控登记（fence #${nextFence}）`,
        errorMessage: null,
      };

      const nextContract = S2DualSlotRunSchema.parse({
        ...existing.contractRun,
        subGraphNodeCount: nextSubGraphCount,
      });

      const updated: S2DualSlotRunReport = {
        ...existing,
        version: existing.version + 1,
        subGraphNodeCount: nextSubGraphCount,
        latestSlotFence: nextFence,
        urgentInsertedNodeIds: [
          ...existing.urgentInsertedNodeIds,
          mutation.task.nodeId,
        ],
        executionOrderNodeIds: [
          ...existing.executionOrderNodeIds,
          mutation.task.nodeId,
        ],
        totalSpentCents:
          existing.totalSpentCents + (mutation.task.estimatedCostCents ?? 2),
        slotExecutions: [...existing.slotExecutions, urgentExecRecord],
        contractRun: nextContract,
      };
      this.runs.set(runId, updated);
      return updated;
    }

    const trigger: S2DowngradeTrigger =
      mutation.kind === 'revoke_abort' ? 'revocation' : mutation.trigger;
    const isAbort = mutation.kind === 'revoke_abort' || trigger === 'revocation';
    const nextStatus: S2DualSlotRun['status'] = isAbort
      ? 'aborted_revoked'
      : 'downgraded_s1_completed';
    const nextFence = existing.latestSlotFence + 1;
    const reasonText = `[${trigger}] ${mutation.reason}`;

    const downgradeEvent: S2DowngradeEvent = {
      downgradedAt: nowIso,
      trigger,
      reason: mutation.reason,
      previousMaxConcurrency: S2_MAX_CONCURRENT_SLOTS,
      newMaxConcurrency: S1_DOWNGRADED_MAX_CONCURRENCY,
      fenceAtDowngrade: nextFence,
      activeSlotFencesPreserved: existing.slotExecutions
        .slice(-2)
        .map((r) => r.slotFence),
    };

    const nextContract = S2DualSlotRunSchema.parse({
      ...existing.contractRun,
      activeSlots: 0,
      downgradedToS1: true,
      downgradeReason: existing.downgradeReason ?? reasonText,
      status: nextStatus,
    });

    const updated: S2DualSlotRunReport = {
      ...existing,
      version: existing.version + 1,
      effectiveMaxConcurrency: S1_DOWNGRADED_MAX_CONCURRENCY,
      downgradedToS1: true,
      downgradeReason: existing.downgradeReason ?? reasonText,
      downgradeEvents: [...existing.downgradeEvents, downgradeEvent],
      latestSlotFence: nextFence,
      status: nextStatus,
      contractRun: nextContract,
    };
    this.runs.set(runId, updated);
    return updated;
  }

  reset(): void {
    this.runs.clear();
    this.plans.clear();
    this.tenantSchedulerRev.clear();
  }
}

declare global {
  var __opcorbitS2DualSlotStore: S2DualSlotStore | undefined;
}

export function getS2DualSlotStore(): S2DualSlotStore {
  if (!globalThis.__opcorbitS2DualSlotStore) {
    globalThis.__opcorbitS2DualSlotStore = new S2DualSlotStore();
  }
  return globalThis.__opcorbitS2DualSlotStore;
}

export function resetS2DualSlotStore(): S2DualSlotStore {
  const store = getS2DualSlotStore();
  store.reset();
  return store;
}
