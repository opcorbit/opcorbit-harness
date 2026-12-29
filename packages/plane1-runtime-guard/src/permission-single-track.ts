import {
  createGuardAuditEvent,
  emitGuardAudit,
  type GuardAuditSink,
} from './types.ts';

export type ControlledPermissionMode =
  | 'read-only'
  | 'workspace-write'
  | 'sandbox-enforced'
  | 'non-interactive';

export type SubprocessPermissionMode =
  | ControlledPermissionMode
  | 'interactive-unmanaged';

export interface SubprocessPermissionModeConfig {
  readonly permissionMode?: SubprocessPermissionMode;
  readonly cliArgs?: readonly string[];
  readonly sandboxed?: boolean;
}

export type OuterApprovalAction =
  | 'wrap_needs_you_card'
  | 'forward_interactive_prompt';

export class PermissionSingleTrackViolationError extends Error {
  readonly code = 'ERR_DOUBLE_APPROVAL_DEADLOCK_FORBIDDEN' as const;
  readonly permissionMode: SubprocessPermissionMode;
  readonly attemptedOuterAction: OuterApprovalAction;
  readonly requiresOuterNeedsYouCard = false as const;

  constructor(params: {
    permissionMode: SubprocessPermissionMode;
    attemptedOuterAction: OuterApprovalAction;
    message?: string;
  }) {
    super(
      params.message ??
        `Single-track permission violation: subprocess runs under controlled mode "${params.permissionMode}", forbidding outer "${params.attemptedOuterAction}" wrapping (prevents double-approval deadlock).`,
    );
    this.name = 'PermissionSingleTrackViolationError';
    this.permissionMode = params.permissionMode;
    this.attemptedOuterAction = params.attemptedOuterAction;
  }
}

export class UnexpectedInteractivePromptError extends Error {
  readonly code = 'ERR_UNEXPECTED_INTERACTIVE_PROMPT' as const;
  readonly permissionMode: SubprocessPermissionMode;
  readonly matchedRuleId: string;
  readonly excerpt: string;
  readonly stream: 'stdout' | 'stderr';
  readonly sessionId?: string;
  readonly runId?: string;
  readonly requiresOuterNeedsYouCard = false as const;
  readonly safeAbortTriggered: boolean;

  constructor(params: {
    permissionMode: SubprocessPermissionMode;
    matchedRuleId: string;
    excerpt: string;
    stream: 'stdout' | 'stderr';
    sessionId?: string;
    runId?: string;
    safeAbortTriggered: boolean;
    message?: string;
  }) {
    super(
      params.message ??
        `Unexpected interactive permission prompt detected on ${params.stream} in non-interactive mode "${params.permissionMode}" (rule=${params.matchedRuleId}); safely aborted without wrapping into outer Needs-you card.`,
    );
    this.name = 'UnexpectedInteractivePromptError';
    this.permissionMode = params.permissionMode;
    this.matchedRuleId = params.matchedRuleId;
    this.excerpt = params.excerpt;
    this.stream = params.stream;
    this.sessionId = params.sessionId;
    this.runId = params.runId;
    this.safeAbortTriggered = params.safeAbortTriggered;
  }
}

export interface InteractivePromptRule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly description: string;
}

