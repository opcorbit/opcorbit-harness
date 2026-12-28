import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BYOS_INTERNAL_SELF_USE_NOTICE } from '../constants';
import { BlindReviewCompareView } from '../components/BlindReviewCompareView';
import { CommandPalette } from '../components/CommandPalette';
import { DiffReviewDrawerTab } from '../components/DiffReviewDrawerTab';
import { Plane1CockpitShell } from '../components/Plane1CockpitShell';
import { QuotaTrafficLightBar } from '../components/QuotaTrafficLightBar';
import { TerminalDrawerTab } from '../components/TerminalDrawerTab';
import type {
  CockpitAdapter,
  DecisionSubmitResult,
  DiffFileItem,
  NeedsYouDecisionItem,
  PersistentBotItem,
  QuotaBucketItem,
  WorktreeItem,
} from '../types';

function makeAdapter(overrides: Partial<CockpitAdapter> = {}): CockpitAdapter {
  return {
    onSelectBot: vi.fn(),
    onSelectWorktree: vi.fn(),
    onCreateWorktreeSession: vi.fn(),
    onWorktreeAction: vi.fn(),
    onSelectSession: vi.fn(),
    onSwitchEngineSelection: vi.fn(),
    onRequestExecutionModeChange: vi.fn(),
    onSendMessage: vi.fn(),
    onAbortActiveTurn: vi.fn(),
    onSubmitDecision: vi.fn(async (): Promise<DecisionSubmitResult> => ({
      ok: true,
      state: 'approved_persisted',
      receipt: {
        receiptId: 'rcpt_srv_ok_1',
        persistedAt: '2026-12-28T13:00:00Z',
        serverVerified: true,
      },
    })),
    onSessionRevoked: vi.fn(),
    onSendDiffAnnotations: vi.fn(),
    onTerminalInput: vi.fn(),
    onTerminalClear: vi.fn(),
    onBrowserConfirmIrreversible: vi.fn(),
    ...overrides,
  };
}

const TEST_BOTS: PersistentBotItem[] = [
  { id: 'b1', slotIndex: 1, name: '主控 Bot', status: 'running', pendingNeedsYouCount: 1, ownsSingleActiveSlot: true },
  { id: 'b2', slotIndex: 2, name: '代码评审 Bot', status: 'waiting_human', pendingNeedsYouCount: 2 },
  { id: 'b3', slotIndex: 3, name: '验证测试 Bot', status: 'idle', pendingNeedsYouCount: 0 },
  { id: 'b4', slotIndex: 4, name: '文档发布 Bot', status: 'idle', pendingNeedsYouCount: 0 },
  { id: 'b5', slotIndex: 5, name: '值守巡检 Bot', status: 'error', pendingNeedsYouCount: 1 },
];

const TEST_WORKTREES: WorktreeItem[] = [
  {
    id: 'wt-1',
    repoId: 'repo-core',
    repoName: 'opcorbit-harness',
    branch: 'feat/w1-e-cockpit-ui',
    pathLabel: 'worktrees/w1-e-cockpit-ui',
    dirtyFilesCount: 3,
  },
  {
    id: 'wt-2',
    repoId: 'repo-core',
    repoName: 'opcorbit-harness',
    branch: 'feat/w1-a-byos-drivers',
    pathLabel: 'worktrees/w1-a-byos-drivers',
    dirtyFilesCount: 0,
  },
];

const TEST_DIFF_FILES: DiffFileItem[] = [
  {
    filePath: 'src/control-plane/revoke.ts',
    status: 'modified',
    additions: 2,
    deletions: 1,
    hunks: [
      {
        header: '@@ -10,3 +10,4 @@',
        lines: [
          { type: 'context', oldLineNumber: 10, newLineNumber: 10, content: 'export function revokeEpoch() {' },
          { type: 'del', oldLineNumber: 11, newLineNumber: null, content: '  return false;' },
          { type: 'add', oldLineNumber: null, newLineNumber: 11, content: '  Atomics.add(shared, 0, 1);' },
          { type: 'add', oldLineNumber: null, newLineNumber: 12, content: '  return true;' },
        ],
      },
    ],
  },
];

const TEST_QUOTAS: QuotaBucketItem[] = [
  { channel: 'agy_gemini', label: 'agy Gemini', usedPercent: 42 },
  { channel: 'agy_3p_serial', label: '3p 串行槽', usedPercent: 81, serialSlotBusy: true, serialSlotHolder: 'b1' },
  { channel: 'codex', label: 'codex', usedPercent: 93 },
  { channel: 'grok', label: 'grok', usedPercent: 18 },
];

