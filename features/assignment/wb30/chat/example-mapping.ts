import type { ChatConversationRef, ChatDestination, ChatMessage, ChatThread } from './types';
import { matchesConversation } from './submission';

interface CockpitTextMessage {
  readonly id: string;
  readonly role: ChatMessage['role'];
  readonly senderName: string;
  readonly timestamp: string;
  readonly content: string;
  readonly streaming?: boolean;
}

interface ScopedMessages {
  readonly scope: ChatConversationRef;
  readonly messages: readonly CockpitTextMessage[];
}

/** Call only with a response whose scope was verified against the read request and current access generation. */
export function mapCockpitThread(
  destination: ChatDestination,
  readback: ScopedMessages,
  formatTime: (iso: string) => string,
  formatDay: (iso: string) => string,
): ChatThread {
  if (!matchesConversation(readback.scope, destination)) {
    return { status: 'failed', message: '原对话无法读取，请重新选择。' };
  }
  return {
    status: 'ready',
    ref: readback.scope,
    messages: readback.messages.map((message) => ({
      source: { ...readback.scope, messageId: message.id },
      role: message.role,
      senderName: message.senderName,
      time: { iso: message.timestamp, label: formatTime(message.timestamp) },
      day: formatDay(message.timestamp),
      blocks: message.content ? [[{ kind: 'text', text: message.content }]] : [],
      streaming: message.streaming,
    })),
  };
}
