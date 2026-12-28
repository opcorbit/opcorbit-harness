import { describe, expect, it } from 'vitest';
import {
  AgyCliQuotaCollector,
  CodexCliQuotaCollector,
  FIVE_HOURS_MS,
  GrokCliQuotaCollector,
  ONE_WEEK_MS,
  QuotaVelocityGuard,
  SerialBucketContentionError,
  SerialBucketMutex,
  parseAgyUsageJson,
  parseCodexUsageOutput,
  parseGrokUsageOutput,
  type CliCommandRunner,
  type GuardAuditEvent,
  type QuotaBucketReading,
} from '../src/index.ts';

function makeReading(
  overrides: Partial<QuotaBucketReading> &
    Pick<QuotaBucketReading, 'bucketId' | 'providerFamily' | 'usedPercent'>,
): QuotaBucketReading {
  const window = overrides.window ?? (overrides.bucketId.endsWith('weekly') ? 'weekly' : '5h');
  return {
    sourceCli: overrides.sourceCli ?? (overrides.providerFamily === 'codex' ? 'codex' : overrides.providerFamily === 'grok' ? 'grok' : 'agy'),
    window,
    remainingPercent: Math.round((100 - overrides.usedPercent) * 100) / 100,
    resetAt: overrides.resetAt ?? null,
    windowDurationMs:
      overrides.windowDurationMs ?? (window === 'weekly' ? ONE_WEEK_MS : FIVE_HOURS_MS),
    collectedAt: overrides.collectedAt ?? '2026-12-28T12:00:00.000Z',
    ...overrides,
  };
}

describe('R1-04 Native CLI Quota Parsers & Collectors', () => {
  it('parses official agy usage --json into distinct gemini-5h, gemini-weekly, 3p-5h, and 3p-weekly buckets', () => {
    const sampleAgyJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.77,
                  reset_time: '2027-01-02T23:22:08Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.91,
                  reset_time: '2026-12-28T16:31:34Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.65,
                  reset_time: '2027-01-03T07:27:53Z',
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.1,
                  reset_time: '2026-12-28T15:39:20Z',
                },
              ],
            },
          ],
        },
      },
    });

    const buckets = parseAgyUsageJson(
      sampleAgyJson,
      new Date('2026-12-28T12:00:00.000Z'),
    );
    expect(buckets).toHaveLength(4);

    const byId = new Map(buckets.map((b) => [b.bucketId, b]));
    expect(byId.get('gemini-5h')?.usedPercent).toBe(9);
    expect(byId.get('gemini-5h')?.providerFamily).toBe('gemini');
    expect(byId.get('gemini-weekly')?.usedPercent).toBe(23);
    expect(byId.get('3p-5h')?.usedPercent).toBe(90);
    expect(byId.get('3p-5h')?.providerFamily).toBe('3p');
    expect(byId.get('3p-weekly')?.usedPercent).toBe(35);
    expect(byId.get('3p-weekly')?.resetAt).toBe('2027-01-03T07:27:53.000Z');
  });

  it('falls back to TSV response format in agy usage --json when structured groups are absent', () => {
    const tsvOnly = JSON.stringify({
      status: 'SUCCESS',
      response:
        'Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-28T16:00:00Z\nClaude and GPT models\tWeekly Limit Remaining\t40%\t2027-01-02T00:00:00Z\n',
    });
    const buckets = parseAgyUsageJson(tsvOnly);
    expect(buckets).toHaveLength(2);
    expect(buckets.find((b) => b.bucketId === 'gemini-5h')?.usedPercent).toBe(20);
    expect(buckets.find((b) => b.bucketId === '3p-weekly')?.usedPercent).toBe(60);
  });

  it('parses structured grok and codex outputs and degrades gracefully on unsupported/timeout/ENOENT', async () => {
    const grokUnsupported = parseGrokUsageOutput(
      "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.",
    );
    expect(grokUnsupported.buckets).toHaveLength(0);
    expect(grokUnsupported.unsupportedReason).toContain("can't show your plan's usage");

    const codexParsed = parseCodexUsageOutput(
      JSON.stringify({
        rate_limits: {
          primary: {
            used_percent: 42.5,
            window_minutes: 300,
            resets_at: '2026-12-28T17:00:00Z',
          },
          secondary: {
            used_percent: 18,
            window_minutes: 10080,
            resets_at: '2027-01-04T00:00:00Z',
          },
        },
      }),
    );
    expect(codexParsed.unsupportedReason).toBeNull();
    expect(codexParsed.buckets).toHaveLength(2);
    expect(codexParsed.buckets.find((b) => b.bucketId === 'codex-5h')?.usedPercent).toBe(42.5);
    expect(codexParsed.buckets.find((b) => b.bucketId === 'codex-weekly')?.usedPercent).toBe(18);

    const timeoutRunner: CliCommandRunner = async () => ({
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: true,
      errorCode: 'ETIMEDOUT',
    });
    const enoentRunner: CliCommandRunner = async () => ({
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      errorCode: 'ENOENT',
    });
    const degradedGrokRunner: CliCommandRunner = async () => ({
      stdout: '',
      stderr: "Error: `grok usage` can't show your plan's usage here yet.",
      exitCode: 1,
      timedOut: false,
    });

    const agyRes = await new AgyCliQuotaCollector({ runner: timeoutRunner }).collect({
      timeoutMs: 250,
    });
    expect(agyRes.status).toBe('timeout');
    expect(agyRes.degradedReason).toContain('timed out');

    const codexRes = await new CodexCliQuotaCollector({ runner: enoentRunner }).collect();
    expect(codexRes.status).toBe('unavailable');
    expect(codexRes.degradedReason).toContain('not found');

    const grokRes = await new GrokCliQuotaCollector({ runner: degradedGrokRunner }).collect();
    expect(grokRes.status).toBe('degraded');
    expect(grokRes.degradedReason).toContain("can't show your plan's usage");
  });
});