describe('DiffReviewDrawerTab — line-level annotations and worker dispatch', () => {
  it('collects per-line annotations and sends structured payload back to Worker', async () => {
    const onSend = vi.fn();
    render(
      <DiffReviewDrawerTab
        files={TEST_DIFF_FILES}
        onSendDiffAnnotations={onSend}
      />,
    );

    fireEvent.click(screen.getByTestId('diff-annotate-btn-new-11'));
    const input = screen.getByTestId('diff-annotation-input');
    fireEvent.change(input, { target: { value: '请补充 Atomics.notify 唤醒等待线程' } });
    fireEvent.click(screen.getByTestId('diff-annotation-save-btn'));

    expect(screen.getByText(/请补充 Atomics.notify/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('send-diff-annotations-btn'));

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    const sent = onSend.mock.calls[0]?.[0];
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      filePath: 'src/control-plane/revoke.ts',
      side: 'new',
      lineNumber: 11,
      comment: '请补充 Atomics.notify 唤醒等待线程',
      sentToWorker: true,
    });
    expect(screen.getByTestId('diff-annotations-sent-notice')).toHaveTextContent('1 条行级批注');
  });
});

describe('BlindReviewCompareView — side-by-side seats, divergence & sha8 parity', () => {
  it('renders seats, divergence points, and flags sha8 mismatch', () => {
    render(
      <BlindReviewCompareView
        review={{
          reviewId: 'rev-1',
          title: 'W1-E 盲审对照',
          dossierSha8: 'a1b2c3d4',
          createdAt: '2026-12-28T13:10:00Z',
          seats: [
            {
              seatId: 'seat-a',
              label: 'Seat A',
              engineLabel: 'agy · xhigh',
              verdict: 'pass',
              summary: '四态流转与边界清晰',
              findings: [{ severity: 'P2', text: '可补充虚拟滚动适配' }],
              sha8: 'a1b2c3d4',
              latencyMs: 1200,
            },
            {
              seatId: 'seat-b',
              label: 'Seat B',
              engineLabel: 'codex · ultra',
              verdict: 'block',
              summary: '检测到 Dossier 摘要失配',
              findings: [{ severity: 'P0', text: '输入材料 sha8 不一致' }],
              sha8: 'deadbeef',
              latencyMs: 1850,
            },
          ],
          divergencePoints: ['Seat A 判通过，Seat B 因 sha8 失配判阻断'],
          conclusion: '重跑 Seat B 后再裁决',
        }}
      />,
    );

    expect(screen.getByTestId('blind-review-seat-seat-a')).toHaveAttribute('data-sha-match', 'true');
    expect(screen.getByTestId('blind-review-seat-seat-b')).toHaveAttribute('data-sha-match', 'false');
    expect(screen.getByTestId('seat-sha8-seat-b')).toHaveTextContent('失配');
    expect(screen.getByTestId('blind-review-divergences-rev-1')).toHaveTextContent('分歧点 (1)');
    expect(screen.getByTestId('blind-review-footnote-rev-1')).toHaveTextContent('a1b2c3d4');
  });
});

describe('QuotaTrafficLightBar — 3-state alerts & single-active ownership', () => {
  it('renders green/amber/red traffic-light states for all 4 channels and single-active owner', () => {
    render(
      <QuotaTrafficLightBar
        quotas={TEST_QUOTAS}
        singleActiveOwnership={{
          active: true,
          ownerBotId: 'b1',
          ownerBotName: '主控 Bot',
          runId: 'run-77',
        }}
      />,
    );

    expect(screen.getByTestId('quota-item-agy_gemini')).toHaveAttribute('data-level', 'green');
    expect(screen.getByTestId('quota-item-agy_3p_serial')).toHaveAttribute('data-level', 'amber');
    expect(screen.getByTestId('quota-item-agy_3p_serial')).toHaveTextContent('81%·忙');
    expect(screen.getByTestId('quota-item-codex')).toHaveAttribute('data-level', 'red');
    expect(screen.getByTestId('quota-item-grok')).toHaveAttribute('data-level', 'green');
    expect(screen.getByTestId('single-active-ownership-tag')).toHaveTextContent('单活归属: 主控 Bot');
  });

  it('P1-5 regression: adapter.status can ONLY escalate alerts and can NEVER paint >=90% or >=+15pp velocity buckets green', () => {
    render(
      <QuotaTrafficLightBar
        quotas={[
          {
            channel: 'agy_gemini',
            label: 'Gemini',
            usedPercent: 92,
            status: 'green', // Attempted green override MUST be ignored
          },
          {
            channel: 'codex',
            label: 'Codex',
            usedPercent: 40,
            velocityExcessPp: 18,
            status: 'green', // Velocity >= +15pp MUST stay red
          },
          {
            channel: 'grok',
            label: 'Grok',
            usedPercent: 30,
            status: 'amber', // Escalation from green -> amber IS permitted
          },
        ]}
      />,
    );

    expect(screen.getByTestId('quota-item-agy_gemini')).toHaveAttribute('data-level', 'red');
    expect(screen.getByTestId('quota-item-codex')).toHaveAttribute('data-level', 'red');
    expect(screen.getByTestId('quota-item-grok')).toHaveAttribute('data-level', 'amber');
  });
});

