import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  BotMailboxMessage,
  BotWakeEvent,
  OrchestrationDispatch,
  OrchestrationRun,
  OrchestrationTask,
  OrchestrationTaskKind,
  SendMailboxInput,
  SendMailboxResult,
  WorkerDoneEvent,
} from './types.js';

export class OrchestrationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OrchestrationError';
    this.code = code;
  }
}

export interface CreateRunInput {
  id?: string;
  rootBotId: string;
  repoSlug: string;
  title: string;
  policyEpoch?: number;
  blindReviewRequired?: boolean;
  dossierSha8?: string | null;
}

export interface CreateTaskInput {
  id?: string;
  runId: string;
  parentTaskId?: string | null;
  assignedBotId?: string | null;
  title: string;
  taskKind?: OrchestrationTaskKind;
  dependsOnTaskIds?: string[];
  expectedDossierSha8?: string | null;
}

export interface DispatchAssignment {
  taskId: string;
  workerBotId: string;
  expectedDossierSha8?: string | null;
}

export interface CompleteDispatchInput {
  dispatchId: string;
  outcome: 'succeeded' | 'failed';
  summary: string;
  receiptDossierSha8?: string | null;
}

const SHA8_REGEX = /^[0-9a-f]{8}$/i;

const TERMINAL_TASK_STATUSES = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'blind_review_rejected',
]);

const TERMINAL_DISPATCH_STATUSES = new Set([
  'worker_done_succeeded',
  'worker_done_failed',
  'blind_review_mismatch',
  'timed_out',
  'cancelled',
]);

const BLOCKING_DEPENDENCY_STATUSES = new Set(['failed', 'cancelled', 'blind_review_rejected']);

function normalizeSha8(value: string | null | undefined, fieldName: string): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim().toLowerCase();
  if (!SHA8_REGEX.test(trimmed)) {
    throw new OrchestrationError(
      'INVALID_DOSSIER_SHA8',
      `${fieldName} must be an 8-character lowercase hex digest, got: ${value}`,
    );
  }
  return trimmed;
}

