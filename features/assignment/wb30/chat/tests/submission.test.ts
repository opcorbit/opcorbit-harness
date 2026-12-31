import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mapCockpitThread } from '../example-mapping.ts';
import {
  applySuggestionToDraftText,
  chatDestinationKey,
  createChatSubmissionGate,
  describeExecutionChannel,
  messageAccessibleName,
  needsSuggestionOverwriteConfirmation,
  shouldClearDraftOnCommit,
} from '../submission.ts';
import type {
  ChatCommittedDraftClearTarget,
  ChatDestination,
  ChatDraft,
  ChatSubmitRequest,
  ChatSubmitResult,
} from '../types.ts';

const personal: ChatDestination = { draftId: 'draft', botId: 'bot', space: { kind: 'personal', label: '个人空间' } };
const inProject: ChatDestination = { ...personal, space: { kind: 'project', projectId: 'p', label: '项目' } };
const draft: ChatDraft = { text: '  一条草稿  ', revision: '1', attachments: [], quotes: [] };

test('identity uses IDs and separates new, history, Bot and project slots', () => {
  const changeLabel = { ...inProject, space: { ...inProject.space, label: '已改显示名' } };
  assert.equal(chatDestinationKey(inProject), chatDestinationKey(changeLabel));
  assert.equal(new Set([
    personal, inProject, { ...personal, botId: 'another' },
    { ...personal, conversationId: 'thread' }, { ...personal, draftId: 'another' },
  ].map(chatDestinationKey)).size, 5);
});

test('submission gate is synchronous, retains rejection, and never clears another scope', async () => {
  const gate = createChatSubmissionGate(() => 'id');
  const receipt = Promise.withResolvers<ChatSubmitResult>();
  const sent: ChatSubmitRequest[] = [];
  const dispatch = (request: ChatSubmitRequest) => { sent.push(request); return receipt.promise; };
  const first = gate.submit(personal, draft, dispatch);
  await gate.submit(personal, { ...draft, revision: '2' }, dispatch);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.text, '一条草稿');
  assert.equal(gate.snapshot(personal).status, 'pending');
  assert.equal(gate.snapshot(inProject).status, 'idle');
  receipt.resolve({ status: 'rejected', message: '明确拒绝' });
  await first;
  assert.equal(gate.snapshot(personal).status, 'rejected');
  assert.equal(gate.snapshot(inProject).status, 'idle');
});

test('confirmed revision cannot retry, stale acknowledgements stay ambiguous, and absent reconciliation can retry', async () => {
  const gate = createChatSubmissionGate(() => 'id');
  const selected = { ...personal, conversationId: 'thread' };
  const response = (requestId: string, conversationId = 'thread'): ChatSubmitResult => ({
    status: 'confirmed', requestId, userMessage: { botId: 'bot', conversationId, messageId: 'm' },
  });
  await gate.submit(selected, draft, async () => response('id', 'old'));
  assert.equal(gate.snapshot(selected).status, 'unconfirmed');
  await gate.submit(selected, { ...draft, revision: '2' }, async () => { throw new Error('must not run'); });
  assert.equal(gate.snapshot(selected).status, 'unconfirmed');
  gate.resolveUnconfirmed(selected, 'absent');
  await gate.submit(selected, draft, async () => response('id'));
  assert.equal(gate.snapshot(selected).status, 'confirmed');
  let repeated = false;
  await gate.submit(selected, draft, async () => { repeated = true; return response('id'); });
  assert.equal(repeated, false);
  await gate.submit(selected, { ...draft, revision: '2' }, async () => response('other-id'));
  assert.equal(gate.snapshot(selected).status, 'unconfirmed');
  gate.resolveUnconfirmed(selected, 'confirmed');
  assert.equal(gate.snapshot(selected).status, 'confirmed');
});

test('empty and unready attachments do not dispatch, transport exception is unconfirmed', async () => {
  const gate = createChatSubmissionGate(() => 'id');
  let attempts = 0;
  const dispatch = async () => { attempts++; throw new Error('transport ended before readback'); };
  await gate.submit(personal, { ...draft, text: '  ' }, dispatch);
  await gate.submit(personal, { ...draft, attachments: [{ id: 'file', name: 'f.csv', status: 'pending' }] }, dispatch);
  assert.equal(attempts, 0);
  await gate.submit(personal, draft, dispatch);
  assert.equal(attempts, 1);
  assert.equal(gate.snapshot(personal).status, 'unconfirmed');
});