describe('CommandPalette — search filtering & execution', () => {
  it('filters bots, worktrees, sessions, and commands and runs selected action', () => {
    const onSelectBot = vi.fn();
    const onSelectWorktree = vi.fn();
    const onSelectSession = vi.fn();
    const onRunCmd = vi.fn();
    const onClose = vi.fn();

    render(
      <CommandPalette
        open={true}
        platform="mac"
        bots={TEST_BOTS}
        worktrees={TEST_WORKTREES}
        sessions={[{ id: 's-1', title: '核验 C01 撤权延迟', botId: 'b1', updatedAt: '13:00' }]}
        commands={[{ id: 'cmd-1', label: '切换右侧 Diff', onRun: onRunCmd }]}
        onSelectBot={onSelectBot}
        onSelectWorktree={onSelectWorktree}
        onSelectSession={onSelectSession}
        onClose={onClose}
      />,
    );

    const input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: 'w1-a-byos' } });
    expect(screen.getByTestId('palette-item-wt:wt-2')).toBeInTheDocument();
    expect(screen.queryByTestId('palette-item-bot:b1')).not.toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelectWorktree).toHaveBeenCalledWith('wt-2');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('TerminalDrawerTab — @xterm/xterm adapter & built-in fallback', () => {
  it('mounts optional xtermAdapter and writes incremental chunks without duplication', () => {
    const write = vi.fn();
    const clear = vi.fn();
    const dispose = vi.fn();
    const captured: { onData?: (data: string) => void } = {};

    const xtermAdapter = {
      mount: vi.fn((_el: HTMLElement, cbs: { onData: (d: string) => void }) => {
        captured.onData = cbs.onData;
        return { write, clear, focus: vi.fn(), dispose };
      }),
    };
    const onTerminalInput = vi.fn();

    const { rerender, unmount } = render(
      <TerminalDrawerTab
        chunks={[{ id: 'c1', stream: 'stdout', text: 'line-1\n' }]}
        xtermAdapter={xtermAdapter}
        onTerminalInput={onTerminalInput}
      />,
    );

    expect(xtermAdapter.mount).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith('line-1\n');

    rerender(
      <TerminalDrawerTab
        chunks={[
          { id: 'c1', stream: 'stdout', text: 'line-1\n' },
          { id: 'c2', stream: 'stdout', text: 'line-2\n' },
        ]}
        xtermAdapter={xtermAdapter}
        onTerminalInput={onTerminalInput}
      />,
    );

    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith('line-2\n');

    captured.onData?.('pnpm test\n');
    expect(onTerminalInput).toHaveBeenCalledWith('pnpm test\n');

    unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe('Plane1CockpitShell — 3-zone layout, BYOS banner persistence, 4-tab drawer & scroll preservation', () => {
  it('keeps BYOS 54-char banner visible in focus mode, preserves center scrollTop on drawer toggle, switches 4 drawer tabs, and clamps left sidebar 205-260px', () => {
    const adapter = makeAdapter();
    const decisions: NeedsYouDecisionItem[] = [
      {
        id: 'd-b1',
        botId: 'b1',
        botName: '主控 Bot',
        title: '放行主控变更',
        summary: '确认后落库',
        mode: 'single',
        riskLevel: 'medium',
        state: 'read',
        options: [{ id: 'ok', label: '同意' }],
        createdAt: '2026-12-28T13:00:00Z',
      },
      {
        id: 'd-b2',
        botId: 'b2',
        botName: '代码评审 Bot',
        title: '批准 PR 合并门禁',
        summary: '四席盲审全过',
        mode: 'single',
        riskLevel: 'low',
        state: 'read',
        options: [{ id: 'merge', label: '确认合并' }],
        createdAt: '2026-12-28T13:05:00Z',
      },
    ];

    render(
      <Plane1CockpitShell
        adapter={adapter}
        executionMode="byos_internal_self_use"
        platform="mac"
        bots={TEST_BOTS}
        activeBotId="b1"
        worktrees={TEST_WORKTREES}
        activeWorktreeId="wt-1"
        quotas={TEST_QUOTAS}
        singleActiveOwnership={{ active: true, ownerBotId: 'b1', ownerBotName: '主控 Bot' }}
        engines={[
          {
            id: 'agy',
            label: 'agy',
            available: true,
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high', 'xhigh'] }],
          },
          {
            id: 'codex',
            label: 'codex',
            available: true,
            models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['max', 'ultra'] }],
          },
        ]}
        engineSelection={{ engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' }}
        messages={[
          {
            id: 'm1',
            role: 'assistant',
            senderName: '主控 Bot',
            timestamp: '13:00',
            content: '已完成依赖分析与边界核验。',
          },
        ]}
        decisions={decisions}
        isTurnRunning={false}
        diffFiles={TEST_DIFF_FILES}
        terminalChunks={[{ id: 't1', stream: 'stdout', text: '$ pnpm test\nPASS' }]}
        browserOps={{
          currentUrl: 'https://example.com/checkout',
          status: 'awaiting_confirmation',
          screenshotUrl: 'data:image/png;base64,iVBORw0KGgo=',
          screenshotCapturedAt: '13:01:00',
          actionTrace: [{ id: 'a1', timestamp: '13:00:58', kind: 'click', target: '#submit', status: 'blocked' }],
          pendingIrreversibleAction: {
            actionId: 'act-pay',
            title: '提交生产发布按钮',
            targetUrl: 'https://example.com/checkout',
            actionSummary: '点击后将触发正式发布流水线',
            riskNote: '发布后不可自动撤回',
          },
        }}
      />,
    );

    // 1. BYOS 54-char banner is present verbatim
    expect(screen.getByTestId('byos-boundary-notice-text')).toHaveTextContent(
      BYOS_INTERNAL_SELF_USE_NOTICE,
    );
    expect(BYOS_INTERNAL_SELF_USE_NOTICE.length).toBe(54);

    // 2. Left sidebar resizer clamps strictly to 205..260px
    const resizer = screen.getByTestId('left-sidebar-resizer');
    const sidebar = screen.getByTestId('left-rail-sidebar');
    for (let i = 0; i < 10; i += 1) {
      fireEvent.keyDown(resizer, { key: 'ArrowLeft' });
    }
    expect(sidebar).toHaveStyle({ width: '205px' });
    for (let i = 0; i < 20; i += 1) {
      fireEvent.keyDown(resizer, { key: 'ArrowRight' });
    }
    expect(sidebar).toHaveStyle({ width: '260px' });

    // 3. Right drawer is collapsed by default; opening & switching all 4 tabs preserves center scrollTop!
    expect(screen.queryByTestId('right-context-drawer')).not.toBeInTheDocument();
    const scrollEl = screen.getByTestId('center-scroll-container');
    scrollEl.scrollTop = 1450;

    fireEvent.click(screen.getByTestId('header-toggle-diff-btn'));
    expect(screen.getByTestId('diff-review-drawer-tab')).toBeInTheDocument();
    expect(screen.getByTestId('center-scroll-container')).toBe(scrollEl);
    expect(scrollEl.scrollTop).toBe(1450);

    fireEvent.click(screen.getByTestId('right-drawer-tab-terminal'));
    expect(screen.getByTestId('terminal-drawer-tab')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('right-drawer-tab-browser'));
    expect(screen.getByTestId('browser-ops-drawer-tab')).toBeInTheDocument();
    expect(screen.getByTestId('browser-irreversible-gate')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('browser-irreversible-reject-btn'));
    expect(adapter.onBrowserConfirmIrreversible).toHaveBeenCalledWith('act-pay', false);

    fireEvent.click(screen.getByTestId('right-drawer-tab-needs_you'));
    expect(screen.getByTestId('global-needs-you-queue-tab')).toBeInTheDocument();
    expect(screen.getByText('批准 PR 合并门禁')).toBeInTheDocument();
    expect(scrollEl.scrollTop).toBe(1450);

    // 4. Focus mode hides left & right panes while BYOS boundary banner stays visible!
    fireEvent.click(screen.getByTestId('toggle-focus-mode-btn'));
    expect(screen.queryByTestId('left-rail-sidebar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('right-context-drawer')).not.toBeInTheDocument();
    expect(screen.getByTestId('byos-boundary-banner')).toBeInTheDocument();
    expect(screen.getByTestId('byos-boundary-notice-text')).toHaveTextContent(
      BYOS_INTERNAL_SELF_USE_NOTICE,
    );
  });

  it('wires engine/model/effort switcher, collapsible tool calls with code copy & error fold, worktree actions, and full shell shortcuts', async () => {
    let clock = 10000;
    const onCopyText = vi.fn();
    const adapter = makeAdapter({ onCopyText });

    render(
      <Plane1CockpitShell
        adapter={adapter}
        executionMode="byok"
        platform="mac"
        now={() => clock}
        bots={TEST_BOTS}
        activeBotId="b1"
        worktrees={TEST_WORKTREES}
        activeWorktreeId="wt-1"
        quotas={TEST_QUOTAS}
        engines={[
          {
            id: 'agy',
            label: 'agy',
            available: true,
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high', 'xhigh'] }],
          },
          {
            id: 'codex',
            label: 'codex',
            available: true,
            models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['max', 'ultra'] }],
          },
        ]}
        engineSelection={{ engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' }}
        messages={[
          {
            id: 'm-tool',
            role: 'assistant',
            senderName: '主控 Bot',
            timestamp: '13:05',
            content: '已运行工具校验。',
            toolCalls: [
              {
                id: 'tc-1',
                toolName: 'vitest',
                summary: '运行回归单测',
                status: 'failed',
                durationMs: 420,
                language: 'bash',
                outputText: 'FAIL src/policy.test.ts',
                errorMessage: 'AssertionError: expected 401',
              },
            ],
          },
        ]}
        decisions={[]}
        isTurnRunning={true}
        diffFiles={TEST_DIFF_FILES}
      />,
    );

    // 1. Live engine switch triggers adapter.onSwitchEngineSelection
    fireEvent.change(screen.getByLabelText('选择执行引擎'), {
      target: { value: 'codex' },
    });
    expect(adapter.onSwitchEngineSelection).toHaveBeenCalledWith({
      engine: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'max',
    });

    // 2. Failed tool call starts expanded with copy code & error folding toggle
    expect(screen.getByText('AssertionError: expected 401')).toBeInTheDocument();
    fireEvent.click(screen.getByText('折叠错误'));
    expect(screen.queryByText('AssertionError: expected 401')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tool-copy-tc-1'));
    await waitFor(() => {
      expect(onCopyText).toHaveBeenCalledWith('FAIL src/policy.test.ts');
      expect(screen.getByTestId('tool-copy-tc-1')).toHaveTextContent('已复制');
    });

    // 3. Worktree dirty count and hover/focus row action button
    expect(screen.getByTestId('worktree-dirty-wt-1')).toHaveTextContent('3M');
    fireEvent.click(screen.getByLabelText('查看 feat/w1-e-cockpit-ui Diff'));
    expect(adapter.onWorktreeAction).toHaveBeenCalledWith('diff', 'wt-1');
    expect(screen.getByTestId('diff-review-drawer-tab')).toBeInTheDocument();

    // 4. Keyboard shortcuts directly in shell: Cmd+2 switches Bot, Cmd+N creates worktree, Cmd+K opens palette, Esc closes palette without aborting, double Esc aborts active turn
    fireEvent.keyDown(window, { key: '2', metaKey: true });
    expect(adapter.onSelectBot).toHaveBeenCalledWith('b2');

    fireEvent.keyDown(window, { key: 'n', metaKey: true });
    expect(adapter.onCreateWorktreeSession).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();

    // Esc closes palette (must NOT trigger turn abort)
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(adapter.onAbortActiveTurn).not.toHaveBeenCalled();

    // P1-5: Next Esc closes the open right Diff drawer first (must NOT arm or trigger turn abort!)
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('diff-review-drawer-tab')).not.toBeInTheDocument();
    expect(adapter.onAbortActiveTurn).not.toHaveBeenCalled();

    // Double Esc within 600ms after drawer & palette are closed aborts running turn
    clock += 200;
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(adapter.onAbortActiveTurn).not.toHaveBeenCalled();
    clock += 250;
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(adapter.onAbortActiveTurn).toHaveBeenCalledTimes(1);
  });
});
