/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgyByosDriver,
  ByosDriverRegistry,
  CodexByosDriver,
  GrokByosDriver,
  type ByosStreamEvent,
  type ChannelAuthorizationContext,
  type GrokModelRejectionRecord,
} from '../../plane1-byos-drivers/src/index';
import {
  FIVE_HOURS_MS,
  QuotaVelocityGuard,
  SerialBucketContentionError,
  SerialBucketMutex,
  SessionFenceRegistry,
  SessionFencedError,
  isPidAlive,
  isProcessGroupAlive,
  type ProcessGroupTerminationReport,
} from '../../plane1-runtime-guard/src/index.ts';
import {
  GuardedByosRuntimeBridge,
  signChannelAuthToken,
} from '../src/bridges.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUBBORN_TREE_CLI = path.resolve(__dirname, './fixtures/stubborn-tree-cli.mjs');
const SPAWN_SENTINEL_CLI = path.resolve(
  __dirname,
  '../../plane1-byos-drivers/tests/fixtures/spawn-sentinel.mjs',
);
const MOCK_CODEX_CLI = path.resolve(
  __dirname,
  '../../plane1-byos-drivers/tests/fixtures/mock-codex-cli.mjs',
);

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TEST_TOKEN_HMAC_SECRET = 'opcorbit_integration_auth_hmac_secret_v1';