test('mapping refuses a mismatched readback and preserves exact text with no invented source fields', () => {
  const thread = { ...inProject, conversationId: 'c' };
  const fixture = {
    scope: { botId: 'bot', projectId: 'p', conversationId: 'c' },
    messages: [{
      id: 'm', role: 'assistant' as const, senderName: '研究员', content: '一行\n二行', timestamp: '2026-12-30T09:13:00Z',
    }],
  };
  assert.equal(mapCockpitThread(personal, fixture, String, String).status, 'failed');
  const mapped = mapCockpitThread(thread, fixture, () => '09:13', () => '今天');
  assert.equal(mapped.status, 'ready');
  if (mapped.status !== 'ready') return;
  assert.deepEqual(mapped.messages[0]?.source, { ...fixture.scope, messageId: 'm' });
  assert.deepEqual(mapped.messages[0]?.blocks, [[{ kind: 'text', text: '一行\n二行' }]]);
  assert.equal(mapped.messages[0]?.citations, undefined);
});

test('default gate generates distinct opaque request IDs', async () => {
  const gate = createChatSubmissionGate();
  const ids: string[] = [];
  for (const revision of ['a', 'b']) {
    await gate.submit(personal, { ...draft, revision }, async (request) => {
      ids.push(request.requestId);
      return { status: 'rejected', message: '未执行' };
    });
  }
  assert.equal(new Set(ids).size, 2);
  for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/);
});

