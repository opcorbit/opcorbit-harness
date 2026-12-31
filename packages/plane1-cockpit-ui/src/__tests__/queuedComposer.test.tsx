import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { QueuedComposer } from '../components/QueuedComposer';

describe('QueuedComposer — in-flight queueing, FIFO dequeue, cancel, triggers & paste', () => {
  it('queues turns while active turn is running, supports cancel, and dequeues FIFO when idle', () => {
    const onSendMessage = vi.fn();

    const { rerender } = render(
      <QueuedComposer
        isTurnRunning={true}
        escAbortArmed={false}
        onSendMessage={onSendMessage}
      />,
    );

    const textarea = screen.getByTestId('composer-textarea');
    expect(screen.getByTestId('double-esc-abort-hint')).toHaveTextContent(
      '连按两次 Esc 中止',
    );

    // Enqueue 3 messages while running
    fireEvent.change(textarea, { target: { value: '第一条排队任务', selectionStart: 7 } });
    fireEvent.click(screen.getByTestId('composer-submit-btn'));

    fireEvent.change(textarea, { target: { value: '第二条取消任务', selectionStart: 7 } });
    fireEvent.click(screen.getByTestId('composer-submit-btn'));

    fireEvent.change(textarea, { target: { value: '第三条排队任务', selectionStart: 7 } });
    fireEvent.click(screen.getByTestId('composer-submit-btn'));

    expect(onSendMessage).not.toHaveBeenCalled();
    expect(screen.getByTestId('queued-turns-list')).toHaveTextContent('排队待发 (3)');

    // Cancel the second item before dequeue
    fireEvent.click(screen.getByTestId('cancel-queued-q-2'));
    expect(screen.getByTestId('queued-turns-list')).toHaveTextContent('排队待发 (2)');
    expect(screen.queryByText('第二条取消任务')).not.toBeInTheDocument();

    // Transition running -> idle: auto-dequeues FIRST remaining item (#1)
    rerender(
      <QueuedComposer
        isTurnRunning={false}
        escAbortArmed={false}
        onSendMessage={onSendMessage}
      />,
    );

    expect(onSendMessage).toHaveBeenCalledTimes(1);
    expect(onSendMessage).toHaveBeenLastCalledWith({
      text: '第一条排队任务',
      attachments: [],
      mentions: [],
    });
    expect(screen.getByTestId('queued-turns-list')).toHaveTextContent('排队待发 (1)');

    // Simulate turn running again, then finishing -> auto-dequeues #3
    rerender(
      <QueuedComposer
        isTurnRunning={true}
        escAbortArmed={true}
        onSendMessage={onSendMessage}
      />,
    );
    expect(screen.getByTestId('double-esc-abort-hint')).toHaveTextContent(
      '再按一次 Esc 立即中止当前轮次',
    );

    rerender(
      <QueuedComposer
        isTurnRunning={false}
        escAbortArmed={false}
        onSendMessage={onSendMessage}
      />,
    );
    expect(onSendMessage).toHaveBeenCalledTimes(2);
    expect(onSendMessage).toHaveBeenLastCalledWith({
      text: '第三条排队任务',
      attachments: [],
      mentions: [],
    });
    expect(screen.queryByTestId('queued-turns-list')).not.toBeInTheDocument();
  });

  it('supports @file mentions, / commands, image screenshot paste preview, and Chinese IME guard', () => {
    const onSendMessage = vi.fn();
    const createUrlSpy = vi.fn(() => 'blob:preview-screenshot-1');
    const revokeUrlSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createUrlSpy,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revokeUrlSpy,
    });

    render(
      <QueuedComposer
        isTurnRunning={false}
        mentionFiles={[
          { path: 'src/policy/guard.ts', detail: '权限交集校验' },
          { path: 'src/control-plane/revoke.ts', detail: 'C01 撤权控制面' },
        ]}
        slashCommands={[
          { command: '/review', label: '发起四席盲审', insertText: '/review ' },
          { command: '/diff', label: '生成当前 Diff 摘要', insertText: '/diff ' },
        ]}
        onSendMessage={onSendMessage}
      />,
    );

    const textarea = screen.getByTestId('composer-textarea') as HTMLTextAreaElement;

    // 1. Slash trigger
    fireEvent.change(textarea, { target: { value: '/rev', selectionStart: 4 } });
    expect(screen.getByTestId('slash-popover')).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('/review ');

    // 2. @file trigger
    const withAt = '/review @rev';
    fireEvent.change(textarea, {
      target: { value: withAt, selectionStart: withAt.length },
    });
    expect(screen.getByTestId('mention-popover')).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('/review @src/control-plane/revoke.ts ');

    // 3. IME composition Enter must NOT submit
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSendMessage).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea);

    // 4. Paste screenshot image -> renders preview & sends attachment
    const pngFile = new File(['png-bytes'], 'capture.png', { type: 'image/png' });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            type: 'image/png',
            getAsFile: () => pngFile,
          },
        ],
        files: [pngFile],
      },
    });
    expect(screen.getByTestId('composer-attachments')).toHaveTextContent('capture.png');

    // 5. Enter submits cleanly with extracted mentions and image attachment
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSendMessage).toHaveBeenCalledTimes(1);
    const payload = onSendMessage.mock.calls[0]?.[0];
    expect(payload.text).toBe('/review @src/control-plane/revoke.ts');
    expect(payload.mentions).toEqual(['src/control-plane/revoke.ts']);
    expect(payload.attachments).toHaveLength(1);
    expect(payload.attachments[0].name).toBe('capture.png');
  });

  it('PR #16 R4 Narrow-Race P1: incrementing resetEpoch immediately clears mounted composer textarea while preserving initialDraft on initial mount', () => {
    const onSendMessage = vi.fn();
    const draftChanges: string[] = [];
    const { rerender } = render(
      <QueuedComposer
        isTurnRunning={false}
        initialDraft="old"
        resetEpoch={0}
        onDraftChange={(text) => draftChanges.push(text)}
        onSendMessage={onSendMessage}
      />,
    );

    const textarea = screen.getByTestId('composer-textarea') as HTMLTextAreaElement;
    // Initial mount with resetEpoch=0 preserves restored initialDraft
    expect(textarea.value).toBe('old');

    // Late stale 401/403 increments resetEpoch -> MUST immediately clear live textarea to ''
    rerender(
      <QueuedComposer
        isTurnRunning={false}
        initialDraft="old"
        resetEpoch={1}
        onDraftChange={(text) => draftChanges.push(text)}
        onSendMessage={onSendMessage}
      />,
    );
    expect(textarea.value).toBe('');
    expect(draftChanges.at(-1)).toBe('');

    // Typing 'x' afterward produces ONLY 'x', NEVER 'oldx'
    fireEvent.change(textarea, { target: { value: 'x', selectionStart: 1 } });
    expect(textarea.value).toBe('x');
    expect(draftChanges.at(-1)).toBe('x');
  });
});
