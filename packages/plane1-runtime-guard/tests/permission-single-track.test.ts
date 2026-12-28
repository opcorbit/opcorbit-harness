import { describe, expect, it } from 'vitest';
import {
  PermissionSingleTrackEnforcer,
  PermissionSingleTrackViolationError,
  ProcessGroupSupervisor,
  UnexpectedInteractivePromptError,
  isProcessGroupAlive,
  type GuardAuditEvent,
} from '../src/index.ts';

describe('R1-05a PermissionSingleTrackEnforcer (Anti-Double-Approval Deadlock)', () => {
  it('forbids wrapping underlying CLI prompts as outer Needs-you cards in controlled modes', () => {
    const audits: GuardAuditEvent[] = [];
    const enforcer = new PermissionSingleTrackEnforcer({
      auditSink: (e) => {
        audits.push(e);
      },
    });

    const controlledConfigs = [
      { permissionMode: 'read-only' as const },
      { permissionMode: 'workspace-write' as const },
      { cliArgs: ['exec', '--sandbox', 'workspace-write'] },
      { cliArgs: ['exec', '-a', 'never'] },
      { sandboxed: true },
    ];

    for (const cfg of controlledConfigs) {
      expect(enforcer.isSingleTrackControlledMode(cfg)).toBe(true);
      expect(() =>
        enforcer.assertOuterApprovalWrappingForbidden(cfg, 'wrap_needs_you_card', {
          sessionId: 'sess-single-track',
          runId: 'run-single-track',
        }),
      ).toThrow(PermissionSingleTrackViolationError);
    }

    expect(
      audits.every((a) => a.action === 'blocked_outer_needs_you_wrap'),
    ).toBe(true);

    // Unmanaged interactive mode does not trigger single-track lock
    expect(
      enforcer.isSingleTrackControlledMode({ permissionMode: 'interactive-unmanaged' }),
    ).toBe(false);
    expect(() =>
      enforcer.assertOuterApprovalWrappingForbidden(
        { permissionMode: 'interactive-unmanaged' },
        'wrap_needs_you_card',
      ),
    ).not.toThrow();
  });

  it('detects unexpected interactive confirmation prompts split across chunks without false-positiving on normal output', () => {
    const violations: UnexpectedInteractivePromptError[] = [];
    const enforcer = new PermissionSingleTrackEnforcer();

    const guard = enforcer.createStreamGuard(
      {
        config: { permissionMode: 'workspace-write' },
        sessionId: 'sess-chunk-split',
        runId: 'run-chunk-split',
      },
      (err) => {
        violations.push(err);
      },
    );

    // Normal JSON / build logs must not false-positive
    expect(
      guard.inspect(
        'stdout',
        '{"event":"assistant","text":"Checking workspace files safely"}\n',
      ),
    ).toBeNull();
    expect(guard.violated).toBe(false);

    // Interactive prompt split across two chunks
    expect(guard.inspect('stdout', 'Do you want to allow ')).toBeNull();
    const detected = guard.inspect('stdout', 'running rm -rf build? [y/N] ');
    expect(detected).not.toBeNull();
    expect(guard.violated).toBe(true);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.code).toBe('ERR_UNEXPECTED_INTERACTIVE_PROMPT');
    expect(violations[0]?.requiresOuterNeedsYouCard).toBe(false);
  });

  it('safely aborts a real OS subprocess that unexpectedly prints an interactive approval prompt in non-interactive mode', async () => {
    const supervisor = new ProcessGroupSupervisor({
      defaultGracePeriodMs: 150,
    });
    const violations: UnexpectedInteractivePromptError[] = [];

    const handle = await supervisor.spawnManaged({
      sessionId: 'sess-real-prompt-abort',
      policyEpoch: 4,
      command: process.execPath,
      args: [
        '-e',
        [
          "process.stdout.write('Starting read-only audit...\\n');",
          "setTimeout(() => { process.stdout.write('Approve command? [y/N]: '); }, 40);",
          'setInterval(() => {}, 60000);',
        ].join(' '),
      ],
      permissionConfig: {
        permissionMode: 'read-only',
      },
      onPermissionViolation: (err) => {
        violations.push(err);
      },
    });

    const outcome = await handle.exitPromise;

    expect(violations).toHaveLength(1);
    expect(violations[0]?.code).toBe('ERR_UNEXPECTED_INTERACTIVE_PROMPT');
    expect(violations[0]?.requiresOuterNeedsYouCard).toBe(false);
    expect(outcome.permissionViolation?.code).toBe('ERR_UNEXPECTED_INTERACTIVE_PROMPT');
    expect(outcome.terminationReport?.confirmedZeroOrphans).toBe(true);
    expect(outcome.terminationReport?.reason).toBe('permission_single_track_violation');
    expect(isProcessGroupAlive(handle.pgid)).toBe(false);
    expect(await supervisor.sessionFenceRegistry.isFenced('sess-real-prompt-abort')).toBe(
      true,
    );
  });
});
