import { hasExplicitTurnTarget } from './scope';
import type { RunRef, TurnRef } from './types';

type CockpitSourcePointer = Readonly<{
  projectId: string | null;
  botId: string;
  conversationId: string;
  messageId: string;
}>;

export interface LinkedTurnMessage {
  readonly messageId: string;
  readonly revision: TurnRef['revision'];
  readonly sourceLinkKey?: string | null;
}

// The source pointer carries provenance but no message version.
export function mapCockpitTurnRef(
  source: CockpitSourcePointer,
  revision: TurnRef['revision'],
): TurnRef {
  const { projectId, botId, conversationId, messageId } = source;
  return { projectId, botId, conversationId, messageId, revision };
}

export function mapCockpitRunRef(
  turn: TurnRef,
  event: Readonly<{ runId: string; sessionId: string; botId: string }>,
): RunRef | null {
  if (!event.runId || event.sessionId !== turn.conversationId || event.botId !== turn.botId) return null;
  const { projectId, botId, conversationId, messageId, revision } = turn;
  return { projectId, botId, conversationId, messageId, revision, runId: event.runId };
}

/**
 * F3-safe resolver: resolves an explicit targetMessageId against conversation messages
 * while keeping sourceLinkKey (replyMessageId -> sourceMessageId) strictly separated.
 * When targetMessageId is explicit and missing (or sourceLinkKey mismatches), returns null
 * and NEVER falls back to the last message in the conversation.
 */
export function resolveLinkedTurnTarget(
  conversation: Readonly<{ projectId: string | null; botId: string; conversationId: string }>,
  messages: readonly LinkedTurnMessage[],
  explicitTarget: Readonly<{
    targetMessageId: string;
    revision?: TurnRef['revision'];
    sourceLinkKey?: string | null;
  }>,
): Readonly<{ turn: TurnRef; sourceLinkKey: string | null }> | null {
  const targetId = explicitTarget.targetMessageId.trim();
  if (!targetId) return null;

  const matched = messages.find((msg) => {
    if (msg.messageId !== targetId) return false;
    if (explicitTarget.revision !== undefined && msg.revision !== explicitTarget.revision) {
      return false;
    }
    if (
      explicitTarget.sourceLinkKey !== undefined &&
      explicitTarget.sourceLinkKey !== null &&
      msg.sourceLinkKey !== undefined &&
      msg.sourceLinkKey !== null &&
      msg.sourceLinkKey !== explicitTarget.sourceLinkKey
    ) {
      return false;
    }
    return true;
  });

  if (!matched) return null;

  const turn = mapCockpitTurnRef(
    {
      projectId: conversation.projectId,
      botId: conversation.botId,
      conversationId: conversation.conversationId,
      messageId: matched.messageId,
    },
    matched.revision,
  );

  if (!hasExplicitTurnTarget(turn)) return null;
  return { turn, sourceLinkKey: matched.sourceLinkKey ?? explicitTarget.sourceLinkKey ?? null };
}
