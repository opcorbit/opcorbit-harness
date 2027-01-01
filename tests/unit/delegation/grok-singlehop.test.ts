import { describe, expect, it } from 'vitest';
import {
  GrokSingleHopG4Adapter,
  type ReceiveSingleHopAnswerInput,
} from '@/delegation/grok-singlehop-g4';

const question = {
  tenantId: 'tenant_synth_001',
  actorId: 'single_sme_owner',
  projectId: 'proj_synth_pilot_a',
  singleQuestionId: 'question_test',
  returnAnchor: { projectId: 'proj_synth_pilot_a', threadId: 'thread_test' },
  questionPrompt: 'Summarize this question.',
  now: '2026-12-28T01:35:00.000Z',
};

describe('Grok single-hop boundary', () => {
  it.each(['claude', ' GPT-5 ', 'OpenAI/GPT-5', 'grok_bot:third-party', 'GROK_BOT'])(
    'rejects target %j before creating delegation state',
    (targetBot) => {
      const adapter = new GrokSingleHopG4Adapter();
      expect(() => adapter.submitSingleHopQuestion({ ...question, targetBot }))
        .toThrow(expect.objectContaining({ code: 'INVALID_TARGET_BOT' }));
      expect(adapter.listRecords(question.tenantId)).toEqual([]);
    },
  );

  it('rejects an explicitly empty chained target', () => {
    const adapter = new GrokSingleHopG4Adapter();
    expect(() => adapter.submitSingleHopQuestion({ ...question, chainedTargetBot: ' ' }))
      .toThrow(expect.objectContaining({ code: 'RE_DISPATCH_FORBIDDEN' }));
    expect(adapter.listRecords(question.tenantId)).toEqual([]);
  });

  it.each([
    [{ reDispatchTargetBot: ' ' }, 'RE_DISPATCH_FORBIDDEN'],
    [{ reDispatchTargetBot: ' Claude/Sonnet ' }, 'RE_DISPATCH_FORBIDDEN'],
    [{ callbackUrl: '' }, 'CALLBACK_FORBIDDEN'],
    [{ requestedToolCalls: [{ toolName: 'ModelAlias' }] }, 'FIFTH_EXECUTION_PATH_FORBIDDEN'],
  ] satisfies [Partial<ReceiveSingleHopAnswerInput>, string][])('isolates response directive %j', (directive, code) => {
    const adapter = new GrokSingleHopG4Adapter();
    const { record } = adapter.submitSingleHopQuestion(question);
    const response = {
      tenantId: record.tenantId,
      qaId: record.qaId,
      responseQuestionId: record.singleQuestionId,
      responseCorrelationId: record.requestedCorrelationId,
      responderBot: 'grok_bot',
      answerText: 'Reference material.',
      now: question.now,
    };
    expect(() => adapter.receiveSingleHopAnswer({ ...response, ...directive }))
      .toThrow(expect.objectContaining({ code }));
    expect(record).toMatchObject({ stage: 'submitted', answer: null, adoptionCount: 0 });
    expect(adapter.listIsolatedEvents(record.tenantId, { qaId: record.qaId }))
      .toMatchObject([{ reasonCode: code, consumedActiveDelegation: false }]);
  });
});