test('F1: stable operationId binds unconfirmed lock; pending/unknown stay locked, committed clears only matching revision, rejected unlocks preserving draft', async () => {
  let seq = 0;
  const clearedTargets: ChatCommittedDraftClearTarget[] = [];
  const gate = createChatSubmissionGate({
    makeRequestId: () => `req-${++seq}`,
    makeOperationId: () => `op-${seq}`,
    onClearCommittedDraft: (target) => clearedTargets.push(target),
  });
  const thread = { ...inProject, conversationId: 'conv-existing-1' };
  const sent: ChatSubmitRequest[] = [];

  // 1. Submit draft r1 -> dropped transport exception -> locked in unconfirmed with stable operationId='op-1'
  const draftR1: ChatDraft = { text: '发给既有会话的一条消息', revision: 'r1', attachments: [], quotes: [] };
  await gate.submit(thread, draftR1, async (req) => {
    sent.push(req);
    throw new Error('network dropped after server commit');
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.operationId, 'op-1');
  const locked = gate.snapshot(thread);
  assert.equal(locked.status, 'unconfirmed');
  if (locked.status !== 'unconfirmed') return;
  assert.equal(locked.operationId, 'op-1');
  assert.equal(locked.draftRevision, 'r1');

  // 2. Wrong operationId CANNOT unlock even if state='committed'
  const wrongOp = gate.resolveUnconfirmed({
    operationId: 'op-other-999',
    state: 'committed',
    resourceId: 'msg-1',
    revision: 'rev-1',
  });
  assert.equal(wrongOp.applied, false);
  assert.equal(wrongOp.unlocked, false);
  assert.equal(gate.snapshot(thread).status, 'unconfirmed');

  // 3. 'pending' and 'unknown' MUST keep locked (no auto-unlock, no resend even on new draft revision)
  const pendingOut = gate.resolveUnconfirmed({ operationId: 'op-1', state: 'pending' });
  assert.equal(pendingOut.applied, true);
  assert.equal(pendingOut.unlocked, false);
  assert.equal(pendingOut.clearDraft, false);
  assert.equal(gate.snapshot(thread).status, 'unconfirmed');

  const unknownOut = gate.resolveUnconfirmed({ operationId: 'op-1', state: 'unknown' });
  assert.equal(unknownOut.applied, true);
  assert.equal(unknownOut.unlocked, false);
  assert.equal(unknownOut.clearDraft, false);
  assert.equal(gate.snapshot(thread).status, 'unconfirmed');

  // Attempt to submit new draft r2 while still locked MUST NOT dispatch
  const draftR2: ChatDraft = { text: '锁定期间用户改写的新草稿', revision: 'r2', attachments: [], quotes: [] };
  await gate.submit(thread, draftR2, async () => {
    throw new Error('must not dispatch while unconfirmed');
  });
  assert.equal(sent.length, 1);

  // 4. Authoritative 'committed' for op-1 unlocks AND only clears matching revision r1 (NEVER r2!)
  const committedOut = gate.resolveUnconfirmed({
    operationId: 'op-1',
    state: 'committed',
    resourceId: 'msg-101',
    revision: 'rev-2',
  });
  assert.equal(committedOut.applied, true);
  assert.equal(committedOut.clearDraft, true);
  assert.equal(committedOut.unlocked, true);
  assert.equal(committedOut.draftRevision, 'r1');
  assert.equal(committedOut.resourceId, 'msg-101');
  assert.equal(committedOut.revision, 'rev-2');
  assert.equal(shouldClearDraftOnCommit(draftR1, committedOut), true);
  assert.equal(shouldClearDraftOnCommit(draftR2, committedOut), false);
  assert.equal(clearedTargets.length, 1);
  assert.equal(clearedTargets[0]?.operationId, 'op-1');
  assert.equal(clearedTargets[0]?.draftRevision, 'r1');

  const afterCommit = gate.snapshot(thread);
  assert.equal(afterCommit.status, 'confirmed');
  if (afterCommit.status === 'confirmed') {
    assert.equal(afterCommit.operationId, 'op-1');
    assert.equal(afterCommit.resourceId, 'msg-101');
    assert.equal(afterCommit.revision, 'rev-2');
  }

  // Re-submitting old draftR1 is STILL blocked, while new draftR2 is now unlocked!
  await gate.submit(thread, draftR1, async () => {
    throw new Error('already committed r1 must not re-send');
  });
  assert.equal(sent.length, 1);

  // 5. Submit draftR2 -> unconfirmed (mismatched operationId in response) -> resolveUnconfirmed('rejected') unlocks preserving draft for retry
  await gate.submit(thread, draftR2, async (req) => {
    sent.push(req);
    return {
      status: 'confirmed',
      requestId: req.requestId,
      operationId: 'op-tampered-mismatch',
      userMessage: { botId: 'bot', projectId: 'p', conversationId: 'conv-existing-1', messageId: 'm2' },
    };
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.operationId, 'op-2');
  assert.equal(gate.snapshot(thread).status, 'unconfirmed');

  const rejectedOut = gate.resolveUnconfirmed({
    operationId: 'op-2',
    state: 'rejected',
    message: '服务器确认未受理，请重试。',
  });
  assert.equal(rejectedOut.applied, true);
  assert.equal(rejectedOut.clearDraft, false);
  assert.equal(rejectedOut.unlocked, true);
  assert.equal(shouldClearDraftOnCommit(draftR2, rejectedOut), false);
  assert.equal(gate.snapshot(thread).status, 'rejected');

  // Retry draftR2 now succeeds with fresh operationId='op-3'
  await gate.submit(thread, draftR2, async (req) => {
    sent.push(req);
    return {
      status: 'confirmed',
      requestId: req.requestId,
      operationId: req.operationId,
      resourceId: 'msg-102',
      revision: 'rev-3',
      userMessage: { botId: 'bot', projectId: 'p', conversationId: 'conv-existing-1', messageId: 'msg-102' },
    };
  });
  assert.equal(sent.length, 3);
  assert.equal(sent[2]?.operationId, 'op-3');
  assert.equal(gate.snapshot(thread).status, 'confirmed');

  // Static invariant: submission.ts must contain zero timer-based auto-unlocks
  const submissionSrc = fs.readFileSync(
    fileURLToPath(new URL('../submission.ts', import.meta.url)),
    'utf8',
  );
  assert.doesNotMatch(submissionSrc, /\b(?:setTimeout|setInterval)\b/);
});

test('F5: suggestion draft helpers guard non-empty drafts and support non-destructive append vs explicit replace', () => {
  assert.equal(needsSuggestionOverwriteConfirmation(undefined), false);
  assert.equal(needsSuggestionOverwriteConfirmation(''), false);
  assert.equal(needsSuggestionOverwriteConfirmation('   \n\t  '), false);
  assert.equal(needsSuggestionOverwriteConfirmation('已有未发送草稿'), true);

  assert.equal(
    applySuggestionToDraftText('已有未发送草稿', '请核查这份资料。', 'append'),
    '已有未发送草稿\n请核查这份资料。',
  );
  assert.equal(
    applySuggestionToDraftText('已有草稿\n', '请核查这份资料。', 'append'),
    '已有草稿\n请核查这份资料。',
  );
  assert.equal(
    applySuggestionToDraftText('已有未发送草稿', '请核查这份资料。', 'replace'),
    '请核查这份资料。',
  );
  assert.equal(
    applySuggestionToDraftText('   ', '请核查这份资料。', 'append'),
    '请核查这份资料。',
  );
});

test('F6: describeExecutionChannel separates configured model from offline-stub and labels offline runs honestly as 离线模拟', () => {
  const offline = describeExecutionChannel({
    configuredModelId: 'gemini-4-neon',
    configuredModelLabel: 'gemini-4-neon',
    actualChannel: 'offline-stub',
    actualModelVersion: 'offline-stub-v1',
  });
  assert.equal(offline.configuredLabel, 'gemini-4-neon');
  assert.equal(offline.actualChannel, 'offline-stub');
  assert.equal(offline.channelBadge, '离线模拟');
  assert.equal(offline.pickerLabel, '离线模拟');
  assert.equal(offline.isSimulated, true);
  assert.match(offline.summaryText, /配置模型：gemini-4-neon/);
  assert.match(offline.summaryText, /实际执行通道：离线模拟/);
  assert.match(offline.summaryText, /未调用真实模型/);

  const byok = describeExecutionChannel({
    configuredModelId: 'gemini-4-neon',
    actualChannel: 'byok',
  });
  assert.equal(byok.channelBadge, '企业 BYOK');
  assert.equal(byok.isSimulated, false);
  assert.equal(byok.pickerLabel, 'gemini-4-neon');

  const n1x = describeExecutionChannel({
    configuredModelId: 'qwen-32b',
    actualChannel: 'n1x_vllm',
  });
  assert.equal(n1x.channelBadge, 'N1X 私有模型');
  assert.equal(n1x.isSimulated, false);

  const byos = describeExecutionChannel({
    configuredModelId: 'gemini-4-neon',
    actualChannel: 'byos_internal_self_use',
  });
  assert.equal(byos.channelBadge, '内部自用订阅');
  assert.equal(byos.isSimulated, false);

  const unknown = describeExecutionChannel({
    configuredModelId: 'gemini-4-neon',
    actualChannel: 'unknown',
  });
  assert.equal(unknown.channelBadge, '通道待核实');
  assert.equal(unknown.pickerLabel, '通道待核实');
});

test('B-03: messageAccessibleName generates unambiguous ordinal labels per role and speaker', () => {
  assert.equal(messageAccessibleName('user', 1, '你'), '首轮用户消息');
  assert.equal(messageAccessibleName('user', 2, '你'), '第 2 轮用户消息');
  assert.equal(messageAccessibleName('assistant', 1, '研究员'), '研究员首轮回复');
  assert.equal(messageAccessibleName('assistant', 2, '研究员'), '研究员第 2 轮回复');
  assert.equal(messageAccessibleName('assistant', 3, '幕僚长'), '幕僚长第 3 轮回复');
  assert.equal(messageAccessibleName('system', 0, ''), '系统');
});

test('2A: personal space draft destination key stays isolated from project space destinations', () => {
  const personalDraft: ChatDestination = {
    draftId: 'draft_personal',
    botId: 'bot_researcher',
    space: { kind: 'personal', label: '个人空间' },
  };
  const opcorbitDraft: ChatDestination = {
    draftId: 'draft_opcorbit',
    botId: 'bot_researcher',
    space: { kind: 'project', projectId: 'wb30-opcorbit', label: 'OpcOrbit' },
  };
  const buycnDraft: ChatDestination = {
    draftId: 'draft_buycn',
    botId: 'bot_researcher',
    space: { kind: 'project', projectId: 'wb30-buycn', label: 'BuyCN' },
  };
  assert.notEqual(chatDestinationKey(personalDraft), chatDestinationKey(opcorbitDraft));
  assert.notEqual(chatDestinationKey(personalDraft), chatDestinationKey(buycnDraft));
  assert.notEqual(chatDestinationKey(opcorbitDraft), chatDestinationKey(buycnDraft));
});