describe('R1-04 QuotaVelocityGuard Dual-Valve Rules & Traffic Light', () => {
  it('enforces the exact 90% hard cap boundary (89.99% allowed, 90.00% blocked) without silent downgrade', () => {
    const audits: GuardAuditEvent[] = [];
    const nowIso = '2026-12-28T14:00:00.000Z';
    const nowMs = Date.parse(nowIso);
    // Reset at +0.5h so elapsed=4.5h/5h (90% expected) -> velocity excess is <= 0pp, isolating the 90% hard cap check
    const resetAt = new Date(nowMs + 30 * 60 * 1000).toISOString();

    const guard = new QuotaVelocityGuard({
      auditSink: (e) => {
        audits.push(e);
      },
    });

    guard.recordReadings([
      makeReading({
        bucketId: 'gemini-5h',
        providerFamily: 'gemini',
        usedPercent: 89.99,
        resetAt,
        collectedAt: nowIso,
      }),
      makeReading({
        bucketId: 'codex-5h',
        providerFamily: 'codex',
        usedPercent: 25,
        resetAt,
        collectedAt: nowIso,
      }),
    ]);

    const allowDecision = guard.evaluateDispatch({
      requestId: 'req-just-below-cap',
      providerFamily: 'gemini',
      nowMs,
    });
    expect(allowDecision.allowed).toBe(true);
    expect(allowDecision.decision).toBe('allow');
    expect(allowDecision.trafficLight.overallLight).toBe('yellow');

    // Push gemini-5h to exact 90.00% boundary -> MUST block immediately
    guard.recordReadings([
      makeReading({
        bucketId: 'gemini-5h',
        providerFamily: 'gemini',
        usedPercent: 90,
        resetAt,
        collectedAt: new Date(nowMs + 1_000).toISOString(),
      }),
    ]);

    const blockDecision = guard.evaluateDispatch({
      requestId: 'req-at-cap-90',
      providerFamily: 'gemini',
      nowMs: nowMs + 1_000,
    });
    expect(blockDecision.allowed).toBe(false);
    expect(blockDecision.decision).toBe('block_hard_cap');
    expect(blockDecision.silentDowngradePermitted).toBe(false);
    expect(blockDecision.overflowSuggestion?.suggestedFamily).toBe('codex');
    expect(blockDecision.overflowSuggestion?.requiresExplicitConfirmation).toBe(true);
    expect(blockDecision.overflowSuggestion?.silentDowngradePermitted).toBe(false);
    expect(blockDecision.humanReason).toContain('90%');
    expect(blockDecision.humanReason).toContain('严禁静默降档');
    expect(blockDecision.trafficLight.overallLight).toBe('red');
    expect(audits.some((a) => a.action === 'blocked_hard_cap')).toBe(true);
  });

  it('triggers +15pp velocity red line on both window-pace overrun and short-interval sample burst, recommending cross-family overflow without silent downgrade', () => {
    const baseMs = Date.parse('2026-12-28T12:00:00.000Z');
    // 5h window: started at 11:00, resets at 16:00 -> at 12:00 elapsed = 20%
    const resetAt = new Date(baseMs + 4 * 60 * 60 * 1000).toISOString();

    const guard = new QuotaVelocityGuard();
    // Gemini used 36% vs expected 20% -> +16pp >= +15pp -> triggers velocity valve!
    // Codex is healthy at 22% (+2pp).
    guard.recordReadings([
      makeReading({
        bucketId: 'gemini-5h',
        providerFamily: 'gemini',
        usedPercent: 36,
        resetAt,
        collectedAt: new Date(baseMs).toISOString(),
      }),
      makeReading({
        bucketId: 'codex-5h',
        providerFamily: 'codex',
        usedPercent: 22,
        resetAt,
        collectedAt: new Date(baseMs).toISOString(),
      }),
    ]);

    const geminiDecision = guard.evaluateDispatch({
      requestId: 'req-gemini-pace-overrun',
      providerFamily: 'gemini',
      nowMs: baseMs,
    });
    expect(geminiDecision.allowed).toBe(false);
    expect(geminiDecision.decision).toBe('block_velocity_valve');
    expect(geminiDecision.breachedBuckets[0]?.velocityExcessPp).toBeGreaterThanOrEqual(15);
    expect(geminiDecision.overflowSuggestion?.suggestedFamily).toBe('codex');
    expect(geminiDecision.overflowSuggestion?.silentDowngradePermitted).toBe(false);
    expect(geminiDecision.humanReason).toContain('+15pp');
    expect(geminiDecision.humanReason).toContain('Codex');

    // Now test short-interval burst on 3p: reset in 1h (expected=80%), sample jumps +17pp in 6 minutes (expected delta=2pp -> burst=+15pp)
    const burstGuard = new QuotaVelocityGuard();
    const nearReset = new Date(baseMs + 60 * 60 * 1000).toISOString();
    burstGuard.recordReadings([
      makeReading({
        bucketId: '3p-5h',
        providerFamily: '3p',
        usedPercent: 30,
        resetAt: nearReset,
        collectedAt: new Date(baseMs).toISOString(),
      }),
      makeReading({
        bucketId: 'gemini-5h',
        providerFamily: 'gemini',
        usedPercent: 40,
        resetAt: nearReset,
        collectedAt: new Date(baseMs).toISOString(),
      }),
    ]);
    // 6 minutes later, 3p jumps from 30% to 47.5% (+17.5pp actual vs +2pp expected = +15.5pp burst!)
    const t2Ms = baseMs + 6 * 60 * 1000;
    burstGuard.recordReadings([
      makeReading({
        bucketId: '3p-5h',
        providerFamily: '3p',
        usedPercent: 47.5,
        resetAt: nearReset,
        collectedAt: new Date(t2Ms).toISOString(),
      }),
    ]);

    const burstDecision = burstGuard.evaluateDispatch({
      requestId: 'req-3p-burst',
      providerFamily: '3p',
      nowMs: t2Ms,
    });
    expect(burstDecision.allowed).toBe(false);
    expect(burstDecision.decision).toBe('block_velocity_valve');
    expect(burstDecision.breachedBuckets[0]?.sampleBurstExcessPp).toBeGreaterThanOrEqual(15);
    // 3p hitting valve recommends fallback to Gemini (never silent downgrade)
    expect(burstDecision.overflowSuggestion?.suggestedFamily).toBe('gemini');
    expect(burstDecision.overflowSuggestion?.requiresExplicitConfirmation).toBe(true);
    expect(burstDecision.overflowSuggestion?.silentDowngradePermitted).toBe(false);
  });

  it('produces cockpit QuotaTrafficLightSnapshot with green/yellow/red states, bucket percentages, reset times, and alert summaries', async () => {
    const baseIso = '2026-12-28T12:00:00.000Z';
    const agyRunner: CliCommandRunner = async () => ({
      stdout: JSON.stringify({
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.82,
                    reset_time: '2026-12-28T16:00:00Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.78,
                    reset_time: '2026-12-28T16:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      }),
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });

    const guard = new QuotaVelocityGuard({
      collectors: [new AgyCliQuotaCollector({ runner: agyRunner })],
    });
    const snapshot = await guard.refresh();

    expect(snapshot.buckets.map((b) => b.bucketId)).toEqual(['3p-5h', 'gemini-5h']);
    expect(snapshot.buckets[0]?.resetAt).toBe('2026-12-28T16:00:00.000Z');
    expect(snapshot.collectors[0]?.status).toBe('ok');
    expect(snapshot.serialLocks['3p']?.maxConcurrency).toBe(1);
    expect(snapshot.summaryText.length).toBeGreaterThan(0);

    // Override with clean in-window timestamp to assert green traffic light
    const greenSnap = guard.getTrafficLightSnapshot(Date.parse(baseIso));
    expect(greenSnap.overallLight).toBe('green');
  });
});

describe('R1-04 SerialBucketMutex (3p Strict Concurrency=1)', () => {
  it('rejects concurrent 3p dispatch in reject mode with occupant holderId', async () => {
    const mutex = new SerialBucketMutex();
    const lease1 = await mutex.acquire({
      bucketKey: '3p',
      holderId: 'run-3p-alpha',
      mode: 'reject',
    });

    expect(mutex.getState('3p').locked).toBe(true);
    expect(mutex.getState('3p').holderId).toBe('run-3p-alpha');

    let caught: unknown;
    try {
      await mutex.acquire({
        bucketKey: '3p',
        holderId: 'run-3p-beta',
        mode: 'reject',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SerialBucketContentionError);
    const err = caught as SerialBucketContentionError;
    expect(err.code).toBe('ERR_SERIAL_BUCKET_BUSY');
    expect(err.holderId).toBe('run-3p-alpha');
    expect(err.requesterId).toBe('run-3p-beta');

    // Idempotent release frees the slot
    lease1.release('completed');
    lease1.release('duplicate_call_ignored');
    expect(mutex.getState('3p').locked).toBe(false);

    const lease2 = await mutex.acquire({
      bucketKey: '3p',
      holderId: 'run-3p-beta',
      mode: 'reject',
    });
    expect(lease2.holderId).toBe('run-3p-beta');
    lease2.release();
  });

  it('queues concurrent 3p dispatches in strict FIFO order with max active concurrency = 1', async () => {
    const mutex = new SerialBucketMutex();
    let activeCount = 0;
    let maxObservedConcurrency = 0;
    const order: string[] = [];

    const runTask = async (id: string, holdMs: number) => {
      const lease = await mutex.acquire({
        bucketKey: '3p',
        holderId: id,
        mode: 'queue',
        waitTimeoutMs: 5_000,
      });
      activeCount++;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
      order.push(`start:${id}`);
      await new Promise((r) => setTimeout(r, holdMs));
      order.push(`end:${id}`);
      activeCount--;
      lease.release();
    };

    await Promise.all([
      runTask('job-1', 40),
      runTask('job-2', 25),
      runTask('job-3', 15),
    ]);

    expect(maxObservedConcurrency).toBe(1);
    expect(order).toEqual([
      'start:job-1',
      'end:job-1',
      'start:job-2',
      'end:job-2',
      'start:job-3',
      'end:job-3',
    ]);
  });

  it('integrates QuotaVelocityGuard.evaluateAndAcquireDispatch with 3p mutex and never leaks lock on quota block', async () => {
    const guard = new QuotaVelocityGuard();
    const nowIso = '2026-12-28T15:30:00.000Z';
    const resetAt = '2026-12-28T16:00:00.000Z';
    guard.recordReadings([
      makeReading({
        bucketId: '3p-5h',
        providerFamily: '3p',
        usedPercent: 40,
        resetAt,
        collectedAt: nowIso,
      }),
    ]);

    const first = await guard.evaluateAndAcquireDispatch({
      requestId: '3p-first',
      providerFamily: '3p',
      serialMode: 'reject',
      nowMs: Date.parse(nowIso),
    });
    expect(first.decision.allowed).toBe(true);
    expect(first.serialLease).not.toBeNull();

    await expect(
      guard.evaluateAndAcquireDispatch({
        requestId: '3p-second',
        providerFamily: '3p',
        serialMode: 'reject',
        nowMs: Date.parse(nowIso),
      }),
    ).rejects.toThrow(SerialBucketContentionError);

    first.serialLease!.release();

    // Now breach 90% cap -> evaluateAndAcquireDispatch must block and leave lock free
    guard.recordReadings([
      makeReading({
        bucketId: '3p-5h',
        providerFamily: '3p',
        usedPercent: 92,
        resetAt,
        collectedAt: '2026-12-28T15:31:00.000Z',
      }),
    ]);
    const blocked = await guard.evaluateAndAcquireDispatch({
      requestId: '3p-blocked',
      providerFamily: '3p',
      nowMs: Date.parse('2026-12-28T15:31:00.000Z'),
    });
    expect(blocked.decision.allowed).toBe(false);
    expect(blocked.serialLease).toBeNull();
    expect(guard.serialMutex.getState('3p').locked).toBe(false);
  });
});