function createValidAgyAuth(
  sessionId = 'sess_int_01',
  epochs: { readonly policyEpoch: number; readonly controlEpoch: number } = {
    policyEpoch: 1,
    controlEpoch: 1,
  },
): ChannelAuthorizationContext {
  const now = Date.now();
  const unsignedToken = {
    tokenId: `tok_${sessionId}`,
    tenantId: 'tenant_int',
    actorId: 'actor_int',
    actorRole: 'operator' as const,
    sessionId,
    allowedProvider: 'agy' as const,
    policyEpoch: epochs.policyEpoch,
    controlEpoch: epochs.controlEpoch,
    issuedAt: new Date(now - 5_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  return {
    authToken: {
      ...unsignedToken,
      signature: signChannelAuthToken(unsignedToken, TEST_TOKEN_HMAC_SECRET),
    },
    policyDecision: {
      allowed: true,
      allowedProvider: 'agy',
      action: 'execute_turn',
      policyEpoch: epochs.policyEpoch,
      controlEpoch: epochs.controlEpoch,
      switchModelVerified: true,
      actorRole: 'operator',
    },
  };
}

async function collectAll(stream: AsyncIterable<ByosStreamEvent>): Promise<ByosStreamEvent[]> {
  const out: ByosStreamEvent[] = [];
  for await (const ev of stream) {
    out.push(ev);
  }
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Scenario 1 · W1-A × W1-B: BYOS Drivers + Quota/Velocity Guard + 3p Serial Mutex + C01/Double-Esc Kill + Grok Whitelist', () => {
  it('blocks dispatch on >=90% hard cap and >=+15pp velocity valve without spawning any subprocess', () => {
    const markerDir = createTempDir('opcorbit-quota-block-');
    const markerFile = path.join(markerDir, 'OPCORBIT_FORBIDDEN_SPAWN_DETECTED.marker');
    const quotaGuard = new QuotaVelocityGuard();
    const bridge = new GuardedByosRuntimeBridge({ quotaGuard });

    const registry = new ByosDriverRegistry({
      processGroupController: bridge.createProcessGroupController(),
      bucketLock: bridge.createBucketLockAdapter('reject'),
    })
      .register(
        new AgyByosDriver({
          binaryPath: SPAWN_SENTINEL_CLI,
          policyEpochProvider: bridge.createPolicyEpochProvider(),
          tokenSignatureVerifier: bridge.createTokenSignatureVerifier(
            TEST_TOKEN_HMAC_SECRET,
          ),
          strictConstructorAuth: true,
        }),
      )
      .register(new CodexByosDriver({ binaryPath: MOCK_CODEX_CLI }))
      .register(new GrokByosDriver({ binaryPath: SPAWN_SENTINEL_CLI }));

    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);

    // 1. Hard cap >= 90% on gemini-5h
    quotaGuard.recordReadings([
      {
        bucketId: 'gemini-5h',
        providerFamily: 'gemini',
        sourceCli: 'agy',
        window: '5h',
        usedPercent: 92,
        remainingPercent: 8,
        resetAt: new Date(nowMs + FIVE_HOURS_MS / 2).toISOString(),
        windowDurationMs: FIVE_HOURS_MS,
        collectedAt: new Date(nowMs).toISOString(),
      },
      {
        bucketId: 'codex-5h',
        providerFamily: 'codex',
        sourceCli: 'codex',
        window: '5h',
        usedPercent: 25,
        remainingPercent: 75,
        resetAt: new Date(nowMs + FIVE_HOURS_MS / 2).toISOString(),
        windowDurationMs: FIVE_HOURS_MS,
        collectedAt: new Date(nowMs).toISOString(),
      },
    ]);

    const hardCapResult = bridge.evaluateQuotaAndDispatch({
      registry,
      driverId: 'agy',
      providerFamily: 'gemini',
      nowMs,
      request: {
        runId: 'run_hard_cap',
        prompt: 'should be blocked before spawn',
        model: 'gemini-4-neon',
        authContext: createValidAgyAuth('sess_hc'),
        sourceEnv: { PATH: process.env.PATH, TMPDIR: markerDir },
      },
    });

    expect(hardCapResult.allowed).toBe(false);
    expect(hardCapResult.decision.decision).toBe('block_hard_cap');
    expect(hardCapResult.decision.silentDowngradePermitted).toBe(false);
    expect(hardCapResult.decision.overflowSuggestion?.suggestedFamily).toBe('codex');
    expect(fs.existsSync(markerFile)).toBe(false);

    // 2. Velocity valve >= +15pp on grok-5h (20% elapsed in window, 42% used => +22pp)
    quotaGuard.recordReadings([
      {
        bucketId: 'grok-5h',
        providerFamily: 'grok',
        sourceCli: 'grok',
        window: '5h',
        usedPercent: 42,
        remainingPercent: 58,
        resetAt: new Date(nowMs + FIVE_HOURS_MS * 0.8).toISOString(),
        windowDurationMs: FIVE_HOURS_MS,
        collectedAt: new Date(nowMs).toISOString(),
      },
    ]);

    const velocityResult = bridge.evaluateQuotaAndDispatch({
      registry,
      driverId: 'grok',
      providerFamily: 'grok',
      nowMs,
      request: {
        runId: 'run_velocity_valve',
        prompt: 'should be blocked by +15pp velocity valve',
        model: 'grok-4.7',
        sourceEnv: { PATH: process.env.PATH, TMPDIR: markerDir },
      },
    });

    expect(velocityResult.allowed).toBe(false);
    expect(velocityResult.decision.decision).toBe('block_velocity_valve');
    expect(velocityResult.decision.breachedBuckets[0]?.velocityExcessPp).toBeGreaterThanOrEqual(15);
    expect(velocityResult.decision.silentDowngradePermitted).toBe(false);
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it('enforces strict concurrency=1 SerialBucketMutex on 3p (claude-opus-5-5) and releases lock cleanly', async () => {
    const serialMutex = new SerialBucketMutex();
    const quotaGuard = new QuotaVelocityGuard({ serialMutex });
    const bridge = new GuardedByosRuntimeBridge({ quotaGuard, serialMutex });

    const registry = new ByosDriverRegistry({
      processGroupController: bridge.createProcessGroupController(),
      bucketLock: bridge.createBucketLockAdapter('reject'),
    }).register(
      new AgyByosDriver({
        binaryPath: STUBBORN_TREE_CLI,
        policyEpochProvider: bridge.createPolicyEpochProvider(),
        tokenSignatureVerifier: bridge.createTokenSignatureVerifier(
          TEST_TOKEN_HMAC_SECRET,
        ),
        strictConstructorAuth: true,
      }),
    );

    // Launch first 3p turn that runs for 350ms
    const firstTurnPromise = collectAll(
      registry.runTurn('agy', {
        runId: 'run_3p_first',
        prompt: 'SLEEP_MS:350',
        model: 'claude-opus-5-5',
        authContext: createValidAgyAuth('sess_3p_1'),
      }),
    );

    // Wait briefly until first turn holds the 3p lock
    const deadline = Date.now() + 2_000;
    while (!serialMutex.getState('3p').locked && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(serialMutex.getState('3p').locked).toBe(true);
    expect(serialMutex.getState('3p').holderId).toBe('run_3p_first');

    // Second concurrent 3p turn MUST be rejected immediately by SerialBucketMutex
    let secondError: unknown = null;
    try {
      await collectAll(
        registry.runTurn('agy', {
          runId: 'run_3p_second',
          prompt: 'SLEEP_MS:10',
          model: 'claude-opus-5-5',
          authContext: createValidAgyAuth('sess_3p_2'),
        }),
      );
    } catch (err) {
      secondError = err;
    }

    expect(secondError).toBeInstanceOf(SerialBucketContentionError);
    expect((secondError as SerialBucketContentionError).code).toBe('ERR_SERIAL_BUCKET_BUSY');
    expect((secondError as SerialBucketContentionError).holderId).toBe('run_3p_first');

    // Wait for first turn to finish and confirm lock is released
    const firstEvents = await firstTurnPromise;
    expect(firstEvents.some((e) => e.type === 'turn_completed')).toBe(true);
    expect(serialMutex.getState('3p').locked).toBe(false);

    // Next 3p turn now succeeds after release
    const thirdEvents = await collectAll(
      registry.runTurn('agy', {
        runId: 'run_3p_third',
        prompt: 'SLEEP_MS:10',
        model: 'claude-opus-5-5',
        authContext: createValidAgyAuth('sess_3p_3'),
      }),
    );
    expect(thirdEvents.some((e) => e.type === 'turn_completed')).toBe(true);
    expect(serialMutex.getState('3p').locked).toBe(false);
  });

  it('kills a real stubborn multi-level OS process tree in <5s (0 orphans) on double-Esc and permanently fences resumeTurn', async () => {
    const markerDir = createTempDir('opcorbit-fence-resume-');
    const resumeMarkerFile = path.join(markerDir, 'fenced_resume_spawned.marker');
    const sessionFenceRegistry = new SessionFenceRegistry();
    const quotaGuard = new QuotaVelocityGuard();
    const bridge = new GuardedByosRuntimeBridge({
      quotaGuard,
      sessionFenceRegistry,
    });

    const registry = new ByosDriverRegistry({
      processGroupController: bridge.createProcessGroupController({
        gracePeriodMs: 200,
      }),
      bucketLock: bridge.createBucketLockAdapter('reject'),
    }).register(
      new AgyByosDriver({
        binaryPath: STUBBORN_TREE_CLI,
        policyEpochProvider: bridge.createPolicyEpochProvider(),
        tokenSignatureVerifier: bridge.createTokenSignatureVerifier(
          TEST_TOKEN_HMAC_SECRET,
        ),
        strictConstructorAuth: true,
      }),
    );

    const sessionId = 'sess_stubborn_tree_001';
    const sessionFence = bridge.createSessionFenceAdapter(sessionId);

    let childPid = 0;
    let grandchildPid = 0;
    let killReports: readonly ProcessGroupTerminationReport[] = [];
    let killDoneResolve!: () => void;
    const killDonePromise = new Promise<void>((resolve) => {
      killDoneResolve = resolve;
    });

    const doubleEsc = bridge.createDoubleEscAbortDetector({
      windowMs: 600,
      resolveSessionId: () => sessionId,
      resolveVerifyPids: () => (grandchildPid > 0 ? [childPid, grandchildPid] : []),
      onKilled: (reports) => {
        killReports = reports;
        killDoneResolve();
      },
    });

    const stream = registry.runTurn('agy', {
      runId: 'run_tree_live',
      prompt: 'SCENARIO:spawn_stubborn_tree',
      model: 'gemini-4-neon',
      authContext: createValidAgyAuth(sessionId),
      sessionFence,
    });

    let streamError: unknown = null;
    try {
      for await (const ev of stream) {
        if (ev.type === 'text_delta') {
          const parsed = JSON.parse(ev.delta) as {
            childPid: number;
            grandchildPid: number;
          };
          childPid = parsed.childPid;
          grandchildPid = parsed.grandchildPid;
          expect(isProcessGroupAlive(childPid)).toBe(true);
          expect(isPidAlive(grandchildPid)).toBe(true);

          // Trigger double-Esc emergency kill within 600ms window
          const t0 = Date.now();
          expect(doubleEsc.press('Escape', t0)).toBe(false);
          expect(doubleEsc.press('Escape', t0 + 80)).toBe(true);
        }
      }
    } catch (err) {
      streamError = err;
    }

    await killDonePromise;

    expect(streamError).toBeTruthy();
    expect(childPid).toBeGreaterThan(0);
    expect(grandchildPid).toBeGreaterThan(0);
    expect(killReports).toHaveLength(1);
    const report = killReports[0]!;
    expect(report.confirmedZeroOrphans).toBe(true);
    expect(report.withinSla).toBe(true);
    expect(report.durationMs).toBeLessThan(5_000);
    expect(report.escalatedToSigkill).toBe(true);
    expect(isProcessGroupAlive(childPid)).toBe(false);
    expect(isPidAlive(grandchildPid)).toBe(false);

    // SessionFenceRegistry permanently blocks every subsequent resumeTurn (ZERO spawn)
    expect(await sessionFenceRegistry.isFenced(sessionId)).toBe(true);
    await expect(
      collectAll(
        bridge.guardedResumeTurn(registry, 'agy', {
          runId: 'run_tree_resume_attempt',
          sessionId,
          prompt: `MARKER_FILE:${resumeMarkerFile}`,
          model: 'gemini-4-neon',
          authContext: createValidAgyAuth(sessionId),
        }),
      ),
    ).rejects.toBeInstanceOf(SessionFencedError);

    // Direct driver resumeTurn with fence adapter ALSO fails closed before spawn
    await expect(
      collectAll(
        registry.resumeTurn('agy', {
          runId: 'run_tree_direct_resume',
          sessionId,
          prompt: `MARKER_FILE:${resumeMarkerFile}`,
          model: 'gemini-4-neon',
          authContext: createValidAgyAuth(sessionId, bridge.getCurrentEpochs()),
          sessionFence: bridge.createSessionFenceAdapter(sessionId),
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_SESSION_FENCE_REVOKED' });

    expect(fs.existsSync(resumeMarkerFile)).toBe(false);
  });

  it('Omission-Slot regression: deterministically releases 3p SerialBucketMutex lease on force-kill/error (zero deadlock) and rejects forged agy token', async () => {
    const serialMutex = new SerialBucketMutex();
    const quotaGuard = new QuotaVelocityGuard({ serialMutex });
    const bridge = new GuardedByosRuntimeBridge({ quotaGuard, serialMutex });

    const registry = new ByosDriverRegistry({
      processGroupController: bridge.createProcessGroupController({
        gracePeriodMs: 150,
      }),
      bucketLock: bridge.createBucketLockAdapter('reject'),
    }).register(
      new AgyByosDriver({
        binaryPath: STUBBORN_TREE_CLI,
        policyEpochProvider: bridge.createPolicyEpochProvider(),
        tokenSignatureVerifier: bridge.createTokenSignatureVerifier(
          TEST_TOKEN_HMAC_SECRET,
        ),
        strictConstructorAuth: true,
      }),
    );

    // 1. Forged signature is blocked before acquiring 3p lock or spawning
    const forgedAuth = createValidAgyAuth('sess_forged', bridge.getCurrentEpochs());
    await expect(
      collectAll(
        registry.runTurn('agy', {
          runId: 'run_forged_3p',
          prompt: 'SLEEP_MS:10',
          model: 'claude-opus-5-5',
          authContext: {
            ...forgedAuth,
            authToken: { ...forgedAuth.authToken, signature: 'f'.repeat(64) },
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_CHANNEL_TOKEN_INVALID' });
    expect(serialMutex.getState('3p').locked).toBe(false);

    // 2. Force-killed 3p stubborn tree MUST release 3p lease in finally (zero deadlock)
    const sessionId = 'sess_3p_force_killed';
    const dispatched = bridge.evaluateQuotaAndDispatch({
      registry,
      driverId: 'agy',
      providerFamily: '3p',
      request: {
        runId: 'run_3p_kill_release',
        prompt: 'SCENARIO:spawn_stubborn_tree',
        model: 'claude-opus-5-5',
        authContext: createValidAgyAuth(sessionId, bridge.getCurrentEpochs()),
        sessionFence: bridge.createSessionFenceAdapter(sessionId),
      },
    });
    expect(dispatched.allowed).toBe(true);
    if (!dispatched.allowed) throw new Error('expected allowed');

    let killErr: unknown = null;
    try {
      for await (const ev of dispatched.stream) {
        if (ev.type === 'text_delta') {
          expect(serialMutex.getState('3p').locked).toBe(true);
          const active = bridge.getActiveProcesses()[0]!;
          await bridge.revokeAndKillProcessGroup(active, 'c01_revocation', {
            sessionIdOverride: sessionId,
            gracePeriodMs: 120,
          });
        }
      }
    } catch (err) {
      killErr = err;
    }

    expect(killErr).toBeTruthy();
    // 3p lock MUST be released with zero deadlock!
    expect(serialMutex.getState('3p').locked).toBe(false);

    // Immediate fresh 3p turn MUST acquire and succeed cleanly
    const freshAfterKill = bridge.evaluateQuotaAndDispatch({
      registry,
      driverId: 'agy',
      providerFamily: '3p',
      request: {
        runId: 'run_3p_after_kill_ok',
        prompt: 'SLEEP_MS:15',
        model: 'claude-opus-5-5',
        authContext: createValidAgyAuth('sess_3p_fresh_ok', bridge.getCurrentEpochs()),
      },
    });
    expect(freshAfterKill.allowed).toBe(true);
    if (!freshAfterKill.allowed) throw new Error('expected allowed');
    const okEvents = await collectAll(freshAfterKill.stream);
    expect(okEvents.some((e) => e.type === 'turn_completed')).toBe(true);
    expect(serialMutex.getState('3p').locked).toBe(false);
  });

  it('hard-blocks third-party models on grok (claude-opus-5-6, gpt-6.3-astra, extraArgs injection) with 100% zero spawn', async () => {
    const markerDir = createTempDir('opcorbit-grok-zero-spawn-');
    const markerFile = path.join(markerDir, 'OPCORBIT_FORBIDDEN_SPAWN_DETECTED.marker');
    const rejections: GrokModelRejectionRecord[] = [];

    const grokDriver = new GrokByosDriver({
      binaryPath: SPAWN_SENTINEL_CLI,
      onModelRejected: (rec) => rejections.push(rec),
    });
    const registry = new ByosDriverRegistry().register(grokDriver);

    const blockedCases = [
      { runId: 'grok_block_1', model: 'claude-opus-5-6', extraArgs: undefined },
      { runId: 'grok_block_2', model: 'gpt-6.3-astra', extraArgs: undefined },
      {
        runId: 'grok_block_3',
        model: 'grok-4.7',
        extraArgs: ['--model', 'claude-opus-5-6'],
      },
    ] as const;

    for (const c of blockedCases) {
      await expect(
        collectAll(
          registry.runTurn('grok', {
            runId: c.runId,
            prompt: 'must never spawn',
            model: c.model,
            grok: c.extraArgs ? { extraArgs: c.extraArgs } : undefined,
            sourceEnv: { PATH: process.env.PATH, TMPDIR: markerDir },
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });
    }

    expect(rejections).toHaveLength(3);
    expect(rejections[0]?.requestedModel).toBe('claude-opus-5-6');
    expect(rejections[1]?.requestedModel).toBe('gpt-6.3-astra');
    expect(rejections[2]?.rejectionKind).toBe('extra_args_model_injection');
    expect(fs.existsSync(markerFile)).toBe(false);
  });
});