export const DEFAULT_INTERACTIVE_PROMPT_RULES: readonly InteractivePromptRule[] = [
  {
    id: 'yn_bracket_prompt',
    pattern: /(?:^|[\s:])(?:\[y\/N\]|\[Y\/n\]|\(y\/n\)|\(Y\/N\)|\(yes\/no\))\s*[:?]?\s*$/m,
    description: 'Interactive [y/N] or (yes/no) confirmation prompt',
  },
  {
    id: 'allow_or_approve_prompt',
    pattern:
      /(?:^|\n)\s*(?:do you want to (?:allow|proceed|continue|run|execute)|allow this (?:action|command|tool|edit)|approve (?:this )?(?:action|command|request|execution)|would you like to (?:run|allow|approve)|grant permission to)\b[^\n]{0,160}[?:]\s*$/im,
    description: 'CLI interactive allow/approve confirmation prompt',
  },
  {
    id: 'approval_choice_prompt',
    pattern:
      /(?:allow once|always allow|approve once|deny and stop|waiting for (?:user )?approval|needs? your approval|confirm execution)\s*(?:\(|\[|:|\?|$)/im,
    description: 'Explicit CLI approval choice / waiting-for-approval prompt',
  },
  {
    id: 'press_enter_prompt',
    pattern: /(?:press\s+(?:enter|return|any key)\s+to\s+continue)/i,
    description: 'Interactive press-enter continuation prompt',
  },
  {
    id: 'zh_confirm_prompt',
    pattern:
      /(?:是否(?:允许|确认执行|继续执行|授权)|请确认是否继续|等待(?:人工)?审批)[^\n]{0,80}[？?:：]\s*$/m,
    description: 'Chinese interactive confirmation or approval prompt',
  },
];

const CONTROLLED_CLI_FLAGS = new Set([
  '--sandbox',
  '--non-interactive',
  '--read-only',
  '--workspace-write',
  '--full-auto',
  '--dangerously-bypass-approvals-and-sandbox',
]);

const CONTROLLED_CLI_FLAG_PREFIXES = [
  '--sandbox=',
  '--approval-mode=',
  '--ask-for-approval=',
  '--permission-mode=',
] as const;

export interface InteractivePromptDetection {
  readonly ruleId: string;
  readonly description: string;
  readonly excerpt: string;
  readonly stream: 'stdout' | 'stderr';
}

export interface PermissionInspectionContext {
  readonly config: SubprocessPermissionModeConfig;
  readonly stream: 'stdout' | 'stderr';
  readonly sessionId?: string;
  readonly runId?: string;
}

export interface PermissionSingleTrackEnforcerOptions {
  readonly rules?: readonly InteractivePromptRule[];
  readonly tailBufferChars?: number;
  readonly auditSink?: GuardAuditSink;
}

export interface SingleTrackStreamGuard {
  inspect(stream: 'stdout' | 'stderr', chunk: string): InteractivePromptDetection | null;
  readonly violated: boolean;
  readonly lastDetection: InteractivePromptDetection | null;
}

/**
 * R1-05a Permission Single-Track Enforcer (Anti-Double-Approval Deadlock).
 *
 * Guarantees that when a BYOS CLI subprocess runs in controlled non-interactive
 * permission mode (`read-only`, `workspace-write`, `--sandbox`, etc.):
 * 1. Wrapping underlying CLI interactive prompts into an outer `Needs you` approval
 *    card is strictly forbidden (prevents dual-layer blocking deadlock).
 * 2. If the underlying CLI unexpectedly emits an interactive prompt anyway, it is
 *    immediately detected across stream chunks, safely aborted via process termination,
 *    audited, and surfaced as `UnexpectedInteractivePromptError`.
 */
export class PermissionSingleTrackEnforcer {
  private readonly rules: readonly InteractivePromptRule[];
  private readonly tailBufferChars: number;
  private readonly auditSink?: GuardAuditSink;

  constructor(options: PermissionSingleTrackEnforcerOptions = {}) {
    this.rules = options.rules ?? DEFAULT_INTERACTIVE_PROMPT_RULES;
    this.tailBufferChars = options.tailBufferChars ?? 512;
    this.auditSink = options.auditSink;
  }

  /**
   * Resolves the effective permission mode from explicit mode + CLI flags.
   */
  resolveEffectiveMode(
    config: SubprocessPermissionModeConfig,
  ): SubprocessPermissionMode {
    if (config.permissionMode && config.permissionMode !== 'interactive-unmanaged') {
      return config.permissionMode;
    }
    if (config.sandboxed) {
      return 'sandbox-enforced';
    }
    const args = config.cliArgs ?? [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? '';
      if (CONTROLLED_CLI_FLAGS.has(arg)) {
        if (arg === '--read-only') return 'read-only';
        if (arg === '--workspace-write') return 'workspace-write';
        if (arg === '--sandbox') return 'sandbox-enforced';
        return 'non-interactive';
      }
      for (const prefix of CONTROLLED_CLI_FLAG_PREFIXES) {
        if (arg.startsWith(prefix)) {
          const val = arg.slice(prefix.length).toLowerCase();
          if (val === 'read-only') return 'read-only';
          if (val === 'workspace-write') return 'workspace-write';
          return 'sandbox-enforced';
        }
      }
      if ((arg === '-s' || arg === '-a') && i + 1 < args.length) {
        const next = (args[i + 1] ?? '').toLowerCase();
        if (next === 'read-only') return 'read-only';
        if (next === 'workspace-write') return 'workspace-write';
        if (next === 'never') return 'non-interactive';
      }
    }
    return config.permissionMode ?? 'interactive-unmanaged';
  }

  isSingleTrackControlledMode(config: SubprocessPermissionModeConfig): boolean {
    return this.resolveEffectiveMode(config) !== 'interactive-unmanaged';
  }

  /**
   * Hard gate preventing callers from wrapping underlying CLI prompts in an outer
   * `Needs you` approval card when single-track non-interactive mode is active.
   */
  assertOuterApprovalWrappingForbidden(
    config: SubprocessPermissionModeConfig,
    attemptedOuterAction: OuterApprovalAction = 'wrap_needs_you_card',
    context?: { sessionId?: string; runId?: string },
  ): void {
    const mode = this.resolveEffectiveMode(config);
    if (mode === 'interactive-unmanaged') {
      return;
    }
    const err = new PermissionSingleTrackViolationError({
      permissionMode: mode,
      attemptedOuterAction,
    });
    emitGuardAudit(
      this.auditSink,
      createGuardAuditEvent({
        category: 'permission_single_track',
        action: 'blocked_outer_needs_you_wrap',
        severity: 'critical',
        reason: err.message,
        sessionId: context?.sessionId,
        runId: context?.runId,
        details: {
          permissionMode: mode,
          attemptedOuterAction,
          requiresOuterNeedsYouCard: false,
        },
      }),
    );
    throw err;
  }

  /**
   * Inspects a stdout/stderr text buffer for unexpected interactive CLI prompts.
   */
  inspectText(
    text: string,
    context: PermissionInspectionContext,
  ): InteractivePromptDetection | null {
    if (!this.isSingleTrackControlledMode(context.config)) {
      return null;
    }
    if (!text) return null;

    // Strip ANSI escape codes before matching prompts
    const normalized = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
    for (const rule of this.rules) {
      const match = normalized.match(rule.pattern);
      if (match) {
        const excerpt = match[0].trim().slice(0, 200);
        return {
          ruleId: rule.id,
          description: rule.description,
          excerpt,
          stream: context.stream,
        };
      }
    }
    return null;
  }

  /**
   * Creates a stateful per-process stream guard with rolling tail buffers so
   * interactive prompts split across arbitrary TCP/pipe chunks are still caught.
   */
  createStreamGuard(
    baseContext: {
      readonly config: SubprocessPermissionModeConfig;
      readonly sessionId?: string;
      readonly runId?: string;
    },
    onViolation?: (error: UnexpectedInteractivePromptError) => void,
  ): SingleTrackStreamGuard {
    const tails: Record<'stdout' | 'stderr', string> = {
      stdout: '',
      stderr: '',
    };
    let violated = false;
    let lastDetection: InteractivePromptDetection | null = null;

    return {
      get violated(): boolean {
        return violated;
      },
      get lastDetection(): InteractivePromptDetection | null {
        return lastDetection;
      },
      inspect: (
        stream: 'stdout' | 'stderr',
        chunk: string,
      ): InteractivePromptDetection | null => {
        if (violated || !this.isSingleTrackControlledMode(baseContext.config)) {
          return null;
        }
        const combined = (tails[stream] + chunk).slice(-this.tailBufferChars);
        tails[stream] = combined;

        const detection = this.inspectText(combined, {
          config: baseContext.config,
          stream,
          sessionId: baseContext.sessionId,
          runId: baseContext.runId,
        });
        if (!detection) {
          return null;
        }

        violated = true;
        lastDetection = detection;

        const mode = this.resolveEffectiveMode(baseContext.config);
        const error = new UnexpectedInteractivePromptError({
          permissionMode: mode,
          matchedRuleId: detection.ruleId,
          excerpt: detection.excerpt,
          stream,
          sessionId: baseContext.sessionId,
          runId: baseContext.runId,
          safeAbortTriggered: Boolean(onViolation),
        });

        emitGuardAudit(
          this.auditSink,
          createGuardAuditEvent({
            category: 'permission_single_track',
            action: 'unexpected_interactive_prompt_aborted',
            severity: 'critical',
            reason: error.message,
            sessionId: baseContext.sessionId,
            runId: baseContext.runId,
            details: {
              permissionMode: mode,
              matchedRuleId: detection.ruleId,
              stream,
              excerpt: detection.excerpt,
              requiresOuterNeedsYouCard: false,
            },
          }),
        );

        onViolation?.(error);
        return detection;
      },
    };
  }
}
