import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MessageStreamView } from '../components/MessageStreamView';
import { Plane1CockpitShell } from '../components/Plane1CockpitShell';
import type { CockpitAdapter, Ip01CockpitActions } from '../types';
import { QueuedComposer } from '../components/QueuedComposer';

const marker = 'IP01_T3_UI_PRIVATE_MARKER';
const sourceScope = { projectId: 'project', botId: 'bot', conversationId: 'conversation' };
const source = { ...sourceScope, messageId: 'original' };
const messages = [
  { id: 'original', role: 'user' as const, senderName: '我', timestamp: '12:00', content: '请整理本周清单' },
  { id: 'result', role: 'assistant' as const, senderName: '助手', timestamp: '12:01', content: '已收到' },
];

describe('IP01 Step 03 cockpit', () => {
  it('AC21–24 independently saves while a turn runs and drains only the existing FIFO item', async () => {
    const onSendMessage = vi.fn();
    const onQueueChange = vi.fn();
    const onSaveDraft = vi.fn().mockResolvedValue(undefined);
    const props = { onSendMessage, onQueueChange, onSaveDraft };
    const view = render(<QueuedComposer {...props} isTurnRunning />);
    const input = screen.getByRole('textbox', { name: '对话输入框' });
    fireEvent.change(input, { target: { value: '正常排队消息' } });
    fireEvent.click(screen.getByRole('button', { name: '加入排队' }));
    fireEvent.change(input, { target: { value: `  ${marker}\n` } });
    fireEvent.click(screen.getByRole('button', { name: '另存草稿' }));
    await waitFor(() => expect(input).toHaveValue(''));
    expect(onSaveDraft).toHaveBeenCalledExactlyOnceWith({ text: `  ${marker}\n` });
    expect(screen.getByTestId('queued-turns-list')).not.toHaveTextContent(marker);
    expect(onSendMessage).not.toHaveBeenCalled();

    view.rerender(<QueuedComposer {...props} isTurnRunning={false} />);
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledExactlyOnceWith({
      text: '正常排队消息', attachments: [], mentions: [],
    }));
    expect(JSON.stringify(onQueueChange.mock.calls)).not.toContain(marker);
  });

  it('keeps failed private save text for retry and blocks sending during persistence', async () => {
    let fail!: (error: Error) => void;
    const onSaveDraft = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce(undefined);
    const onSendMessage = vi.fn();
    render(<QueuedComposer isTurnRunning={false} onSendMessage={onSendMessage} onSaveDraft={onSaveDraft} />);
    const input = screen.getByRole('textbox', { name: '对话输入框' });
    fireEvent.change(input, { target: { value: marker } });
    fireEvent.click(screen.getByRole('button', { name: '另存草稿' }));
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    fail(new Error(marker));
    expect(await screen.findByRole('alert')).toHaveTextContent('草稿保存失败');
    expect(screen.getByRole('alert')).not.toHaveTextContent(marker);
    expect(input).toHaveValue(marker);
    expect(onSendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '另存草稿' }));
    await waitFor(() => expect(input).toHaveValue(''));
    expect(onSaveDraft).toHaveBeenCalledTimes(2);
  });

  it('keeps completion edits out of pending private persistence', async () => {
    let finish!: () => void;
    const onSaveDraft = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<QueuedComposer isTurnRunning={false} onSendMessage={vi.fn()} onSaveDraft={onSaveDraft}
      mentionFiles={[{ path: 'notes.md' }]} />);
    const input = screen.getByRole('textbox', { name: '对话输入框' });
    fireEvent.change(input, { target: { value: '@notes', selectionStart: 6 } });
    const suggestion = screen.getByRole('option', { name: '@notes.md' });
    fireEvent.click(screen.getByRole('button', { name: '另存草稿' }));
    fireEvent.mouseDown(suggestion);
    expect(input).toHaveValue('@notes');
    expect(onSaveDraft).toHaveBeenCalledExactlyOnceWith({ text: '@notes' });
    finish();
    await waitFor(() => expect(input).toHaveValue(''));
  });

  it('AC06 focuses the exact referenced message and delegates a different conversation to the host', () => {
    const onOpenSource = vi.fn();
    const localLinks = new Map([['result', source]]);
    const view = render(<MessageStreamView messages={messages} activeSourceScope={sourceScope}
      sourceLinksByMessageId={localLinks} onOpenSource={onOpenSource} />);
    const original = screen.getByTestId('message-original');
    const scroll = vi.fn();
    original.scrollIntoView = scroll;
    fireEvent.click(screen.getByRole('button', { name: '定位原话' }));
    expect(original).toHaveFocus();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(onOpenSource).not.toHaveBeenCalled();

    const remote = { ...source, conversationId: 'another' };
    view.rerender(<MessageStreamView messages={messages} activeSourceScope={sourceScope}
      sourceLinksByMessageId={new Map([['result', remote]])} onOpenSource={onOpenSource}
      sourceTarget={remote} />);
    fireEvent.click(screen.getByRole('button', { name: '定位原话' }));
    expect(onOpenSource).toHaveBeenCalledExactlyOnceWith(remote);
    expect(scroll).toHaveBeenCalledTimes(1);

    const remoteScope = { ...sourceScope, conversationId: remote.conversationId };
    view.rerender(<MessageStreamView messages={[]} activeSourceScope={remoteScope} sourceTarget={remote} />);
    expect(scroll).toHaveBeenCalledTimes(1);
    const remoteMessages = [{ ...messages[0]!, content: '另一会话中的原话' }];
    view.rerender(<MessageStreamView messages={remoteMessages} activeSourceScope={remoteScope} sourceTarget={remote} />);
    const remoteOriginal = screen.getByTestId('message-original');
    expect(remoteOriginal).not.toBe(original);
    expect(remoteOriginal).toHaveTextContent('另一会话中的原话');
    expect(remoteOriginal).toHaveFocus();
  });

  it('routes original message links, assigned seats and late output from the shared Shell', async () => {
    const assignment = { botId: 'bot', reportId: 'synthetic-report', version: 1,
      originalRef: 'artifact', sha256: 'a'.repeat(64), t4DecisionId: 'decision', seatId: 'RV1' as const };
    const lateOutput = vi.fn().mockResolvedValue([{ seq: 4, chunk: '归档测试输出' }]);
    const report = vi.fn().mockResolvedValue({ status: 'collecting', activeSeat: 'RV1', ownReceipt: null });
    const actions: Ip01CockpitActions = {
      onSaveDraft: vi.fn(), listDrafts: vi.fn().mockResolvedValue([]), editDraft: vi.fn(), approveDraft: vi.fn(),
      openSource: vi.fn(), recordWork: vi.fn(), submitFormal: vi.fn(), submitDraftWork: vi.fn(),
      listFormal: vi.fn().mockResolvedValue([{ operationId: 'dispatch', phase: 'stopped' }]),
      viewFormal: vi.fn().mockResolvedValue({ operationId: 'dispatch', phase: 'stopped' }),
      stopFormal: vi.fn(), lateOutput,
      listReports: vi.fn().mockResolvedValue({ canManage: false, reports: [assignment] }),
      today: vi.fn().mockResolvedValue([]), report, adoptReport: vi.fn(), prepareReport: vi.fn(),
    };
    const adapter: CockpitAdapter = {
      ip01Actions: actions, onSelectBot: vi.fn(), onSelectWorktree: vi.fn(), onCreateWorktreeSession: vi.fn(),
      onSendMessage: vi.fn(), onAbortActiveTurn: vi.fn(), onSubmitDecision: vi.fn(), onSendDiffAnnotations: vi.fn(),
    };
    const remoteSource = { ...source, conversationId: 'previous-conversation' };
    render(<Plane1CockpitShell adapter={adapter} executionMode="byos_internal_self_use"
      ip01={{ state: 'ready', reason: null, bootGeneration: 1, channels: ['offline-stub'], notice: '内部告知' }}
      activeSourceScope={sourceScope} sourceLinksByMessageId={[[messages[1]!.id, remoteSource]]}
      bots={[{ id: 'bot', name: '测试 Bot', status: 'idle', pendingNeedsYouCount: 0 }]} activeBotId="bot"
      worktrees={[]} activeWorktreeId={null} quotas={[]} messages={messages} decisions={[]} isTurnRunning={false} />);
    const disclosure = screen.getByText('草稿、交办与今日核对').parentElement as HTMLDetailsElement;
    disclosure.open = true;
    fireEvent.click(screen.getByRole('button', { name: '定位原话' }));
    expect(actions.openSource).toHaveBeenCalledExactlyOnceWith(remoteSource);
    fireEvent.click(await screen.findByRole('button', { name: '查证迟到输出' }));
    expect(await screen.findByText('归档测试输出')).toBeVisible();
    expect(lateOutput).toHaveBeenCalledExactlyOnceWith('dispatch');

    await screen.findByRole('option', { name: 'synthetic-report v1 · RV1' });
    fireEvent.change(screen.getByLabelText('报告版本'), { target: { value: 'synthetic-report:1' } });
    fireEvent.click(screen.getByRole('button', { name: '读取RV1 席位' }));
    fireEvent.change(await screen.findByLabelText('审阅结论'), { target: { value: 'p0_block' } });
    fireEvent.change(screen.getByLabelText('审阅意见'), { target: { value: '发现阻断项' } });
    expect(screen.getByRole('button', { name: '封存提交' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '添加问题' }));
    fireEvent.change(screen.getByLabelText('问题说明'), { target: { value: '原件缺证' } });
    fireEvent.click(screen.getByRole('button', { name: '封存提交' }));
    await waitFor(() => expect(report).toHaveBeenCalledWith({
      action: 'submit', binding: assignment, seatId: 'RV1',
      opinion: { verdict: 'p0_block', rationale: '发现阻断项',
        findings: [{ findingId: 'finding_1', severity: 'P0', summary: '原件缺证', evidenceRef: null }] },
    }));
  });

});
