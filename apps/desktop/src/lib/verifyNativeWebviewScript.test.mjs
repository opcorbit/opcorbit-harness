import { describe, expect, it } from 'vitest';
import {
  FAIL_CLOSED_POST_PROBE_WINDOW_MS,
  evaluateFailClosedScenario,
  evaluateHydrateAllProgress,
  evaluateReadyIpcScenario,
  evaluateUnauthenticatedZeroTrafficScenario,
  observeFailClosedPostProbeWindow,
} from '../../scripts/verify-native-tauri-webview.mjs';

function createVirtualTimeline(events) {
  let nowMs = 0;
  const observed = [];
  const emitted = new Set();

  const flushEvents = () => {
    for (let i = 0; i < events.length; i += 1) {
      if (!emitted.has(i) && events[i].atMs <= nowMs) {
        emitted.add(i);
        observed.push({
          ...events[i].record,
          observedAtMs: events[i].atMs,
        });
      }
    }
  };

  flushEvents();

  return {
    now: () => nowMs,
    getObserved: () => {
      flushEvents();
      return observed;
    },
    sleepImpl: async (ms) => {
      nowMs += ms;
      flushEvents();
    },
  };
}

describe('verify-native-tauri-webview.mjs fail-closed post-probe quiet window gate (Codex R2 P1)', () => {
  it('reproduces and rejects late probe at probeTimeoutMs - 10ms followed by forbidden /api/plane1/bots 150ms later', async () => {
    const probeTimeoutMs = 12_000;
    const timeline = createVirtualTimeline([
      {
        atMs: probeTimeoutMs - 10,
        record: {
          method: 'GET',
          url: '/api/plane1/health',
          pathname: '/api/plane1/health',
          origin: null,
          tokenMatched: true,
          leakedSecret: false,
          responseStatus: 503,
        },
      },
      {
        atMs: probeTimeoutMs - 10 + 150,
        record: {
          method: 'GET',
          url: '/api/plane1/bots',
          pathname: '/api/plane1/bots',
          origin: 'tauri://localhost',
          tokenMatched: true,
          leakedSecret: false,
          responseStatus: 200,
        },
      },
    ]);

    const observation = await observeFailClosedPostProbeWindow({
      getObserved: timeline.getObserved,
      isAborted: () => false,
      probeTimeoutMs,
      quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
      pollIntervalMs: 100,
      now: timeline.now,
      sleepImpl: timeline.sleepImpl,
    });

    const verdict = evaluateFailClosedScenario({
      name: 'native_webview_fail_closed_503',
      mode: 'fail_closed_503',
      port: 61999,
      observed: timeline.getObserved(),
      observation,
      quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
    });

    // Must observe past the +150ms forbidden request, catch it, and FAIL (never false PASS after ~22ms!).
    expect(verdict.passed).toBe(false);
    expect(verdict.hydrationRequestCount).toBe(1);
    expect(verdict.webviewRequestCount).toBe(1);
  });

  it('passes when late probe arrives at probeTimeoutMs - 10ms and stays silent for full >= 2000ms quiet window', async () => {
    const probeTimeoutMs = 12_000;
    const timeline = createVirtualTimeline([
      {
        atMs: probeTimeoutMs - 10,
        record: {
          method: 'GET',
          url: '/api/plane1/health',
          pathname: '/api/plane1/health',
          origin: null,
          tokenMatched: true,
          leakedSecret: false,
          responseStatus: 503,
        },
      },
    ]);

    const observation = await observeFailClosedPostProbeWindow({
      getObserved: timeline.getObserved,
      isAborted: () => false,
      probeTimeoutMs,
      quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
      pollIntervalMs: 100,
      now: timeline.now,
      sleepImpl: timeline.sleepImpl,
    });

    const verdict = evaluateFailClosedScenario({
      name: 'native_webview_fail_closed_503',
      mode: 'fail_closed_503',
      port: 61999,
      observed: timeline.getObserved(),
      observation,
      quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
    });

    expect(observation.probeTimedOut).toBe(false);
    expect(observation.quietWindowCompleted).toBe(true);
    expect(observation.observedQuietMs).toBeGreaterThanOrEqual(
      FAIL_CLOSED_POST_PROBE_WINDOW_MS,
    );
    expect(verdict.passed).toBe(true);
    expect(verdict.observedQuietMs).toBeGreaterThanOrEqual(
      FAIL_CLOSED_POST_PROBE_WINDOW_MS,
    );
  });

  it('fails explicitly on timeout when health probe never arrives before probeTimeoutMs', async () => {
    const probeTimeoutMs = 1_000;
    const timeline = createVirtualTimeline([]);

    const observation = await observeFailClosedPostProbeWindow({
      getObserved: timeline.getObserved,
      isAborted: () => false,
      probeTimeoutMs,
      quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
      pollIntervalMs: 100,
      now: timeline.now,
      sleepImpl: timeline.sleepImpl,
    });

    const verdict = evaluateFailClosedScenario({
      name: 'native_webview_fail_closed_malformed_200',
      mode: 'fail_closed_malformed_200',
      port: 61998,
      observed: timeline.getObserved(),
      observation,
      quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
    });

    expect(observation.probeTimedOut).toBe(true);
    expect(observation.quietWindowCompleted).toBe(false);
    expect(verdict.passed).toBe(false);
    expect(verdict.probeTimedOut).toBe(true);
    expect(verdict.reason).toContain('Timeout');
  });

  it('fails when child process exits/aborts mid quiet window before full 2000ms elapses', async () => {
    const probeTimeoutMs = 1_000;
    let aborted = false;
    const timeline = createVirtualTimeline([
      {
        atMs: 200,
        record: {
          method: 'GET',
          url: '/api/plane1/health',
          pathname: '/api/plane1/health',
          origin: null,
          tokenMatched: true,
          leakedSecret: false,
          responseStatus: 503,
        },
      },
    ]);

    const observation = await observeFailClosedPostProbeWindow({
      getObserved: timeline.getObserved,
      isAborted: () => aborted,
      probeTimeoutMs,
      quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
      pollIntervalMs: 100,
      now: timeline.now,
      sleepImpl: async (ms) => {
        await timeline.sleepImpl(ms);
        if (timeline.now() >= 500) {
          aborted = true;
        }
      },
    });

    const verdict = evaluateFailClosedScenario({
      name: 'native_webview_fail_closed_503',
      mode: 'fail_closed_503',
      port: 61997,
      observed: timeline.getObserved(),
      observation,
      quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
    });

    expect(observation.quietWindowCompleted).toBe(false);
    expect(observation.observedQuietMs).toBeLessThan(FAIL_CLOSED_POST_PROBE_WINDOW_MS);
    expect(verdict.passed).toBe(false);
  });

  it('P1-09b + P2-04: distinguishes startup_probe vs business_ipc /health, rejects out-of-order business requests and post-503 POST traffic, and omits raw stderr/query strings', () => {
    const nonHealthPaths = [
      '/api/plane1/bots',
      '/api/plane1/worktrees',
      '/api/plane1/quota',
      '/api/plane1/decisions',
      '/api/plane1/messages',
      '/api/plane1/browser-ops/cockpit-browser-main/preview',
    ];
    const mkRec = (pathname, requestRole, method = 'GET', responseStatus = 200) => ({
      method,
      url: `${pathname}?secretToken=DO_NOT_ECHO`,
      pathname,
      origin: null,
      requestRole,
      tokenMatched: true,
      leakedSecret: false,
      responseStatus,
    });

    // 1. Two startup_probe /health + 6 non-health business_ipc MUST FAIL (0 business /health!)
    const twoProbesOnly = [
      mkRec('/api/plane1/health', 'startup_probe'),
      mkRec('/api/plane1/health', 'startup_probe'),
      ...nonHealthPaths.map((p) => mkRec(p, 'business_ipc')),
    ];
    const insufficientProgress = evaluateHydrateAllProgress(twoProbesOnly);
    expect(insufficientProgress.startupHealthProbeSeen).toBe(true);
    expect(insufficientProgress.allCompleted).toBe(false);
    expect(insufficientProgress.missing).toEqual(['health']);

    const insufficientVerdict = evaluateReadyIpcScenario({
      name: 'native_webview_ready_ipc_hydration',
      port: 61996,
      observed: twoProbesOnly,
      stderrText: 'RAW_STDERR_SECRET_SHOULD_NOT_APPEAR',
    });
    expect(insufficientVerdict.passed).toBe(false);
    expect(insufficientVerdict.diagnosticCode).toBe('HYDRATION_INCOMPLETE');
    // P2-04: Raw stderr and URL query strings NEVER echoed in structured output!
    expect(JSON.stringify(insufficientVerdict)).not.toContain('RAW_STDERR_SECRET');
    expect(JSON.stringify(insufficientVerdict)).not.toContain('DO_NOT_ECHO');

    // 2. Business IPC arriving BEFORE startup_probe MUST FAIL!
    const businessBeforeProbe = [
      mkRec('/api/plane1/bots', 'business_ipc'),
      mkRec('/api/plane1/health', 'startup_probe'),
      mkRec('/api/plane1/health', 'business_ipc'),
      ...nonHealthPaths.map((p) => mkRec(p, 'business_ipc')),
    ];
    const outOfOrderVerdict = evaluateReadyIpcScenario({
      name: 'native_webview_ready_ipc_hydration',
      port: 61996,
      observed: businessBeforeProbe,
    });
    expect(outOfOrderVerdict.passed).toBe(false);
    expect(outOfOrderVerdict.diagnosticCode).toBe('BUSINESS_BEFORE_STARTUP_PROBE');

    // 3. Fail-closed 503 probe + 1 extra POST business request MUST FAIL (all HTTP methods blocked!)
    const postAfter503 = [
      mkRec('/api/plane1/health', 'startup_probe', 'GET', 503),
      mkRec('/api/plane1/turns', 'business_ipc', 'POST', 200),
    ];
    const failClosedPostVerdict = evaluateFailClosedScenario({
      name: 'native_webview_fail_closed_503',
      mode: 'fail_closed_503',
      port: 61996,
      observed: postAfter503,
      observation: {
        probeTimedOut: false,
        firstProbeAtMs: 0,
        observedQuietMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
        quietWindowCompleted: true,
        abortedDuringObservation: false,
      },
    });
    expect(failClosedPostVerdict.passed).toBe(false);
    expect(failClosedPostVerdict.hydrationRequestCount).toBe(1);

    // 3b. P2-C: Fail-closed quiet window rejects ANY 2nd request, including unmatched OR duplicate GET /api/plane1/health!
    const unmatchedHealthAfter503 = [
      mkRec('/api/plane1/health', 'startup_probe', 'GET', 503),
      {
        ...mkRec('/api/plane1/health', 'startup_probe', 'GET', 503),
        tokenMatched: false,
      },
    ];
    expect(
      evaluateFailClosedScenario({
        name: 'native_webview_fail_closed_503',
        mode: 'fail_closed_503',
        port: 61996,
        observed: unmatchedHealthAfter503,
        observation: {
          probeTimedOut: false,
          firstProbeAtMs: 0,
          observedQuietMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
          quietWindowCompleted: true,
          abortedDuringObservation: false,
        },
      }).passed,
    ).toBe(false);

    const duplicateHealthAfter503 = [
      mkRec('/api/plane1/health', 'startup_probe', 'GET', 503),
      mkRec('/api/plane1/health', 'startup_probe', 'GET', 503),
    ];
    expect(
      evaluateFailClosedScenario({
        name: 'native_webview_fail_closed_503',
        mode: 'fail_closed_503',
        port: 61996,
        observed: duplicateHealthAfter503,
        observation: {
          probeTimedOut: false,
          firstProbeAtMs: 0,
          observedQuietMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
          quietWindowCompleted: true,
          abortedDuringObservation: false,
        },
      }).passed,
    ).toBe(false);

    // 4. Positive control: 1 startup_probe /health followed by ALL 7 business_ipc endpoints -> PASS!
    const fullObserved = [
      mkRec('/api/plane1/health', 'startup_probe'),
      mkRec('/api/plane1/health', 'business_ipc'),
      ...nonHealthPaths.map((p) => mkRec(p, 'business_ipc')),
    ];
    const progress = evaluateHydrateAllProgress(fullObserved);
    expect(progress.allCompleted).toBe(true);
    expect(progress.businessBeforeStartupProbe).toBe(false);
    expect(progress.missing).toEqual([]);
    expect(progress.businessIpcRequestCount).toBe(7);

    // 4b. P2-C: Extra unmatched-token health request fails BOTH evaluateHydrateAllProgress and evaluateReadyIpcScenario!
    const withUnmatchedHealth = [
      ...fullObserved,
      {
        ...mkRec('/api/plane1/health', 'startup_probe', 'GET', 200),
        tokenMatched: false,
      },
    ];
    expect(evaluateHydrateAllProgress(withUnmatchedHealth).allCompleted).toBe(false);
    expect(
      evaluateReadyIpcScenario({
        name: 'native_webview_ready_ipc_hydration',
        port: 61996,
        observed: withUnmatchedHealth,
      }).passed,
    ).toBe(false);

    const readyVerdict = evaluateReadyIpcScenario({
      name: 'native_webview_ready_ipc_hydration',
      port: 61996,
      observed: fullObserved,
    });
    expect(readyVerdict.passed).toBe(true);
    expect(readyVerdict.directWebviewRequestCount).toBe(0);
    expect(readyVerdict.nativeIpcRequestCount).toBe(8);

    // 5. Any direct WebView HTTP request (origin !== null) MUST FAIL C3 zero-direct-WebView invariant!
    const withDirectWebviewLeak = [
      ...fullObserved,
      {
        method: 'GET',
        url: '/api/plane1/bots',
        pathname: '/api/plane1/bots',
        origin: 'tauri://localhost',
        requestRole: 'direct_webview',
        tokenMatched: true,
        leakedSecret: false,
        responseStatus: 200,
      },
    ];
    const failedVerdict = evaluateReadyIpcScenario({
      name: 'native_webview_ready_ipc_hydration',
      port: 61996,
      observed: withDirectWebviewLeak,
    });
    expect(failedVerdict.passed).toBe(false);
    expect(failedVerdict.diagnosticCode).toBe('DIRECT_WEBVIEW_VIOLATION');
    expect(failedVerdict.directWebviewRequestCount).toBe(1);

    // 6. Unauthenticated zero-traffic scenario passes ONLY with 0 requests across quiet window
    const unauthOk = evaluateUnauthenticatedZeroTrafficScenario({
      name: 'native_webview_unauthenticated_zero_traffic',
      port: 61995,
      observed: [],
      observedQuietMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
    });
    expect(unauthOk.passed).toBe(true);
    expect(unauthOk.diagnosticCode).toBe('OK');

    const unauthFail = evaluateUnauthenticatedZeroTrafficScenario({
      name: 'native_webview_unauthenticated_zero_traffic',
      port: 61995,
      observed: [mkRec('/api/plane1/health', 'startup_probe')],
      observedQuietMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
    });
    expect(unauthFail.passed).toBe(false);
    expect(unauthFail.diagnosticCode).toBe('UNAUTHENTICATED_TRAFFIC_VIOLATION');
  });
});
