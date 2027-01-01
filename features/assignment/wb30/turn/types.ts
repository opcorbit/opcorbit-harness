import type { RefObject } from 'react';

export interface ConversationRef {
  readonly projectId: string | null;
  readonly botId: string;
  readonly conversationId: string;
}

export interface TurnRef extends ConversationRef {
  readonly messageId: string;
  readonly revision: number | string;
}

export interface RunRef extends TurnRef {
  readonly runId: string;
}

export type Loadable<T> =
  | { readonly state: 'loading' }
  | { readonly state: 'empty'; readonly reason?: string }
  | { readonly state: 'error'; readonly reason: string }
  | { readonly state: 'ready'; readonly value: T };

export type Capability =
  | { readonly state: 'connected' }
  | { readonly state: 'prototype' | 'unavailable'; readonly reason: string };

export interface TurnIdentity {
  readonly botName: string;
  readonly timeLabel?: string;
  readonly spaceLabel?: string;
}

export type AttachmentRange = { readonly kind: 'rows'; readonly from: number; readonly to: number }
  | { readonly kind: 'cells'; readonly a1: string };

export interface AttachmentSelection {
  readonly attachmentId: string;
  readonly messageId: string;
  readonly revision: string | number;
  readonly sheetId: string;
  readonly selectionId: string;
  readonly range: AttachmentRange;
}

export type EvidenceItem = {
  readonly id: string;
  readonly ordinal: number;
  readonly name: string;
} & (
  | { readonly state: 'readable'; readonly target: AttachmentSelection; readonly locationLabel: string; readonly fact: string }
  | { readonly state: 'missing' | 'unreadable'; readonly reason: string }
);

export interface EvidenceRecord {
  readonly turn: TurnRef;
  readonly targetMessageId?: string;
  readonly sourceLinkKey?: string | null;
  readonly items: readonly EvidenceItem[];
  readonly answerComplete?: boolean;
  readonly judgment?: string;
  readonly gaps?: string;
}

export interface EvidenceLocationRequest {
  readonly turn: TurnRef;
  readonly evidenceId: string;
  readonly target: AttachmentSelection;
}

export interface EvidenceQuoteRequest {
  readonly turn: TurnRef;
  readonly evidenceIds: readonly string[];
}

export type RunStep = {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly status: 'done' | 'running' | 'pending' | 'failed';
};

export type RunStatus =
  | { readonly state: 'running' | 'waiting-input' | 'stopping' | 'completed' }
  | { readonly state: 'failed' | 'stop-failed'; readonly reason: string }
  | { readonly state: 'stopped'; readonly receipt: { readonly runId: string; readonly receiptId: string } };

export type RunUsage =
  | { readonly state: 'pending' | 'unavailable'; readonly reason: string }
  | {
      readonly state: 'confirmed';
      readonly receiptId: string;
      readonly requestId: string;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly charge?: { readonly amountLabel: string; readonly currency: string };
    };

export interface RunRecord {
  readonly run: RunRef;
  readonly title: string;
  readonly status: RunStatus;
  readonly elapsedMs?: number;
  readonly scopeLabel: string;
  readonly steps: readonly RunStep[];
  readonly connectionLabel?: string;
  readonly modelLabel?: string;
  readonly usage: RunUsage;
  readonly canStop: boolean;
  readonly stopUnavailableReason?: string;
  readonly continuityNote?: string;
}

export type StopRequestResult =
  | { readonly state: 'accepted'; readonly runId: string }
  | { readonly state: 'rejected'; readonly reason: string };

export type TurnDetailTab = 'evidence' | 'run' | 'usage';

export interface TurnDetails {
  readonly turn: TurnRef;
  readonly sourceLinkKey?: string | null;
  readonly identity: TurnIdentity;
  readonly evidence: Loadable<EvidenceRecord>;
  readonly runId?: string;
  readonly run: Loadable<RunRecord>;
  readonly tab?: TurnDetailTab;
  readonly onTabChange: (tab: TurnDetailTab) => void;
  readonly selectedEvidenceId?: string;
  readonly onLocateEvidence?: (request: EvidenceLocationRequest) => void;
  readonly onQuoteEvidence?: (request: EvidenceQuoteRequest) => void;
  readonly onRequestStop?: (run: RunRef) => Promise<StopRequestResult>;
  readonly onRefreshRun?: (run: RunRef) => void;
  readonly onOpenRunInput?: (run: RunRef) => void;
}

