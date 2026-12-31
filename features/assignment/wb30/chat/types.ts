import type { ReactNode, Ref } from 'react';

export type ChatTheme = 'light' | 'dark';
export type ChatGlyph = 'book' | 'sparkles' | 'layout' | 'code' | 'megaphone';
export type ChatTone = 'blue' | 'violet' | 'green' | 'orange' | 'pink';
export type ChatBot = Readonly<{
  id: string;
  label: string;
  glyph?: ChatGlyph;
  tone?: ChatTone;
}>;
export type ChatSpace =
  | Readonly<{ kind: 'personal'; label: string }>
  | Readonly<{ kind: 'project'; projectId: string; label: string }>;
export type ChatDestination = Readonly<{
  draftId: string;
  botId: string;
  space: ChatSpace;
  conversationId?: string;
  modelId?: string;
}>;

/**
 * F6: Explicitly separates the configured model label from the actual execution channel.
 * Offline stubs must be surfaced honestly as "离线模拟" rather than pretending to run a remote model.
 */
export type ChatExecutionChannelKind =
  | 'offline-stub'
  | 'byok'
  | 'n1x_vllm'
  | 'byos_internal_self_use'
  | 'unknown';

export type ChatExecutionChannelInfo = Readonly<{
  configuredModelId?: string;
  configuredModelLabel?: string;
  actualChannel: ChatExecutionChannelKind;
  actualModelVersion?: string;
}>;

export type ChatExecutionChannelPresentation = Readonly<{
  configuredLabel: string;
  actualChannel: ChatExecutionChannelKind;
  channelBadge: string;
  actualModelVersion?: string;
  isSimulated: boolean;
  pickerLabel: string;
  pickerAriaLabel: string;
  summaryText: string;
}>;

/** F5: Explicit non-destructive vs replace mode when applying a suggestion onto a non-empty draft. */
export type ChatSuggestionApplyMode = 'append' | 'replace';

export type ChatConversationRef = Readonly<{
  conversationId: string;
  botId: string;
  projectId?: string;
}>;
export type ChatMessageRef = ChatConversationRef & Readonly<{
  messageId: string;
  turnId?: string;
  runId?: string;
}>;
export type ChatSelection = Readonly<{ label: string; startLine: number; endLine: number }>;
export type ChatAttachment = Readonly<{
  id: string;
  name: string;
  kind?: 'table' | 'document';
  selection?: ChatSelection;
  availability: 'available' | 'unavailable';
}>;
export type ChatCitation = Readonly<{
  id: string;
  number: number;
  label: string;
  attachmentId?: string;
  selection?: ChatSelection;
}>;
export type ChatPart =
  | Readonly<{ kind: 'text'; text: string; emphasis?: boolean }>
  | Readonly<{ kind: 'citation'; citationId: string }>;
export type ChatResultRef = Readonly<{
  source: ChatMessageRef;
  resultId: string;
  revision: string;
}>;
export type ChatResult = Readonly<{
  id: string;
  title: string;
  revision: string;
  subtitle?: string;
  versions?: readonly ChatOption[];
  saved?: Readonly<{ artifactId: string; projectId: string; label: string }>;
}>;
export type ChatMessage = Readonly<{
  source: ChatMessageRef;
  role: 'user' | 'assistant' | 'system';
  senderName?: string;
  time?: Readonly<{ iso: string; label: string }>;
  day?: string;
  blocks: readonly (readonly ChatPart[])[];
  streaming?: boolean;
  attachments?: readonly ChatAttachment[];
  citations?: readonly ChatCitation[];
  result?: ChatResult;
  bookmarked?: boolean;
}>;
export type ChatOption = Readonly<{ id: string; label: string; disabled?: boolean }>;
export type ChatBranch = ChatOption & Readonly<{ conversationId: string }>;
export type ChatThread =
  | Readonly<{ status: 'new'; suggestions: readonly ChatSuggestion[]; heading?: string; description?: string }>
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{
      status: 'ready';
      ref: ChatConversationRef;
      messages: readonly ChatMessage[];
      branches?: readonly ChatBranch[];
      selectedBranchId?: string;
    }>;
