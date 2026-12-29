import { accessSync, constants } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLI_VERSION_SPECS,
  DriverCircuitBreaker,
  NdjsonLineFramer,
  assertCliVersionSupported,
  assertExplicitFallbackNotice,
  createDefaultByosDriverRegistry,
  type ByosDriverId,
  type CircuitBreakerAlert,
  type ProcessGroupController,
  type ProcessGroupHandle,
} from '../src/index';
import {
  FIXTURE_PATHS,
  collectEvents,
  createAuthoritativeAgyAuthOptions,
  createValidAuthContext,
} from './helpers';

describe('R1-07 · Protocol Contracts, SemVer Pinning, Circuit Breaker & Unified Registry', () => {
  it('enforces SemVer version pinning across all three CLIs', () => {
    expect(assertCliVersionSupported('agy', '1.6.4').raw).toBe('1.6.4');
    expect(
      assertCliVersionSupported('codex', 'codex-cli 0.180.0-alpha.5.1').raw,
    ).toBe('0.180.0-alpha.5.1');
    expect(
      assertCliVersionSupported(
        'grok',
        'grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]',
      ).raw,
    ).toBe('2.0.25');
    expect(
      assertCliVersionSupported('grok', 'grok 1.0.116 (d45bc0d81417)').raw,
    ).toBe('1.0.116');

    // Out-of-range major upgrades MUST fail closed
    expect(() => assertCliVersionSupported('agy', '2.0.0')).toThrowError(
      /outside pinned supportedVersionRange/,
    );
    expect(() =>
      assertCliVersionSupported('codex', 'codex-cli 1.0.0'),
    ).toThrowError(/outside pinned supportedVersionRange/);
    expect(() => assertCliVersionSupported('grok', 'grok 0.9.9')).toThrowError(
      /outside pinned supportedVersionRange/,
    );
    expect(() => assertCliVersionSupported('grok', 'grok 3.0.0')).toThrowError(
      /outside pinned supportedVersionRange/,
    );
    expect(() => assertCliVersionSupported('grok', 'garbage output')).toThrowError(
      /Unable to parse version/,
    );
  });

  it('frames arbitrarily fragmented 1-byte chunks and enforces maxLineBytes', () => {
    const framer = new NdjsonLineFramer({ driverId: 'codex', maxLineBytes: 64 });
    const rawBuf = Buffer.from('{"a":"中文"}\r\n{"b":2}', 'utf8');
    const lines: string[] = [];
    for (let i = 0; i < rawBuf.length; i += 1) {
      lines.push(...framer.push(rawBuf.subarray(i, i + 1)));
    }
    lines.push(...framer.flush());
    expect(lines).toEqual(['{"a":"中文"}', '{"b":2}']);

    const tightFramer = new NdjsonLineFramer({ driverId: 'agy', maxLineBytes: 16 });
    expect(() => tightFramer.push('{"toolong":"0123456789abcdef"}\n')).toThrowError(
      /exceeded 16 bytes/,
    );
  });

  it('rejects all protocol contract violations on real subprocesses (malformed JSON, unknown event, version drift, post-terminal, incomplete EOF, non-zero exit, timeout)', async () => {
    const registry = createDefaultByosDriverRegistry({
      agy: {
        binaryPath: FIXTURE_PATHS.agy,
        ...createAuthoritativeAgyAuthOptions(),
      },
      codex: { binaryPath: FIXTURE_PATHS.codex },
      grok: { binaryPath: FIXTURE_PATHS.grok },
      circuitBreakerOptions: {
        failureThreshold: 99,
        tripImmediatelyOnVersionDrift: false,
      },
    });
    const agyAuth = createValidAuthContext('agy');

    // Malformed JSON across all 3 engines
    await expect(
      collectEvents(
        registry.runTurn('agy', {
          runId: 'p_mal_agy',
          prompt: 'SCENARIO:malformed_json',
          authContext: agyAuth,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_MALFORMED_JSON' });

    await expect(
      collectEvents(
        registry.runTurn('codex', {
          runId: 'p_mal_codex',
          prompt: 'SCENARIO:malformed_json',
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_MALFORMED_JSON' });

    await expect(
      collectEvents(
        registry.runTurn('grok', {
          runId: 'p_mal_grok',
          prompt: 'SCENARIO:malformed_json',
          model: 'grok-4.7',
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_MALFORMED_JSON' });

    // Unknown event schema
    await expect(
      collectEvents(
        registry.runTurn('codex', {
          runId: 'p_unk_codex',
          prompt: 'SCENARIO:unknown_event',
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_UNKNOWN_EVENT' });

    // Protocol version upgrade drift (stream-json & ACP)
    await expect(
      collectEvents(
        registry.runTurn('grok', {
          runId: 'p_drift_grok',
          prompt: 'SCENARIO:protocol_upgrade',
          model: 'grok-4.7',
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_VERSION_DRIFT' });

    await expect(
      collectEvents(
        registry.runTurn('agy', {
          runId: 'p_drift_acp',
          prompt: 'init drift',
          agy: { protocol: 'acp', addDirs: ['drift-v2'] },
          authContext: agyAuth,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_VERSION_DRIFT' });

    // Post-terminal contradictory frame
    await expect(
      collectEvents(
        registry.runTurn('agy', {
          runId: 'p_post_agy',
          prompt: 'SCENARIO:post_terminal',
          authContext: agyAuth,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_CONTRADICTORY_TERMINAL' });

    // Incomplete stream EOF without terminal event
    await expect(
      collectEvents(
        registry.runTurn('codex', {
          runId: 'p_eof_codex',
          prompt: 'SCENARIO:incomplete_eof',
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_INCOMPLETE_STREAM' });

    // Non-zero exit code
    await expect(
      collectEvents(
        registry.runTurn('grok', {
          runId: 'p_exit_grok',
          prompt: 'SCENARIO:non_zero_exit',
          model: 'grok-4.7',
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROCESS_NON_ZERO_EXIT' });

    // Subprocess timeout
    await expect(
      collectEvents(
        registry.runTurn('codex', {
          runId: 'p_timeout_codex',
          prompt: 'SCENARIO:hang_timeout',
          timeoutMs: 120,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_PROCESS_TIMEOUT' });
  });

  it('auto-trips DriverCircuitBreaker on consecutive contract breaks, emits structured alert & explicit fallback decision (ZERO silent downgrade), and recovers after cooldown', async () => {
    let clockMs = 1_700_000_000_000;
    const alerts: CircuitBreakerAlert[] = [];

    const breaker = new DriverCircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 5_000,
      now: () => clockMs,
      onAlert: (alert) => alerts.push(alert),
    });

    const registry = createDefaultByosDriverRegistry({
      agy: {
        binaryPath: FIXTURE_PATHS.agy,
        ...createAuthoritativeAgyAuthOptions(),
      },
      codex: { binaryPath: FIXTURE_PATHS.codex },
      grok: { binaryPath: FIXTURE_PATHS.grok },
      circuitBreaker: breaker,
    });

    // Failure #1 -> breaker still closed
    const first = await registry.runTurnWithFallbackDecision('codex', {
      runId: 'cb_fail_1',
      prompt: 'SCENARIO:malformed_json',
    });
    expect(first.outcome).toBe('failed');
    expect(first.fallbackTriggered).toBe(false);
    expect(registry.getCircuitState('codex').state).toBe('closed');
    expect(alerts.length).toBe(0);

    // Failure #2 -> trips breaker immediately with explicit fallbackReason + explicitDowngradeNotice!
    const second = await registry.runTurnWithFallbackDecision('codex', {
      runId: 'cb_fail_2',
      prompt: 'SCENARIO:malformed_json',
    });
    expect(second.outcome).toBe('circuit_open_fallback_required');
    expect(second.fallbackTriggered).toBe(true);
    if (second.outcome === 'circuit_open_fallback_required') {
      expect(second.fallbackReason).toContain('malformed_json');
      expect(second.explicitDowngradeNotice).toContain('禁止静默降档');
      expect(second.fallbackDecision.silentDowngradeForbidden).toBe(true);
      expect(second.fallbackDecision.requiresExplicitConfirmation).toBe(true);
      expect(second.fallbackDecision.fallbackTarget.channel).toBe('byok');
    }
    expect(alerts.length).toBe(1);
    expect(alerts[0]?.severity).toBe('critical');
    expect(registry.getCircuitState('codex').state).toBe('open');

    // Subsequent call while open -> blocked BEFORE spawn with ERR_CIRCUIT_BREAKER_OPEN and explicit notice
    const third = await registry.runTurnWithFallbackDecision('codex', {
      runId: 'cb_while_open',
      prompt: 'normal prompt',
    });
    expect(third.outcome).toBe('circuit_open_fallback_required');
    if (third.outcome === 'circuit_open_fallback_required') {
      expect(third.error.code).toBe('ERR_CIRCUIT_BREAKER_OPEN');
    }

    // Policy/whitelist rejections MUST NOT trip Grok circuit breaker
    for (let i = 0; i < 4; i += 1) {
      const blocked = await registry.runTurnWithFallbackDecision('grok', {
        runId: `cb_policy_only_${i}`,
        prompt: 'blocked',
        model: 'claude-opus-5-6',
      });
      expect(blocked.outcome).toBe('failed');
      if (blocked.outcome === 'failed') {
        expect(blocked.error.code).toBe('ERR_GROK_MODEL_FORBIDDEN');
      }
    }
    expect(registry.getCircuitState('grok').state).toBe('closed');
    expect(registry.getCircuitState('grok').consecutiveFailures).toBe(0);

    // Advance clock past cooldown -> half_open -> clean run resets to closed!
    clockMs += 6_000;
    expect(registry.getCircuitState('codex').state).toBe('half_open');

    const recovered = await registry.runTurnWithFallbackDecision('codex', {
      runId: 'cb_recover_ok',
      prompt: 'healthy audit',
    });
    expect(recovered.outcome).toBe('completed');
    expect(registry.getCircuitState('codex').state).toBe('closed');
    expect(registry.getCircuitState('codex').consecutiveFailures).toBe(0);

    // Anti-silent-downgrade guard rejects empty notices
    expect(() =>
      assertExplicitFallbackNotice({
        driverId: 'agy',
        fallbackReason: '',
        explicitDowngradeNotice: '',
        silentDowngradeForbidden: true,
        requiresExplicitConfirmation: true,
      }),
    ).toThrowError(/Silent downgrade is strictly forbidden/);

    // Protocol version drift trips IMMEDIATELY on the very first occurrence (no silent downgrade)
    const driftOutcome = await registry.runTurnWithFallbackDecision('grok', {
      runId: 'cb_immediate_drift',
      prompt: 'SCENARIO:protocol_upgrade',
      model: 'grok-4.7',
    });
    expect(driftOutcome.outcome).toBe('circuit_open_fallback_required');
    expect(driftOutcome.fallbackTriggered).toBe(true);
    if (driftOutcome.outcome === 'circuit_open_fallback_required') {
      expect(driftOutcome.fallbackDecision.lastFailureKind).toBe(
        'protocol_version_drift',
      );
      expect(driftOutcome.fallbackReason).toContain('protocol_version_drift');
      expect(driftOutcome.explicitDowngradeNotice).toContain('禁止静默降档');
    }
    expect(registry.getCircuitState('grok').state).toBe('open');
  });

  it('trips circuit breaker via healthCheck when upstream CLI jumps outside pinned SemVer range & integrates custom ProcessGroupController', async () => {
    const registeredPids: number[] = [];
    const customPgController: ProcessGroupController = {
      registerProcess(params): ProcessGroupHandle {
        registeredPids.push(params.pid);
        return {
          pid: params.pid,
          pgid: params.pgid,
          driverId: params.driverId,
          runId: params.runId,
          terminate: async () => {
            try {
              process.kill(-params.pgid, 'SIGTERM');
            } catch {
              // already exited
            }
          },
        };
      },
      terminateRun: async () => {},
    };

    const registry = createDefaultByosDriverRegistry({
      agy: { binaryPath: FIXTURE_PATHS.unsupportedVersion },
      codex: { binaryPath: FIXTURE_PATHS.codex },
      grok: { binaryPath: FIXTURE_PATHS.grok },
      processGroupController: customPgController,
    });

    const agyHealth = await registry.healthCheck('agy');
    expect(agyHealth.healthy).toBe(false);
    expect(agyHealth.versionSupported).toBe(false);
    expect(agyHealth.circuitState).toBe('open');
    expect(agyHealth.errorCode).toBe('ERR_CIRCUIT_BREAKER_OPEN');

    const ok = await registry.runTurnWithFallbackDecision('grok', {
      runId: 'pg_ctrl_check',
      prompt: 'check pg controller injection',
      model: 'grok-4.7',
    });
    expect(ok.outcome).toBe('completed');
    expect(registeredPids.length).toBeGreaterThanOrEqual(1);
  });

  it('requires installed supported clients to be available with a parsed version', async () => {
    const binaries = { agy: FIXTURE_PATHS.agy, codex: FIXTURE_PATHS.codex, grok: FIXTURE_PATHS.grok };
    const registry = createDefaultByosDriverRegistry({
      agy: { binaryPath: binaries.agy },
      codex: { binaryPath: binaries.codex },
      grok: { binaryPath: binaries.grok },
    });
    const capabilities = await registry.probeAllCapabilities({ timeoutMs: 5_000 });
    for (const id of ['agy', 'codex', 'grok'] as const satisfies readonly ByosDriverId[]) {
      expect(() => accessSync(binaries[id], constants.X_OK)).not.toThrow();
      expect(capabilities[id]).toMatchObject({
        available: true,
        parsedVersion: expect.any(Object),
        versionSupported: true,
        supportedVersionRange: DEFAULT_CLI_VERSION_SPECS[id].supportedVersionRange,
      });
    }
  });

  it('reports unsupported versions and failed probes without claiming support', async () => {
    const registry = createDefaultByosDriverRegistry({
      agy: { binaryPath: FIXTURE_PATHS.unsupportedVersion },
      codex: { binaryPath: `${FIXTURE_PATHS.codex}.missing` },
      grok: { binaryPath: FIXTURE_PATHS.grok },
    });
    const capabilities = await registry.probeAllCapabilities({ timeoutMs: 5_000 });
    expect(capabilities.agy).toMatchObject({ versionSupported: false, parsedVersion: expect.any(Object) });
    expect(capabilities.codex).toMatchObject({ available: false, versionSupported: false, parsedVersion: null });
  });
});
