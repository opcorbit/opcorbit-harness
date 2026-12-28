export type OrchestrationRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_review'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type OrchestrationTaskKind =
  | 'execution'
  | 'blind_review'
  | 'verification'
  | 'synthesis';

export type OrchestrationTaskStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'blocked'
  | 'blind_review_rejected'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type DossierMatchStatus =
  | 'not_applicable'
  | 'pending'
  | 'matched'
  | 'mismatch_rejected';

export type DispatchStatus =
  | 'dispatched'
  | 'running'
  | 'worker_done_succeeded'
  | 'worker_done_failed'
  | 'blind_review_mismatch'
  | 'timed_out'
  | 'cancelled';

export type MailboxMessageType = 'handoff' | 'question' | 'reply' | 'status_note';

export interface OrchestrationRun {
  id: string;
  rootBotId: string;
  repoSlug: string;
  title: string;
  status: OrchestrationRunStatus;
  policyEpoch: number;
  blindReviewRequired: boolean;
  dossierSha8: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface OrchestrationTask {
  id: string;
  runId: string;
  parentTaskId: string | null;
  assignedBotId: string | null;
  title: string;
  taskKind: OrchestrationTaskKind;
  dependsOnTaskIds: string[];
  status: OrchestrationTaskStatus;
  expectedDossierSha8: string | null;
  receivedDossierSha8: string | null;
  dossierMatchStatus: DossierMatchStatus;
  mergeAllowed: boolean;
  resultSummary: string | null;
  redFlagReason: string | null;
  createdAt: string;
  updatedAt: string;
  terminalAt: string | null;
}

export interface OrchestrationDispatch {
  id: string;
  runId: string;
  taskId: string;
  workerBotId: string;
  attemptNo: number;
  status: DispatchStatus;
  expectedDossierSha8: string | null;
  receiptDossierSha8: string | null;
  summary: string | null;
  dispatchedAt: string;
  settledAt: string | null;
}

export interface BotMailboxMessage {
  id: string;
  requestId: string;
  runId: string | null;
  taskId: string | null;
  fromBotId: string;
  toBotId: string;
  messageType: MailboxMessageType;
  inReplyToId: string | null;
  shouldWakeRecipient: boolean;
  subject: string;
  body: string;
  payload: Record<string, unknown>;
  deliveredAt: string;
  readAt: string | null;
  wokenAt: string | null;
}

export interface WorkerDoneEvent {
  dispatch: OrchestrationDispatch;
  task: OrchestrationTask;
  run: OrchestrationRun;
  mergeAllowed: boolean;
  redFlagReason: string | null;
  newlyReadyTaskIds: string[];
}

export interface BotWakeEvent {
  recipientBotId: string;
  reason: 'mailbox_handoff' | 'mailbox_question' | 'mailbox_reply' | 'worker_done';
  sourceMessageId?: string;
  dispatchId?: string;
  runId: string | null;
  taskId: string | null;
  triggeredAt: string;
}

export interface SendMailboxInput {
  requestId: string;
  fromBotId: string;
  toBotId: string;
  messageType: MailboxMessageType;
  subject: string;
  body: string;
  runId?: string | null;
  taskId?: string | null;
  inReplyToId?: string | null;
  payload?: Record<string, unknown>;
}

export interface SendMailboxResult {
  message: BotMailboxMessage;
  deduplicated: boolean;
  wokeRecipient: boolean;
}