export type ChatSuggestion = Readonly<{
  id: string;
  label: string;
  text: string;
  icon?: 'document' | 'compare' | 'checklist';
}>;
export type ChatQuote = Readonly<{ source: ChatMessageRef; excerpt: string }>;
export type ChatDraftAttachment = Readonly<{
  id: string;
  name: string;
  selection?: ChatSelection;
  status: 'pending' | 'ready' | 'failed';
  error?: string;
}>;
export type ChatDraft = Readonly<{
  revision: string;
  text: string;
  attachments: readonly ChatDraftAttachment[];
  quotes: readonly ChatQuote[];
}>;
export type ChatSubmitRequest = Readonly<{
  requestId: string;
  operationId: string;
  destination: ChatDestination;
  draftRevision: string;
  text: string;
  attachments: readonly ChatDraftAttachment[];
  quotes: readonly ChatQuote[];
}>;
export type ChatSubmitResult =
  | Readonly<{
      status: 'confirmed';
      requestId: string;
      operationId?: string;
      resourceId?: string;
      revision?: string;
      userMessage: ChatMessageRef;
    }>
  | Readonly<{
      status: 'rejected' | 'cancelled' | 'unconfirmed';
      message: string;
      operationId?: string;
    }>;
export type ChatSubmitState =
  | Readonly<{ status: 'idle' }>
  | Readonly<{ status: 'pending'; draftRevision: string; operationId: string }>
  | Readonly<{
      status: 'confirmed';
      draftRevision: string;
      operationId: string;
      resourceId?: string;
      revision?: string;
    }>
  | Readonly<{
      status: 'rejected' | 'cancelled';
      draftRevision: string;
      operationId: string;
      message: string;
    }>
  | Readonly<{
      status: 'unconfirmed';
      draftRevision: string;
      operationId: string;
      message: string;
    }>;

/**
 * F1: Authoritative reconciliation payload returned by GET /operations/:operationId.
 * Never unlocks by matching message text or timers.
 */
export type ChatUnconfirmedResolution = Readonly<{
  operationId: string;
  state: 'committed' | 'rejected' | 'pending' | 'unknown';
  resourceId?: string;
  revision?: string;
  message?: string;
}>;

export type ChatResolveUnconfirmedOutcome = Readonly<{
  applied: boolean;
  clearDraft: boolean;
  unlocked: boolean;
  destinationKey?: string;
  draftRevision?: string;
  operationId: string;
  resourceId?: string;
  revision?: string;
  state: ChatSubmitState['status'];
}>;

export type ChatCommittedDraftClearTarget = Readonly<{
  destination: ChatDestination;
  destinationKey: string;
  operationId: string;
  draftRevision: string;
  resourceId?: string;
  revision?: string;
}>;

export type ChatSubmissionGateOptions = Readonly<{
  makeRequestId?: () => string;
  makeOperationId?: () => string;
  onClearCommittedDraft?: (target: ChatCommittedDraftClearTarget) => void;
}>;

export interface ChatSubmissionGate {
  subscribe(listener: () => void): () => void;
  snapshot(destination: ChatDestination): ChatSubmitState;
  submit(
    destination: ChatDestination,
    draft: ChatDraft,
    dispatch: (request: ChatSubmitRequest) => Promise<ChatSubmitResult>,
  ): Promise<void>;
  resolveUnconfirmed(resolution: ChatUnconfirmedResolution): ChatResolveUnconfirmedOutcome;
  resolveUnconfirmed(
    destination: ChatDestination,
    resolution: ChatUnconfirmedResolution,
  ): ChatResolveUnconfirmedOutcome;
  resolveUnconfirmed(
    destination: ChatDestination,
    resolution: 'confirmed' | 'absent',
    message?: string,
  ): ChatResolveUnconfirmedOutcome;
}
export type ChatDetailTarget =
  | Readonly<{ kind: 'citation'; source: ChatMessageRef; citation: ChatCitation }>
  | Readonly<{ kind: 'sources' | 'turn'; source: ChatMessageRef }>
  | Readonly<{ kind: 'attachment'; source: ChatMessageRef; attachment: ChatAttachment }>
  | Readonly<{ kind: 'preview-result'; result: ChatResultRef }>;
export type ChatResultSave = Readonly<{
  intentId: string;
  result: ChatResultRef;
  projects: readonly ChatOption[];
  visibilities: readonly ChatOption[];
  projectId?: string;
  visibilityId?: string;
  status: 'editing' | 'saving' | 'failed' | 'unconfirmed' | 'saved';
  message?: string;
}>;
export type ChatResultSaveRequest = Readonly<{
  intentId: string;
  result: ChatResultRef;
  projectId: string;
  visibilityId: string;
}>;
export type ChatAccess = Readonly<{
  canWrite: boolean;
  reason?: string;
  internalNotice?: string;
}>;

export type ChatBranchById = (messageId: string) => void;
export type ChatBranchFromSource = (source: ChatMessageRef, trigger: HTMLElement) => void;

