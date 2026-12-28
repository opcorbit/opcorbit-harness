export {
  cancelQueuedTurnItem,
  clampLeftSidebarWidth,
  dequeueTurnItem,
  enqueueTurnItem,
  evaluateDecisionSubmitResult,
  evaluateQuotaTrafficLight,
  isHighRiskDecision,
  isValidPersistenceReceipt,
  resolveDecisionVisualState,
  type EvaluatedDecisionSubmission,
} from './stateGuards';

/**
 * Optional zero-blocking integration adapters for Wave 1 lightweight MIT libraries:
 * - `@xterm/xterm` -> TerminalMountAdapter
 * - `shiki` -> SyntaxHighlighterAdapter
 * - `sonner` -> ToastAdapter
 * - `@tanstack/react-virtual` -> VirtualListAdapter
 * - `cmdk` / `react-resizable-panels` -> Host can optionally wrap or bridge without changing core contracts.
 */

export interface TerminalMountHandle {
  write: (data: string) => void;
  clear: () => void;
  focus: () => void;
  dispose: () => void;
}

/**
 * Host adapter for mounting `@xterm/xterm` inside `TerminalDrawerTab`.
 * When omitted, `TerminalDrawerTab` renders an accessible built-in monospace streaming terminal.
 */
export interface TerminalMountAdapter {
  mount: (
    container: HTMLElement,
    callbacks: {
      onData: (data: string) => void;
    },
  ) => TerminalMountHandle;
}

/**
 * Host adapter for `shiki` (e.g., `codeToTokens`) inside `MessageStreamView` / `DiffReviewDrawerTab`.
 * Uses tokenized plain spans instead of raw HTML to eliminate XSS surfaces.
 */
export interface SyntaxTokenSpan {
  text: string;
  color?: string;
}

export interface SyntaxHighlighterAdapter {
  highlightToTokens?: (
    code: string,
    language?: string,
  ) => readonly SyntaxTokenSpan[] | null;
}

/**
 * Host adapter for `sonner` toast notifications.
 */
export interface ToastAdapter {
  info: (message: string) => void;
  success: (message: string) => void;
  warning: (message: string) => void;
  error: (message: string) => void;
}

/**
 * Host adapter for `@tanstack/react-virtual` when rendering very long message streams.
 */
export interface VirtualRange {
  startIndex: number;
  endIndex: number;
}

export interface VirtualListAdapter {
  computeVisibleRange: (params: {
    itemCount: number;
    scrollTop: number;
    viewportHeight: number;
    estimatedItemHeight: number;
  }) => VirtualRange;
}

export interface CockpitIntegrationAdapters {
  terminal?: TerminalMountAdapter;
  syntaxHighlighter?: SyntaxHighlighterAdapter;
  toast?: ToastAdapter;
  virtualList?: VirtualListAdapter;
}