function assertBlindReviewDossierMatch(
  runId: string,
  lockedSha8: string | null,
  expectedSha8: string | null,
): void {
  if (lockedSha8 !== null && expectedSha8 !== lockedSha8) {
    throw new OrchestrationError(
      'BLIND_REVIEW_DOSSIER_MISMATCH',
      `Blind review in run ${runId} requires dossier SHA8 "${lockedSha8}", got "${expectedSha8}".`,
    );
  }
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function assertRunMutable(run: OrchestrationRun, allowFailedRetry = false): void {
  if (run.status === 'cancelled') throw new OrchestrationError('RUN_CANCELLED', `Run ${run.id} is cancelled.`);
  if (run.status === 'completed' || (run.status === 'failed' && !allowFailedRetry)) {
    throw new OrchestrationError('RUN_ALREADY_SETTLED', `Run ${run.id} is already ${run.status}.`);
  }
}

export class OrchestrationEngine {
  private readonly runs = new Map<string, OrchestrationRun>();
  private readonly tasks = new Map<string, OrchestrationTask>();
  private readonly dispatches = new Map<string, OrchestrationDispatch>();
  // Runs without an explicit lock are pinned by their first committed blind dispatch.
  private readonly blindReviewDossierByRun = new Map<string, string>();
  private readonly mailboxById = new Map<string, BotMailboxMessage>();
  private readonly mailboxByRequestId = new Map<string, BotMailboxMessage>();

  private readonly workerDoneListeners: Array<(event: WorkerDoneEvent) => void> = [];
  private readonly botWakeListeners: Array<(event: BotWakeEvent) => void> = [];
  private readonly wakeLog: BotWakeEvent[] = [];

  onWorkerDone(listener: (event: WorkerDoneEvent) => void): () => void {
    this.workerDoneListeners.push(listener);
    return () => {
      const idx = this.workerDoneListeners.indexOf(listener);
      if (idx >= 0) this.workerDoneListeners.splice(idx, 1);
    };
  }

  onBotWake(listener: (event: BotWakeEvent) => void): () => void {
    this.botWakeListeners.push(listener);
    return () => {
      const idx = this.botWakeListeners.indexOf(listener);
      if (idx >= 0) this.botWakeListeners.splice(idx, 1);
    };
  }

  getWakeLog(): readonly BotWakeEvent[] {
    return [...this.wakeLog];
  }

  createRun(input: CreateRunInput): OrchestrationRun {
    const id = input.id ?? makeId('run');
    if (this.runs.has(id)) {
      throw new OrchestrationError('DUPLICATE_RUN', `Run already exists: ${id}`);
    }
    const policyEpoch = input.policyEpoch ?? 1;
    if (!Number.isInteger(policyEpoch) || policyEpoch < 1) {
      throw new OrchestrationError('INVALID_POLICY_EPOCH', 'policyEpoch must be an integer >= 1');
    }
    const dossierSha8 = normalizeSha8(input.dossierSha8, 'dossierSha8');
    const now = new Date().toISOString();

    const run: OrchestrationRun = {
      id,
      rootBotId: input.rootBotId,
      repoSlug: input.repoSlug,
      title: input.title,
      status: 'queued',
      policyEpoch,
      blindReviewRequired: input.blindReviewRequired ?? false,
      dossierSha8,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.runs.set(id, run);
    return { ...run };
  }

  getRun(runId: string): OrchestrationRun {
    const run = this.runs.get(runId);
    if (!run) {
      throw new OrchestrationError('RUN_NOT_FOUND', `Run not found: ${runId}`);
    }
    return { ...run };
  }

  private getLockedBlindReviewDossier(run: OrchestrationRun): string | null {
    return run.dossierSha8 ?? this.blindReviewDossierByRun.get(run.id) ?? null;
  }

  private getPrerequisiteStatus(dependsOnTaskIds: readonly string[]): 'ready' | 'blocked' | 'pending' {
    const dependencies = dependsOnTaskIds.map((id) => this.tasks.get(id)!);
    if (dependencies.some(({ status }) => BLOCKING_DEPENDENCY_STATUSES.has(status))) return 'blocked';
    return dependencies.every(({ status }) => status === 'succeeded') ? 'ready' : 'pending';
  }

  cancelRun(runId: string): OrchestrationRun {
    const run = this.runs.get(runId);
    if (!run) throw new OrchestrationError('RUN_NOT_FOUND', `Run not found: ${runId}`);
    if (run.status === 'cancelled') return { ...run };
    if (run.status === 'completed' || run.status === 'failed') {
      throw new OrchestrationError('RUN_ALREADY_SETTLED', `Run ${runId} is already ${run.status}.`);
    }

    const now = new Date().toISOString();
    for (const dispatch of this.dispatches.values()) {
      if (dispatch.runId !== runId || TERMINAL_DISPATCH_STATUSES.has(dispatch.status)) continue;
      dispatch.status = 'cancelled';
      dispatch.settledAt = now;
    }
    for (const task of this.tasks.values()) {
      if (task.runId !== runId || TERMINAL_TASK_STATUSES.has(task.status)) continue;
      task.status = 'cancelled';
      task.mergeAllowed = false;
      task.terminalAt = now;
      task.updatedAt = now;
    }
    run.status = 'cancelled';
    run.completedAt = now;
    run.updatedAt = now;
    return { ...run };
  }

  createTask(input: CreateTaskInput): OrchestrationTask {
    const run = this.runs.get(input.runId);
    if (!run) {
      throw new OrchestrationError('RUN_NOT_FOUND', `Run not found: ${input.runId}`);
    }
    assertRunMutable(run);
    const id = input.id ?? makeId('task');
    if (this.tasks.has(id)) {
      throw new OrchestrationError('DUPLICATE_TASK', `Task already exists: ${id}`);
    }

    if (input.parentTaskId) {
      const parent = this.tasks.get(input.parentTaskId);
      if (!parent || parent.runId !== input.runId) {
        throw new OrchestrationError(
          'INVALID_PARENT_TASK',
          `Parent task ${input.parentTaskId} does not exist in run ${input.runId}`,
        );
      }
    }

    const dependsOnTaskIds = [...new Set(input.dependsOnTaskIds ?? [])];
    for (const depId of dependsOnTaskIds) {
      if (depId === id) {
        throw new OrchestrationError('DAG_CYCLE', `Task ${id} cannot depend on itself`);
      }
      const depTask = this.tasks.get(depId);
      if (!depTask || depTask.runId !== input.runId) {
        throw new OrchestrationError(
          'INVALID_DEPENDENCY',
          `Dependency task ${depId} does not exist in run ${input.runId}`,
        );
      }
    }

    const taskKind = input.taskKind ?? 'execution';
    const expectedDossierSha8 =
      normalizeSha8(input.expectedDossierSha8, 'expectedDossierSha8') ??
      (taskKind === 'blind_review' ? run.dossierSha8 : null);

    if (taskKind === 'blind_review') {
      if (expectedDossierSha8 === null) {
        throw new OrchestrationError(
          'BLIND_REVIEW_SHA8_REQUIRED',
          'Blind review tasks require an expectedDossierSha8 lock on the task or parent run.',
        );
      }
      assertBlindReviewDossierMatch(run.id, this.getLockedBlindReviewDossier(run), expectedDossierSha8);
    }

    const now = new Date().toISOString();

    const task: OrchestrationTask = {
      id,
      runId: input.runId,
      parentTaskId: input.parentTaskId ?? null,
      assignedBotId: input.assignedBotId ?? null,
      title: input.title,
      taskKind,
      dependsOnTaskIds,
      status: this.getPrerequisiteStatus(dependsOnTaskIds),
      expectedDossierSha8,
      receivedDossierSha8: null,
      dossierMatchStatus: expectedDossierSha8 ? 'pending' : 'not_applicable',
      mergeAllowed: !expectedDossierSha8,
      resultSummary: null,
      redFlagReason: null,
      createdAt: now,
      updatedAt: now,
      terminalAt: null,
    };

    this.tasks.set(id, task);
    return { ...task, dependsOnTaskIds: [...task.dependsOnTaskIds] };
  }

  getTask(taskId: string): OrchestrationTask {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new OrchestrationError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
    }
    return { ...task, dependsOnTaskIds: [...task.dependsOnTaskIds] };
  }

  listTasksForRun(runId: string): OrchestrationTask[] {
    return [...this.tasks.values()]
      .filter((t) => t.runId === runId)
      .map((t) => ({ ...t, dependsOnTaskIds: [...t.dependsOnTaskIds] }));
  }

  listReadyTasks(runId: string): OrchestrationTask[] {
    return this.listTasksForRun(runId).filter((t) => t.status === 'ready');
  }

  /**
   * Dispatches multiple ready tasks in parallel across worker bots within a run.
   */
  dispatchParallel(runId: string, assignments: readonly DispatchAssignment[]): OrchestrationDispatch[] {
    const run = this.runs.get(runId);
    if (!run) {
      throw new OrchestrationError('RUN_NOT_FOUND', `Run not found: ${runId}`);
    }
    assertRunMutable(run);
    if (assignments.length === 0) {
      throw new OrchestrationError('EMPTY_DISPATCH_BATCH', 'At least one assignment is required.');
    }

    // Validate task eligibility for the whole batch before resolving dossier locks.
    const seenTaskIds = new Set<string>();
    const readyAssignments = Array.from(assignments, (assignment) => {
      if (seenTaskIds.has(assignment.taskId)) {
        throw new OrchestrationError(
          'DUPLICATE_TASK_IN_BATCH',
          `Task ${assignment.taskId} appears twice in the same parallel dispatch batch.`,
        );
      }
      seenTaskIds.add(assignment.taskId);

      const task = this.tasks.get(assignment.taskId);
      if (!task || task.runId !== runId) {
        throw new OrchestrationError(
          'TASK_NOT_FOUND',
          `Task ${assignment.taskId} not found in run ${runId}.`,
        );
      }
      if (task.status !== 'ready') {
        throw new OrchestrationError(
          'TASK_NOT_READY',
          `Task ${task.id} is in status "${task.status}" and cannot be dispatched (must be "ready").`,
        );
      }
      return { assignment, task };
    });

    let blindReviewSha8 = this.getLockedBlindReviewDossier(run);
    const checkedAssignments = readyAssignments.map(({ assignment, task }) => {
      const expectedSha8 =
        normalizeSha8(assignment.expectedDossierSha8, 'expectedDossierSha8') ??
        task.expectedDossierSha8;
      if (task.taskKind === 'blind_review') {
        assertBlindReviewDossierMatch(runId, blindReviewSha8, task.expectedDossierSha8);
        assertBlindReviewDossierMatch(runId, task.expectedDossierSha8, expectedSha8);
        blindReviewSha8 ??= task.expectedDossierSha8;
      }
      return { task, workerBotId: assignment.workerBotId, expectedSha8 };
    });

    const now = new Date().toISOString();
    const prepared = checkedAssignments.map(({ task, workerBotId, expectedSha8 }) => {
      const priorAttempts = [...this.dispatches.values()].filter(
        (d) => d.taskId === task.id,
      ).length;

      const dispatch: OrchestrationDispatch = {
        id: makeId('disp'),
        runId,
        taskId: task.id,
        workerBotId,
        attemptNo: priorAttempts + 1,
        status: 'running',
        expectedDossierSha8: expectedSha8,
        receiptDossierSha8: null,
        summary: null,
        dispatchedAt: now,
        settledAt: null,
      };
      return { task, dispatch };
    });

    if (run.status === 'queued') {
      run.status = 'running';
      run.updatedAt = now;
    }
    if (run.dossierSha8 === null && blindReviewSha8 !== null) {
      this.blindReviewDossierByRun.set(runId, blindReviewSha8);
    }

    const created: OrchestrationDispatch[] = [];
    for (const { task, dispatch } of prepared) {
      this.dispatches.set(dispatch.id, dispatch);
      task.assignedBotId = dispatch.workerBotId;
      task.status = 'running';
      task.expectedDossierSha8 = dispatch.expectedDossierSha8;
      task.dossierMatchStatus = dispatch.expectedDossierSha8 ? 'pending' : 'not_applicable';
      task.updatedAt = now;

      created.push({ ...dispatch });
    }

    return created;
  }

  /**
   * Starts a new attempt for the latest failed execution dispatch in the run.
   */
  retryFailedTask(
    runId: string,
    assignment: DispatchAssignment,
    failedDispatchId: string,
  ): OrchestrationDispatch {
    const run = this.runs.get(runId);
    if (!run) {
      throw new OrchestrationError('RUN_NOT_FOUND', `Run not found: ${runId}`);
    }
    assertRunMutable(run, true);

    const task = this.tasks.get(assignment.taskId);
    if (!task || task.runId !== runId) {
      throw new OrchestrationError('TASK_NOT_FOUND', `Task ${assignment.taskId} not found in run ${runId}.`);
    }

    const failedDispatch = this.dispatches.get(failedDispatchId);
    if (!failedDispatch || failedDispatch.runId !== runId || failedDispatch.taskId !== task.id) {
      throw new OrchestrationError('DISPATCH_NOT_FOUND', `Dispatch ${failedDispatchId} not found for task ${task.id}.`);
    }

    if (task.taskKind !== 'execution' || task.status !== 'failed') {
      throw new OrchestrationError('TASK_NOT_RETRYABLE', `Task ${task.id} must be a failed execution task.`);
    }

    const hasNewerAttempt = [...this.dispatches.values()].some(
      (dispatch) => dispatch.taskId === task.id && dispatch.attemptNo > failedDispatch.attemptNo,
    );
    if (failedDispatch.status !== 'worker_done_failed' || hasNewerAttempt) {
      throw new OrchestrationError(
        'DISPATCH_NOT_RETRYABLE',
        `Dispatch ${failedDispatchId} must be the latest failed attempt for task ${task.id}.`,
      );
    }

    const expectedSha8 =
      normalizeSha8(assignment.expectedDossierSha8, 'expectedDossierSha8') ??
      task.expectedDossierSha8;
    const now = new Date().toISOString();
    const dispatch: OrchestrationDispatch = {
      id: makeId('disp'),
      runId,
      taskId: task.id,
      workerBotId: assignment.workerBotId,
      attemptNo: failedDispatch.attemptNo + 1,
      status: 'running',
      expectedDossierSha8: expectedSha8,
      receiptDossierSha8: null,
      summary: null,
      dispatchedAt: now,
      settledAt: null,
    };

    this.dispatches.set(dispatch.id, dispatch);
    task.assignedBotId = dispatch.workerBotId;
    task.status = 'running';
    task.expectedDossierSha8 = expectedSha8;
    task.receivedDossierSha8 = null;
    task.dossierMatchStatus = expectedSha8 ? 'pending' : 'not_applicable';
    task.mergeAllowed = false;
    task.resultSummary = null;
    task.redFlagReason = null;
    task.terminalAt = null;
    task.updatedAt = now;

    run.status = 'running';
    run.completedAt = null;
    run.updatedAt = now;

    return { ...dispatch };
  }

  /**
   * Settles a worker dispatch on `worker_done`, enforces blind-review dossierSha8 consistency,
   * updates downstream DAG tasks, and notifies registered wakeup listeners.
   */
  completeDispatch(input: CompleteDispatchInput): WorkerDoneEvent {
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch) {
      throw new OrchestrationError('DISPATCH_NOT_FOUND', `Dispatch not found: ${input.dispatchId}`);
    }
    if (TERMINAL_DISPATCH_STATUSES.has(dispatch.status)) {
      throw new OrchestrationError(
        'DISPATCH_ALREADY_SETTLED',
        `Dispatch ${dispatch.id} is already settled with status "${dispatch.status}".`,
      );
    }

    const task = this.tasks.get(dispatch.taskId)!;
    const run = this.runs.get(dispatch.runId)!;
    const now = new Date().toISOString();

    const normalizedReceiptSha8 =
      input.receiptDossierSha8 !== undefined && input.receiptDossierSha8 !== null
        ? input.receiptDossierSha8.trim().toLowerCase()
        : null;

    dispatch.receiptDossierSha8 = normalizedReceiptSha8;
    dispatch.summary = input.summary;
    dispatch.settledAt = now;

    let mergeAllowed = true;
    let redFlagReason: string | null = null;

    const blindReviewSha8 = task.taskKind === 'blind_review' ? this.getLockedBlindReviewDossier(run) : null;
    const requiredSha8 = blindReviewSha8 ?? dispatch.expectedDossierSha8 ?? task.expectedDossierSha8;
    if (requiredSha8 !== null) {
      if (!normalizedReceiptSha8 || !SHA8_REGEX.test(normalizedReceiptSha8) || normalizedReceiptSha8 !== requiredSha8) {
        // Blind review dossier SHA8 mismatch -> automatic red flag & merge block
        mergeAllowed = false;
        redFlagReason =
          `BLIND_REVIEW_DOSSIER_MISMATCH: expected dossier_sha8="${requiredSha8}", ` +
          `received="${normalizedReceiptSha8 ?? 'missing'}". Merge rejected automatically.`;
        dispatch.status = 'blind_review_mismatch';
        task.status = 'blind_review_rejected';
        task.receivedDossierSha8 = normalizedReceiptSha8;
        task.dossierMatchStatus = 'mismatch_rejected';
        task.mergeAllowed = false;
        task.redFlagReason = redFlagReason;
        task.resultSummary = input.summary;
        task.terminalAt = now;
        task.updatedAt = now;
      } else {
        task.receivedDossierSha8 = normalizedReceiptSha8;
        task.dossierMatchStatus = 'matched';
        if (input.outcome === 'succeeded') {
          dispatch.status = 'worker_done_succeeded';
          task.status = 'succeeded';
          task.mergeAllowed = true;
        } else {
          dispatch.status = 'worker_done_failed';
          task.status = 'failed';
          task.mergeAllowed = false;
          mergeAllowed = false;
        }
        task.resultSummary = input.summary;
        task.terminalAt = now;
        task.updatedAt = now;
      }
    } else if (input.outcome === 'succeeded') {
      dispatch.status = 'worker_done_succeeded';
      task.status = 'succeeded';
      task.mergeAllowed = true;
      task.resultSummary = input.summary;
      task.terminalAt = now;
      task.updatedAt = now;
    } else {
      dispatch.status = 'worker_done_failed';
      task.status = 'failed';
      task.mergeAllowed = false;
      mergeAllowed = false;
      task.resultSummary = input.summary;
      task.terminalAt = now;
      task.updatedAt = now;
    }

    // Keep a blocked task blocked while its failed prerequisite is being retried.
    const newlyReadyTaskIds: string[] = [];
    for (const candidate of this.tasks.values()) {
      if (candidate.runId !== run.id) continue;
      if (candidate.status !== 'pending' && candidate.status !== 'blocked') continue;
      const status = this.getPrerequisiteStatus(candidate.dependsOnTaskIds);
      if (status === 'pending' || status === candidate.status) continue;
      candidate.status = status;
      candidate.updatedAt = now;
      if (status === 'ready') newlyReadyTaskIds.push(candidate.id);
    }

    // Recompute run status
    const runTasks = [...this.tasks.values()].filter((t) => t.runId === run.id);
    const hasRejectionOrFailure = runTasks.some(
      (t) => t.status === 'blind_review_rejected' || t.status === 'failed',
    );
    const allTerminal = runTasks.every((t) => TERMINAL_TASK_STATUSES.has(t.status));
    const hasRunning = runTasks.some((t) => t.status === 'running');

    if (allTerminal) {
      run.status = hasRejectionOrFailure ? 'failed' : 'completed';
      run.completedAt = now;
    } else if (!hasRunning && hasRejectionOrFailure) {
      run.status = 'waiting_review';
    }
    run.updatedAt = now;

    // Snapshot this settlement before a wake listener can start a retry.
    const event: WorkerDoneEvent = {
      dispatch: { ...dispatch },
      task: { ...task, dependsOnTaskIds: [...task.dependsOnTaskIds] },
      run: { ...run },
      mergeAllowed,
      redFlagReason,
      newlyReadyTaskIds,
    };

    // Wake coordinator (rootBotId) on worker_done
    this.emitWake({
      recipientBotId: run.rootBotId,
      reason: 'worker_done',
      dispatchId: dispatch.id,
      runId: run.id,
      taskId: task.id,
      triggeredAt: now,
    });

    for (const listener of this.workerDoneListeners) {
      listener(event);
    }

    return event;
  }

  /**
   * Sends a cross-bot mailbox message with strict wake semantics & idempotent requestId dedupe:
   * - `status_note`: NEVER wakes recipient
   * - `handoff` / `question`: ALWAYS wakes recipient once
   * - `reply`: requires valid `inReplyToId` and wakes recipient once
   * - Duplicate `requestId`: returns existing message with `deduplicated: true, wokeRecipient: false`
   */
  sendMailboxMessage(input: SendMailboxInput): SendMailboxResult {
    const requestId = input.requestId.trim();
    if (!requestId) {
      throw new OrchestrationError('INVALID_REQUEST_ID', 'requestId must be non-empty.');
    }

    const payload = structuredClone(input.payload ?? {});
    const existing = this.mailboxByRequestId.get(requestId);
    if (existing) {
      if (
        existing.fromBotId !== input.fromBotId || existing.toBotId !== input.toBotId ||
        existing.runId !== (input.runId ?? null) || existing.taskId !== (input.taskId ?? null) ||
        existing.messageType !== input.messageType || existing.inReplyToId !== (input.inReplyToId ?? null) ||
        existing.subject !== input.subject || existing.body !== input.body ||
        !isDeepStrictEqual(existing.payload, payload)
      ) {
        throw new OrchestrationError('MAILBOX_REQUEST_CONFLICT', 'Request ID already belongs to a different delivery or content.');
      }
      return {
        message: structuredClone(existing),
        deduplicated: true,
        wokeRecipient: false,
      };
    }

    if (input.messageType === 'reply') {
      if (!input.inReplyToId || !this.mailboxById.has(input.inReplyToId)) {
        throw new OrchestrationError(
          'INVALID_REPLY_TARGET',
          `Reply message requires an existing inReplyToId (got: ${input.inReplyToId ?? 'null'}).`,
        );
      }
    }

    const shouldWakeRecipient = input.messageType !== 'status_note';
    const now = new Date().toISOString();

    const message: BotMailboxMessage = {
      id: makeId('mail'),
      requestId,
      runId: input.runId ?? null,
      taskId: input.taskId ?? null,
      fromBotId: input.fromBotId,
      toBotId: input.toBotId,
      messageType: input.messageType,
      inReplyToId: input.inReplyToId ?? null,
      shouldWakeRecipient,
      subject: input.subject,
      body: input.body,
      payload,
      deliveredAt: now,
      readAt: null,
      wokenAt: shouldWakeRecipient ? now : null,
    };

    this.mailboxById.set(message.id, message);
    this.mailboxByRequestId.set(requestId, message);

    if (shouldWakeRecipient) {
      const reason =
        input.messageType === 'handoff'
          ? 'mailbox_handoff'
          : input.messageType === 'question'
            ? 'mailbox_question'
            : 'mailbox_reply';
      this.emitWake({
        recipientBotId: message.toBotId,
        reason,
        sourceMessageId: message.id,
        runId: message.runId,
        taskId: message.taskId,
        triggeredAt: now,
      });
    }

    return {
      message: structuredClone(message),
      deduplicated: false,
      wokeRecipient: shouldWakeRecipient,
    };
  }

  listMailboxForBot(botId: string): BotMailboxMessage[] {
    return [...this.mailboxById.values()]
      .filter((m) => m.toBotId === botId)
      .map((m) => structuredClone(m));
  }

  private emitWake(event: BotWakeEvent): void {
    this.wakeLog.push(event);
    for (const listener of this.botWakeListeners) {
      listener(event);
    }
  }
}
