export type ExecutionMode = 'byos_internal_self_use' | 'byok' | 'n1x_vllm';

export type CockpitThemeMode = 'system' | 'light' | 'dark';

export type ShortcutPlatform = 'mac' | 'other';

export type CockpitEngineId = 'agy' | 'codex' | 'grok';

export type EngineEffortLevel =
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra';

export interface EngineModelOption {
  id: string;
  label: string;
  efforts: EngineEffortLevel[];
  note?: string;
}

export interface EngineOption {
  id: CockpitEngineId;
  label: string;
  models: EngineModelOption[];
  available: boolean;
  unavailableReason?: string;
}

export interface EngineSelection {
  engine: CockpitEngineId;
  model: string;
  effort: EngineEffortLevel;
}

export type BotRunStatus =
  | 'idle'
  | 'running'
  | 'waiting_human'
  | 'blocked'
  | 'error'
  | 'offline';

export interface PersistentBotItem {
  id: string;
  /** Optional explicit 1..5 shortcut slot; falls back to list index + 1. */
  slotIndex?: 1 | 2 | 3 | 4 | 5;
  name: string;
  roleLabel?: string;
  status: BotRunStatus;
  pendingNeedsYouCount: number;
  activeSessionId?: string | null;
  activeWorktreeId?: string | null;
  ownsSingleActiveSlot?: boolean;
}

export interface WorktreeItem {
  id: string;
  repoId: string;
  repoName: string;
  branch: string;
  pathLabel: string;
  dirtyFilesCount: number;
  isPrimary?: boolean;
  activeSessionId?: string | null;
  updatedAt?: string;
}

export type QuotaChannelId = 'agy_gemini' | 'agy_3p_serial' | 'codex' | 'grok';

export type TrafficLightLevel = 'green' | 'amber' | 'red';

export interface QuotaBucketItem {
  channel: QuotaChannelId;
  label: string;
  /** 0..100 usage percentage reported by backend telemetry. */
  usedPercent: number;
  /** Optional velocity excess (+pp above linear window pace); >=15pp triggers red, >=10pp amber. */
  velocityExcessPp?: number;
  /**
   * Optional server/adapter alert escalation; may ONLY escalate severity (green->amber->red)
   * and can NEVER paint a >=90% / >=+15pp bucket green.
   */
  status?: TrafficLightLevel;
  /** For agy_3p_serial: reflects whether the strict serial slot is currently busy. */
  serialSlotBusy?: boolean;
  serialSlotHolder?: string | null;
  detail?: string;
  resetHint?: string;
}

export interface SingleActiveOwnership {
  active: boolean;
  ownerBotId: string | null;
  ownerBotName: string | null;
  runId?: string | null;
  workItemId?: string | null;
}

/**
 * Strict 4-state lifecycle for Needs you decisions.
 * - read: viewed by human, NEVER approved / NEVER green
 * - pending_verify: submitted, waiting on authoritative server persistence receipt
 * - approved_persisted: GREEN ONLY with a verified server persistence receipt
 * - revoked: session/grant/control epoch invalidated; all controls disabled
 */
export type DecisionApprovalState =
  | 'read'
  | 'pending_verify'
  | 'approved_persisted'
  | 'revoked';

export type DecisionRiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  /** Suppressed automatically when riskLevel is 'high' or 'critical'. */
  recommended?: boolean;
  destructive?: boolean;
}

export interface DecisionPersistenceReceipt {
  receiptId: string;
  persistedAt: string;
  serverVerified: true;
  httpStatus?: number;
  controlEpoch?: number;
  policyEpoch?: number;
  actorId?: string;
}

export interface NeedsYouDecisionItem {
  id: string;
  botId: string;
  botName: string;
  sessionId?: string;
  title: string;
  summary: string;
  targetLabel?: string;
  mode: 'single' | 'multi';
  riskLevel: DecisionRiskLevel;
  state: DecisionApprovalState;
  isRead?: boolean;
  version?: number;
  policyEpoch?: number;
  requiresDoubleConfirm?: boolean;
  expectedConfirmPhrase?: string | null;
  options: DecisionOption[];
  selectedOptionIds?: string[];
  note?: string;
  receipt?: DecisionPersistenceReceipt | null;
  revokedReason?: string | null;
  controlEpoch?: number;
  createdAt: string;
}

export interface DecisionDoubleConfirmChallenge {
  cardId: string;
  requiresDoubleConfirm: boolean;
  challengeToken: string | null;
  expectedConfirmPhrase: string | null;
  firstConfirmedAt: string | null;
  version: number;
  policyEpoch: number;
}

export interface DecisionSubmitPayload {
  decisionId: string;
  botId: string;
  selectedOptionIds: string[];
  rationale?: string;
  confirmedStage1At: string;
  confirmedStage2At: string;
  expectedVersion?: number;
  expectedPolicyEpoch?: number;
  doubleConfirm?: {
    firstConfirmToken: string;
    secondConfirmPhrase: string;
  };
}

export type DecisionSubmitResult =
  | {
      ok: true;
      httpStatus?: number;
      state: 'approved_persisted';
      receipt: DecisionPersistenceReceipt;
    }
  | {
      ok: false;
      httpStatus?: number;
      code?: string;
      message: string;
      revoked?: boolean;
      revokedReason?: string;
    };

export type ToolCallStatus = 'running' | 'succeeded' | 'failed' | 'aborted';

