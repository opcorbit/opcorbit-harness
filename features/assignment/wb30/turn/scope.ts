import type { AttachmentSelection, ConversationRef, Loadable, TurnRef } from './types';

function isNonEmptyToken(value: string | number | null | undefined): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && value.trim().length > 0;
}

export function hasExplicitConversationTarget(
  conversation: ConversationRef | null | undefined,
): conversation is ConversationRef {
  if (!conversation) return false;
  if (conversation.projectId !== null && !isNonEmptyToken(conversation.projectId)) {
    return false;
  }
  return isNonEmptyToken(conversation.botId) && isNonEmptyToken(conversation.conversationId);
}

export function hasExplicitTurnTarget(turn: TurnRef | null | undefined): turn is TurnRef {
  return (
    hasExplicitConversationTarget(turn) &&
    isNonEmptyToken(turn.messageId) &&
    isNonEmptyToken(turn.revision)
  );
}

export function conversationKey({ projectId, botId, conversationId }: ConversationRef) {
  return JSON.stringify([projectId, botId, conversationId]);
}

export function turnKey(turn: TurnRef) {
  return JSON.stringify([conversationKey(turn), turn.messageId, turn.revision]);
}

export interface ExplicitTurnMatchOptions {
  readonly expectedSourceLinkKey?: string | null;
  readonly actualSourceLinkKey?: string | null;
  readonly actualTargetMessageId?: string | null;
}

/**
 * F3 guard: validates explicit target message identity separately from
 * reply->source association link keys and never falls back to another turn.
 */
export function matchesExplicitTurnTarget(
  expected: TurnRef | null | undefined,
  actual: TurnRef | null | undefined,
  options?: ExplicitTurnMatchOptions,
): boolean {
  if (!hasExplicitTurnTarget(expected) || !hasExplicitTurnTarget(actual)) {
    return false;
  }
  if (turnKey(expected) !== turnKey(actual)) {
    return false;
  }
  if (
    options?.actualTargetMessageId !== undefined &&
    options.actualTargetMessageId !== null &&
    options.actualTargetMessageId !== expected.messageId
  ) {
    return false;
  }
  if (
    isNonEmptyToken(options?.expectedSourceLinkKey) &&
    isNonEmptyToken(options?.actualSourceLinkKey) &&
    options?.expectedSourceLinkKey !== options?.actualSourceLinkKey
  ) {
    return false;
  }
  return true;
}

export function scoped<T>(data: Loadable<T>, matches: (value: T) => boolean): Loadable<T> {
  return data.state === 'ready' && !matches(data.value)
    ? { state: 'empty', reason: '当前范围暂无匹配的记录。' }
    : data;
}

export function resolveExplicitTarget<T>(
  target: TurnRef | null | undefined,
  data: Loadable<T>,
  matches: (value: T, verifiedTarget: TurnRef) => boolean,
  missingReason = '未定位到目标消息，已清空相关操作。',
): Loadable<T> {
  if (!hasExplicitTurnTarget(target)) {
    return { state: 'empty', reason: missingReason };
  }
  return scoped(data, (value) => matches(value, target));
}

export function resolveExplicitConversationTarget<T>(
  target: ConversationRef | null | undefined,
  data: Loadable<T>,
  matches: (value: T, verifiedTarget: ConversationRef) => boolean,
  missingReason = '未定位到目标对话，已清空相关操作。',
): Loadable<T> {
  if (!hasExplicitConversationTarget(target)) {
    return { state: 'empty', reason: missingReason };
  }
  return scoped(data, (value) => matches(value, target));
}

export function conversationRef({ projectId, botId, conversationId }: ConversationRef): ConversationRef {
  return { projectId, botId, conversationId };
}

export function turnRef(turn: TurnRef): TurnRef {
  return { ...conversationRef(turn), messageId: turn.messageId, revision: turn.revision };
}

export function attachmentRef(target: AttachmentSelection): AttachmentSelection {
  const { attachmentId, messageId, revision, sheetId, selectionId, range } = target;
  return {
    attachmentId, messageId, revision, sheetId, selectionId,
    range: range.kind === 'rows' ? { kind: 'rows', from: range.from, to: range.to } : { kind: 'cells', a1: range.a1 },
  };
}