export interface NamedOption {
  readonly id: string;
  readonly label: string;
}

export interface TaskProject extends NamedOption {
  readonly assignees: readonly NamedOption[];
}

export interface TaskPreview {
  readonly id: string;
  readonly title: string;
  readonly ownerId: string | null;
  readonly dueDate: string | null;
  readonly scheduleLabel?: string;
  readonly scope: string;
}

export interface PlanRecord {
  readonly turn: TurnRef;
  readonly targetMessageId?: string;
  readonly sourceLinkKey?: string | null;
  readonly id: string;
  readonly revision: string | number;
  readonly artifactTitle: string;
  readonly artifactRevisionLabel: string;
  readonly projects: readonly TaskProject[];
  readonly initialProjectId: string | null;
  readonly tasks: readonly TaskPreview[];
  readonly initiallySelectedIds: readonly string[];
  readonly carry: readonly { readonly id: string; readonly label: string; readonly preview: string }[];
  readonly capability: Capability;
}

export interface TaskIntent extends Omit<TaskPreview, 'scheduleLabel'> {
  readonly idempotencyKey: string;
}

export interface TaskBatchRequest {
  readonly turn: TurnRef;
  readonly planId: string;
  readonly planRevision: string | number;
  readonly projectId: string;
  readonly tasks: readonly TaskIntent[];
  readonly carryIds: readonly string[];
}

export type TaskOutcome =
  | {
      readonly taskId: string;
      readonly state: 'created';
      readonly workItemId: string;
      readonly receiptId?: string;
      readonly attemptCount?: number;
    }
  | {
      readonly taskId: string;
      readonly state: 'failed';
      readonly reason: string;
      readonly attemptCount?: number;
    };

export interface RetainedTaskDrafts {
  readonly turn: TurnRef;
  readonly planId: string;
  readonly planRevision: string | number;
  readonly tasks: readonly TaskPreview[];
}

export interface TurnPlan {
  readonly turn: TurnRef;
  readonly sourceLinkKey?: string | null;
  readonly data: Loadable<PlanRecord>;
  readonly onSubmitTasks?: (request: TaskBatchRequest) => Promise<readonly TaskOutcome[]>;
  readonly onRetainDrafts?: (drafts: RetainedTaskDrafts) => void;
}

type ContextOption = {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly unavailableReason?: string;
};

export type ContextItem = ContextOption & (
  | {
      readonly kind: 'conversation';
      readonly messages: readonly NamedOption[];
      readonly initialMessageIds: readonly string[];
    }
  | {
      readonly kind: 'attachment';
      readonly selections: readonly (AttachmentSelection & { readonly label: string })[];
      readonly initialSelectionId: string | null;
    }
  | { readonly kind: 'knowledge'; readonly knowledgeId: string; readonly revision: string | number }
);

export interface ContextRecord {
  readonly conversation: ConversationRef;
  readonly revision: string | number;
  readonly identity: TurnIdentity;
  readonly items: readonly ContextItem[];
  readonly initiallySelectedIds: readonly string[];
  readonly excludedLabel?: string;
  readonly applyCapability: Capability;
  readonly attachmentCapability: Capability;
  readonly noTransfer?: boolean;
}

export type ContextSelection =
  | { readonly kind: 'conversation'; readonly messageIds: readonly string[] }
  | { readonly kind: 'attachment'; readonly target: AttachmentSelection }
  | { readonly kind: 'knowledge'; readonly knowledgeId: string; readonly revision: string | number };

export interface ContextRequest {
  readonly conversation: ConversationRef;
  readonly revision: string | number;
  readonly selections: readonly ContextSelection[];
  readonly noTransfer?: boolean;
}

export type ContextApplyResult =
  | { readonly ok: true; readonly contextRevision?: string; readonly receiptId?: string }
  | { readonly ok: false; readonly reason?: string };

export interface TurnContext {
  readonly conversation: ConversationRef;
  readonly data: Loadable<ContextRecord>;
  readonly onApplyContext?: (
    request: ContextRequest,
  ) => void | ContextApplyResult | Promise<void | ContextApplyResult>;
}

interface DrawerControls {
  readonly onClose: () => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly internalNotice?: string;
  readonly overlayMode?: boolean;
}

export type TurnDrawerProps = DrawerControls & (
  | ({ readonly mode: 'source' | 'run' } & TurnDetails)
  | ({ readonly mode: 'plan' } & TurnPlan)
  | ({ readonly mode: 'context' } & TurnContext)
);