export interface ToolCallBlock {
  id: string;
  toolName: string;
  summary?: string;
  status: ToolCallStatus;
  durationMs?: number | null;
  language?: string;
  inputPreview?: string;
  outputText?: string;
  errorMessage?: string | null;
  defaultExpanded?: boolean;
}

export type BlindReviewVerdict = 'pass' | 'conditional' | 'block' | 'abstain';

export interface BlindReviewFinding {
  severity: 'P0' | 'P1' | 'P2' | 'note';
  text: string;
}

export interface BlindReviewSeat {
  seatId: string;
  label: string;
  engineLabel: string;
  verdict: BlindReviewVerdict;
  summary: string;
  findings: BlindReviewFinding[];
  sha8: string;
  latencyMs?: number | null;
}

export interface BlindReviewComparison {
  reviewId: string;
  title: string;
  dossierSha8: string;
  createdAt: string;
  seats: BlindReviewSeat[];
  divergencePoints: string[];
  conclusion?: string;
}

export interface CockpitMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  senderName: string;
  timestamp: string;
  content: string;
  streaming?: boolean;
  citations?: string[];
  toolCalls?: ToolCallBlock[];
  blindReview?: BlindReviewComparison | null;
  decisionId?: string | null;
}

export interface ComposerAttachment {
  id: string;
  kind: 'image';
  name: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl: string;
  file?: File;
}

export interface MentionFileItem {
  path: string;
  label?: string;
  detail?: string;
}

export interface SlashCommandItem {
  command: string;
  label: string;
  description?: string;
  insertText?: string;
}

export interface ComposerSubmitPayload {
  text: string;
  attachments: ComposerAttachment[];
  mentions: string[];
}

export interface QueuedTurnItem extends ComposerSubmitPayload {
  queueId: string;
  createdAt: string;
}

export type RightDrawerTab = 'diff' | 'terminal' | 'browser' | 'needs_you';

export type DiffLine =
  | {
      type: 'context' | 'add' | 'del';
      kind?: 'context' | 'add' | 'delete';
      oldLineNumber: number | null;
      newLineNumber: number | null;
      content: string;
    }
  | {
      kind: 'context' | 'add' | 'delete';
      type?: 'context' | 'add' | 'del';
      oldLineNumber: number | null;
      newLineNumber: number | null;
      content: string;
    };

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFileItem {
  filePath: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'untracked';
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface DiffLineAnnotation {
  id: string;
  filePath: string;
  side: 'old' | 'new';
  lineNumber: number;
  comment: string;
  createdAt: string;
  sentToWorker?: boolean;
}

export interface TerminalChunk {
  id: string;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  timestamp?: string;
}

export interface BrowserActionTraceItem {
  id: string;
  timestamp: string;
  kind: string;
  target: string;
  status: 'ok' | 'running' | 'blocked' | 'failed';
  detail?: string;
}

export interface PendingIrreversibleBrowserAction {
  actionId: string;
  title: string;
  targetUrl: string;
  actionSummary: string;
  riskNote: string;
}

export interface BrowserOpsState {
  currentUrl: string | null;
  pageTitle?: string | null;
  status: 'idle' | 'active' | 'awaiting_confirmation' | 'disconnected';
  screenshotUrl?: string | null;
  screenshotCapturedAt?: string | null;
  actionTrace: BrowserActionTraceItem[];
  pendingIrreversibleAction?: PendingIrreversibleBrowserAction | null;
}

export interface SessionSummaryItem {
  id: string;
  title: string;
  botId: string;
  worktreeId?: string | null;
  updatedAt: string;
  status?: 'active' | 'idle' | 'archived';
}

export interface CommandPaletteActionItem {
  id: string;
  label: string;
  description?: string;
  shortcutHint?: string;
  onRun: () => void;
}

/**
 * Strongly typed bridge injected by Web (Next.js App Router) and Desktop (Tauri 2) hosts.
 * Zero synthetic state or client-side receipt minting is permitted inside the UI package.
 */
export interface CockpitAdapter {
  onSelectBot: (botId: string) => void | Promise<void>;
  onSelectWorktree: (worktreeId: string) => void | Promise<void>;
  onCreateWorktreeSession: (repoId?: string) => void | Promise<void>;
  onWorktreeAction?: (
    action: 'diff' | 'terminal' | 'archive',
    worktreeId: string,
  ) => void | Promise<void>;
  onSelectSession?: (sessionId: string) => void | Promise<void>;
  onSwitchEngineSelection?: (
    selection: EngineSelection,
  ) => void | Promise<void>;
  onRequestExecutionModeChange?: (
    nextMode: ExecutionMode,
  ) => void | Promise<void>;
  onSendMessage: (payload: ComposerSubmitPayload) => void | Promise<void>;
  onAbortActiveTurn: () => void | Promise<void>;
  onMarkDecisionRead?: (decisionId: string) => void | Promise<void>;
  onInitiateDecisionConfirm?: (
    decisionId: string,
  ) => Promise<DecisionDoubleConfirmChallenge>;
  onSubmitDecision: (
    payload: DecisionSubmitPayload,
  ) => Promise<DecisionSubmitResult>;
  onSessionRevoked?: (reason: string) => void;
  onSendDiffAnnotations: (
    annotations: DiffLineAnnotation[],
  ) => void | Promise<void>;
  onTerminalInput?: (input: string) => void | Promise<void>;
  onTerminalClear?: () => void;
  onBrowserConfirmIrreversible?: (
    actionId: string,
    approved: boolean,
  ) => void | Promise<void>;
  onBrowserCaptureScreenshot?: () => void | Promise<void>;
  onCopyText?: (text: string) => void | Promise<void>;
}