interface ChatWorkspaceBaseProps {
  readonly title: string;
  readonly bot: ChatBot;
  readonly destination: ChatDestination;
  readonly thread: ChatThread;
  readonly access: ChatAccess;
  readonly theme?: ChatTheme;
  readonly sampleLabel?: string;
  readonly capabilityNote?: string;
  readonly desktopCompactActions?: boolean;
  readonly suppressTopChannelBanner?: boolean;
  /** F5: Current draft text for non-destructive suggestion protection when non-empty. */
  readonly draftText?: string;
  /** F6: Explicit separation of configured model label and actual execution channel. */
  readonly executionChannel?: ChatExecutionChannelInfo;
  readonly resultSave?: ChatResultSave;
  readonly composer?: ReactNode;
  readonly onFillSuggestion: (
    destination: ChatDestination,
    suggestion: ChatSuggestion,
    mode?: ChatSuggestionApplyMode,
  ) => void;
  readonly onChooseBot?: (destination: ChatDestination, trigger: HTMLElement) => void;
  readonly onSearch?: (destination: ChatDestination, trigger: HTMLElement) => void;
  readonly onToggleDetails?: (destination: ChatDestination, trigger: HTMLElement) => void;
  readonly onOpenConversationActions?: (destination: ChatDestination, trigger: HTMLElement) => void;
  readonly onRetryThread?: (destination: ChatDestination) => void;
  readonly onOpenDetail?: (target: ChatDetailTarget, trigger: HTMLElement) => void;
  readonly onQuote?: (destination: ChatDestination, quote: ChatQuote) => void;
  readonly onCopy?: (source: ChatMessageRef, text: string) => void;
  readonly onToggleBookmark?: (source: ChatMessageRef, bookmarked: boolean) => void;
  readonly onAskEvidence?: (messageId: string) => void;
  readonly onSelectBranch?: (conversation: ChatConversationRef, branch: ChatBranch) => void;
  readonly onSelectVersion?: (result: ChatResultRef, revision: string) => void;
  readonly onBeginSaveResult?: (result: ChatResultRef) => void;
  readonly onResultSaveChange?: (
    intentId: string,
    choice: Readonly<{ projectId?: string; visibilityId?: string }>,
  ) => void;
  readonly onConfirmSaveResult?: (request: ChatResultSaveRequest) => void;
  readonly onCancelSaveResult?: (intentId: string) => void;
  readonly onCheckSaveResult?: (intentId: string) => void;
  readonly onSplitTasks?: (result: ChatResultRef, trigger: HTMLElement) => void;
  readonly onOpenExecutionLog?: (message: ChatMessage, trigger: HTMLElement) => void;
  readonly onSplitMessageTask?: (message: ChatMessage, trigger: HTMLElement) => void;
}

export type ChatWorkspaceProps = ChatWorkspaceBaseProps & (
  | Readonly<{ branchCallbackMode?: undefined; onCreateBranch?: ChatBranchById | ChatBranchFromSource }>
  | Readonly<{ branchCallbackMode: 'message-id'; onCreateBranch?: ChatBranchById }>
  | Readonly<{ branchCallbackMode: 'source'; onCreateBranch?: ChatBranchFromSource }>
);

export interface WorkComposerProps {
  readonly bot: ChatBot;
  readonly destination: ChatDestination;
  readonly draft: ChatDraft;
  readonly gate: ChatSubmissionGate;
  readonly access: ChatAccess;
  readonly modelLabel: string;
  /** F6: Explicit separation of configured model label and actual execution channel. */
  readonly executionChannel?: ChatExecutionChannelInfo;
  readonly theme?: ChatTheme;
  readonly inputRef?: Ref<HTMLTextAreaElement>;
  readonly placeholder?: string;
  readonly maxLength?: number;
  readonly quotesSupported?: boolean;
  readonly suppressPartialNotices?: boolean;
  readonly onDraftTextChange: (destination: ChatDestination, text: string) => void;
  readonly onSubmit?: (request: ChatSubmitRequest) => Promise<ChatSubmitResult>;
  readonly onChooseBot?: (destination: ChatDestination, trigger: HTMLElement) => void;
  readonly onChooseSpace?: (destination: ChatDestination, trigger: HTMLElement) => void;
  readonly onChooseModel?: (destination: ChatDestination, trigger: HTMLElement) => void;
  readonly onOpenContext?: (destination: ChatDestination, draft: ChatDraft, trigger: HTMLElement) => void;
  readonly onOpenCommands?: (destination: ChatDestination, trigger: HTMLElement) => void;
  readonly onPickAttachments?: (destination: ChatDestination, files: readonly File[]) => void;
  readonly onEditSelection?: (destination: ChatDestination, attachment: ChatDraftAttachment, trigger: HTMLElement) => void;
  readonly onRemoveAttachment?: (destination: ChatDestination, attachmentId: string) => void;
  readonly onRemoveQuote?: (destination: ChatDestination, source: ChatMessageRef) => void;
  readonly onCheckSubmission?: (
    destination: ChatDestination,
    context?: Readonly<{ operationId: string; draftRevision: string }>,
  ) => void;
}
