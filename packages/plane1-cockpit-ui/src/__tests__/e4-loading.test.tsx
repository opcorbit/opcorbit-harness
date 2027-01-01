import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MessageStreamView } from '../components/MessageStreamView';
import { QueuedComposer } from '../components/QueuedComposer';
import { useCockpitShortcuts } from '../shortcuts';
import type { CockpitMessage } from '../types';

function stream(streaming: boolean, running: boolean) {
  const message: CockpitMessage = {
    id: 'reply', senderName: '助手', role: 'assistant', timestamp: '12:00', content: '核对记录', streaming,
    toolCalls: [{ id: 'read', toolName: '读取', status: running ? 'running' : 'succeeded' }],
  };
  return <MessageStreamView messages={[message]} />;
}

const sizes = (root: Element) =>
  Array.from(root.querySelectorAll('svg.e4-root'), svg => Number(svg.getAttribute('width')));

it('distinguishes streaming, tool activity and idle messages', () => {
  const { container, rerender } = render(stream(true, true));
  expect(sizes(container)).toEqual([18, 16]);
  rerender(stream(true, false));
  expect(sizes(container)).toEqual([18]);
  rerender(stream(false, true));
  expect(sizes(container)).toEqual([16]);
  rerender(stream(false, false));
  expect(sizes(container)).toEqual([]);
});

it('keeps queue submission, FIFO dispatch and keyboard abort independent of the hint', () => {
  const abort = vi.fn();
  const send = vi.fn();
  function Composer({ running }: { running: boolean }) {
    const { escAbortArmed } = useCockpitShortcuts({
      platform: 'mac', paletteOpen: false, isTurnRunning: running,
      onToggleCommandPalette: vi.fn(), onCloseCommandPalette: vi.fn(), onSwitchBotSlot: vi.fn(),
      onCreateWorktreeSession: vi.fn(), onToggleDiffDrawer: vi.fn(), onToggleTerminalDrawer: vi.fn(),
      onToggleNeedsYouDrawer: vi.fn(), onAbortActiveTurn: abort,
    });
    return <QueuedComposer isTurnRunning={running} escAbortArmed={escAbortArmed}
      initialDraft="核对" onSendMessage={send} onAbortActiveTurn={abort} />;
  }
  const { container, rerender } = render(<Composer running />);
  const hint = screen.getByTestId('double-esc-abort-hint');
  const button = screen.getByTestId('composer-submit-btn');
  expect(sizes(hint)).toEqual([16]);
  expect(sizes(button)).toEqual([]);
  expect(button).toBeEnabled();
  fireEvent.click(button);
  expect(screen.getByTestId('queued-turns-list')).toHaveTextContent('核对');
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(hint).toHaveTextContent('再按一次');
  expect(abort).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(abort).toHaveBeenCalledTimes(1);
  rerender(<Composer running={false} />);
  expect(send).toHaveBeenCalledTimes(1);
  expect(sizes(container)).toEqual([]);
  fireEvent.change(screen.getByTestId('composer-textarea'), { target: { value: '下一轮' } });
  fireEvent.click(button);
  expect(send).toHaveBeenCalledTimes(2);
  expect(sizes(container)).toEqual([]);
});

it('keeps four simultaneous masks and all clip references local, including private save', async () => {
  let finish!: () => void;
  const save = new Promise<void>(resolve => { finish = resolve; });
  const { container } = render(<>
    {stream(true, true)}
    <QueuedComposer isTurnRunning initialDraft="草稿" onSendMessage={vi.fn()} onSaveDraft={() => save} />
  </>);
  const button = screen.getByRole('button', { name: '另存草稿' });
  expect(sizes(button)).toEqual([]);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(sizes(button)).toEqual([16]);
  expect(sizes(container)).toEqual([18, 16, 16, 16]);
  const ids = new Set<string>();
  for (const svg of container.querySelectorAll('svg.e4-root')) {
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).not.toHaveAttribute('style');
    expect(svg.querySelector('[style], style')).toBeNull();
    expect(svg.querySelectorAll('mask')).toHaveLength(1);
    expect(svg.querySelectorAll('clipPath')).toHaveLength(2);
    for (const node of svg.querySelectorAll('mask, clipPath')) {
      expect(node.id).toBeTruthy();
      expect(ids.has(node.id)).toBe(false);
      ids.add(node.id);
      const attr = node.localName === 'mask' ? 'mask' : 'clip-path';
      expect(svg.querySelectorAll('[' + attr + '="url(#' + node.id + ')"]')).toHaveLength(1);
    }
  }
  expect(ids.size).toBe(12);
  await act(async () => finish());
  expect(sizes(button)).toEqual([]);
  expect(sizes(container)).toEqual([18, 16, 16]);
});
