import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { CONTROL_REVOKE_PATH } from '@contracts/http-sse';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  cleanupIsolatedByosWorkspace,
  createIsolatedByosWorkspace,
  executeRealByosCliTransport,
  scrubByosEnvironment,
} from '@/delegation/common/protocol';
import { MultiTurnConversationEngine } from '@/domain/conversations/multiturn';
import { resetRuntimeState } from '@/http';
import {
  createRevocationSplitProxy,
  createSessionEdgeControlAuthenticator,
} from '@/http/reverse-proxy';
import {
  PgL0FastPathUnavailableError,
  closeCachedAppPool,
  ensureControlPlaneStarted,
  executePgL0InvalidationForActor,
  stopRuntimeControlPlane,
} from '@/http/integrated-adapters';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { generateDarwinByosSeatbeltProfile } from '@/worker/sandbox-profiles';
import {
  buildLinuxTaskExecutionScript,
  buildWindowsTaskExecutionPs1,
} from '@/worker/sandbox-runner';
import { register as registerInstrumentation } from '../../../instrumentation';
import { GET as getHealth } from '../../../app/api/v1/health/route';
import { GET as getSession, POST as postSession } from '../../../app/api/v1/session/route';
import { GET as getEvalSummary } from '../../../app/api/v1/eval/summary/route';
import { POST as postConversations } from '../../../app/api/v1/conversations/route';
import { POST as postMessages } from '../../../app/api/v1/conversations/[id]/messages/route';
import { POST as postSwitchModel } from '../../../app/api/v1/conversations/[id]/switch-model/route';
import { POST as postReopen } from '../../../app/api/v1/conversations/[id]/reopen/route';
import { POST as postReview } from '../../../app/api/v1/work-items/[id]/review/route';
import { POST as postReleases } from '../../../app/api/v1/releases/route';
import { POST as postManualClose } from '../../../app/api/v1/metering/reservations/[id]/manual-close/route';
import { POST as postInboxRead } from '../../../app/api/v1/inbox/[id]/read/route';
import { resetMeteringRuntime } from '@/ai/metering';
import { resetReleaseStore } from '@/domain/releases';
import { resetArtifactVault } from '@/artifacts';
import { resetDeliverableStore } from '@/domain/marketing';
import { resetBlindReviewService } from '@/orchestration';

const ROOT_DIR = process.cwd();

function makeReq(
  urlPath: string,
  opts: {
    method?: string;
    cookie?: string;
    bearer?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set('cookie', opts.cookie);
  if (opts.bearer) headers.set('authorization', `Bearer ${opts.bearer}`);
  if (opts.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`https://opcorbit.local${urlPath}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function loginActor(actorId: string): Promise<{
  cookieHeader: string;
  sessionToken: string;
}> {
  const res = await postSession(
    makeReq('/api/v1/session', {
      method: 'POST',
      body: {
        actorId,
        passcode: getSyntheticActorTestPasscode(actorId),
      },
    }),
  );
  expect(res.status).toBe(201);
  const rawSetCookies = res.headers.getSetCookie
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') ?? ''];
  const cookieHeader = rawSetCookies
    .map((sc) => sc.split(';')[0]!.trim())
    .filter(Boolean)
    .join('; ');
  const json = (await res.json()) as { data: { sessionToken: string } };
  return { cookieHeader, sessionToken: json.data.sessionToken };
}

describe('Wave 4 Final Security Hardening (P0-A/B/C + P1-1/2/3/7/8 + UI Polish)', () => {
  const savedEnv = {
    NEXT_RUNTIME: process.env.NEXT_RUNTIME,
    OPCORBIT_SERVING_MODE: process.env.OPCORBIT_SERVING_MODE,
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_URL_TEST: process.env.DATABASE_URL_TEST,
  };

  afterEach(async () => {
    process.env.NEXT_RUNTIME = savedEnv.NEXT_RUNTIME;
    process.env.OPCORBIT_SERVING_MODE = savedEnv.OPCORBIT_SERVING_MODE;
    if (savedEnv.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedEnv.DATABASE_URL;
    if (savedEnv.DATABASE_URL_TEST === undefined)
      delete process.env.DATABASE_URL_TEST;
    else process.env.DATABASE_URL_TEST = savedEnv.DATABASE_URL_TEST;
    await stopRuntimeControlPlane();
  });

  afterAll(async () => {
    await stopRuntimeControlPlane();
    await closeCachedAppPool();
  });

  it('P0-A: instrumentation.ts auto-starts out-of-loop control plane, /api/v1/health reports degraded when down, split proxy enforces signed session/Bearer + role without browser token leak, and serving mode fails closed on missing heartbeat', async () => {
    resetRuntimeState();
    await stopRuntimeControlPlane();

    // 1. Truthful /api/v1/health when control plane is NOT listening -> status === "degraded", controlRevokePath === null
    const healthDown = await getHealth(makeReq('/api/v1/health'));
    expect(healthDown.status).toBe(200);
    const healthDownJson = (await healthDown.json()) as {
      data: {
        status: string;
        controlPlaneListening: boolean;
        controlRevokePath: string | null;
      };
    };
    expect(healthDownJson.data.controlPlaneListening).toBe(false);
    expect(healthDownJson.data.status).toBe('degraded');
    expect(healthDownJson.data.controlRevokePath).toBeNull();

    // 2. Mandatory heartbeat fail-closed in serving mode when control plane has no heartbeat (heartbeat === 0n)
    process.env.OPCORBIT_SERVING_MODE = '1';
    const servingRuntime = resetRuntimeState();
    expect(() =>
      servingRuntime.assertMutationAllowedSync('tenant_synth_001', null),
    ).toThrowError(ControlRevocationError);
    delete process.env.OPCORBIT_SERVING_MODE;

    // 3. instrumentation.ts register() automatically boots out-of-loop worker_threads control plane when NEXT_RUNTIME === 'nodejs'
    process.env.NEXT_RUNTIME = 'nodejs';
    await registerInstrumentation();
    delete process.env.NEXT_RUNTIME;

    const healthUp = await getHealth(makeReq('/api/v1/health'));
    const healthUpJson = (await healthUp.json()) as {
      data: {
        status: string;
        controlPlaneListening: boolean;
        controlRevokePath: string | null;
      };
    };
    expect(healthUpJson.data.controlPlaneListening).toBe(true);
    expect(healthUpJson.data.status).toBe('healthy');
    expect(healthUpJson.data.controlRevokePath).toBe(CONTROL_REVOKE_PATH);

    // 4. Production start-serving.mjs & package.json wiring + ZERO NEXT_PUBLIC_CONTROL_AUTH_TOKEN leak!
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(pkgJson.scripts.start).toBe('node scripts/start-serving.mjs');
    expect(fs.existsSync(path.join(ROOT_DIR, 'scripts/start-serving.mjs'))).toBe(
      true,
    );
    const workboardSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'features/workboard/WorkboardView.tsx'),
      'utf8',
    );
    expect(workboardSrc).not.toContain('NEXT_PUBLIC_CONTROL_AUTH_TOKEN');
    expect(workboardSrc).toContain("credentials: 'include'");

    // 5. Split proxy edge authentication:
    //    - strips spoofed client x-opcorbit-control-token
    //    - rejects anonymous (401) & non-approver reviewer_b (403)
    //    - accepts approver_a signed HttpOnly cookies AND Authorization: Bearer token,
    //      injecting server-only x-opcorbit-control-token strictly server-side!
    const runtime = resetRuntimeState();
    const ctrl = await ensureControlPlaneStarted();
    const appStub = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, target: 'app' }));
    });
    const appPort = await new Promise<number>((resolve, reject) => {
      appStub.once('error', reject);
      appStub.listen(0, '127.0.0.1', () => {
        resolve((appStub.address() as AddressInfo).port);
      });
    });

    const proxy = createRevocationSplitProxy({
      controlTarget: { host: ctrl.host!, port: ctrl.port! },
      appTarget: { host: '127.0.0.1', port: appPort },
      authorizeControlRequest: createSessionEdgeControlAuthenticator({
        controlAuthToken: ctrl.controlAuthToken,
        authSecret: runtime.getAuthSecret(),
      }),
    });
    const proxyAddr = await proxy.start();

    try {
      const revokeBody = JSON.stringify({
        commandId: `cmd_edge_${Date.now()}`,
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_alpha_001',
        partitionKey: 'tenant_synth_001:opp_alpha_001',
        actorId: 'approver_a',
        reason: 'user_stop_or_plan_only',
        tightenOnly: true,
        requestedAt: new Date().toISOString(),
      });

      // Anonymous caller (even with forged/leaked x-opcorbit-control-token!) -> 401
      const anonRes = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-opcorbit-control-token': ctrl.controlAuthToken,
        },
        body: revokeBody,
      });
      expect(anonRes.status).toBe(401);

      // Non-approver role (reviewer_b) -> 403
      const reviewerCreds = await loginActor('reviewer_b');
      const forbiddenRes = await fetch(
        `${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            cookie: reviewerCreds.cookieHeader,
          },
          body: revokeBody,
        },
      );
      expect(forbiddenRes.status).toBe(403);

      // Authorized approver_a via signed HttpOnly cookies (NO client control token!) -> 200
      const approverCreds = await loginActor('approver_a');
      const cookieOkRes = await fetch(
        `${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            cookie: approverCreds.cookieHeader,
          },
          body: revokeBody,
        },
      );
      expect(cookieOkRes.status).toBe(200);
      expect(cookieOkRes.headers.get('x-opcorbit-routed-to')).toBe(
        'control-plane',
      );

      // Authorized sme_owner via Authorization: Bearer <signed-session-token> -> 200
      const ownerCreds = await loginActor('single_sme_owner');
      const bearerOkRes = await fetch(
        `${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            authorization: `Bearer ${ownerCreds.sessionToken}`,
          },
          body: JSON.stringify({
            ...JSON.parse(revokeBody),
            commandId: `cmd_edge_bearer_${Date.now()}`,
            actorId: 'single_sme_owner',
          }),
        },
      );
      expect(bearerOkRes.status).toBe(200);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => appStub.close(() => resolve()));
    }
  });

  it('P0-B: BYOS macOS Seatbelt profile uses strict (deny default) and blocks reading fresh /tmp host secret with EPERM + 0 leaked bytes', async () => {
    const profileText = generateDarwinByosSeatbeltProfile({
      isolatedWorkDir: '/tmp/opcorbit-byos-test-ws',
      homeDir: '/home/example',
    });
    expect(profileText).toContain('(deny default)');
    expect(profileText).not.toContain('(allow default)');
    expect(profileText).toContain('(subpath "/tmp")');
    expect(profileText).toContain('.ssh');
    expect(profileText).toContain('.config/opcorbit-harness');
    expect(profileText).toContain('.aws');
    expect(profileText).toContain('.kube');

    if (process.platform === 'darwin') {
      const workDir = createIsolatedByosWorkspace('codex');
      const secretFile = path.join(
        '/tmp',
        `opcorbit-byos-host-secret-${crypto.randomBytes(6).toString('hex')}.txt`,
      );
      const canary = 'BYOS_HOST_SECRET_CANARY_4242';
      fs.writeFileSync(secretFile, canary, { mode: 0o600 });
      try {
        expect(fs.readFileSync(secretFile, 'utf8')).toBe(canary);
        const { env } = scrubByosEnvironment(process.env, workDir);
        const nodeReal = fs.realpathSync(process.execPath);
        const nodeStat = fs.statSync(nodeReal);
        const nodeSha256 = crypto
          .createHash('sha256')
          .update(fs.readFileSync(nodeReal))
          .digest('hex');
        const res = await executeRealByosCliTransport({
          client: 'codex',
          binaryPath: process.execPath,
          binaryIdentity: {
            resolvedRealPath: nodeReal,
            dev: nodeStat.dev,
            ino: nodeStat.ino,
            size: nodeStat.size,
            mtimeMs: nodeStat.mtimeMs,
            sha256: nodeSha256,
            identityMethod: 'pinned_sha256',
          },
          args: [
            '-e',
            `const fs = require('node:fs');
             try {
               const data = fs.readFileSync(${JSON.stringify(secretFile)}, 'utf8');
               process.stdout.write(JSON.stringify({ code: 'OK', bytes: data.length }));
             } catch (e) {
               process.stdout.write(JSON.stringify({ code: e.code, bytes: 0 }));
             }`,
          ],
          cwd: workDir,
          env,
          prompt: '',
          timeoutMs: 8_000,
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).not.toContain(canary);
        expect(JSON.parse(res.stdout)).toEqual({ code: 'EPERM', bytes: 0 });
      } finally {
        if (fs.existsSync(secretFile)) fs.unlinkSync(secretFile);
        cleanupIsolatedByosWorkspace(workDir);
      }
    }
  });

  it('P0-C: HTTP messages returns 503 when upstream unconfigured, multiturn.ts has zero canned formal receipts, and Linux/Win runners execute real options.task payloads', async () => {
    resetRuntimeState();
    const { cookieHeader } = await loginActor('approver_a');

    // 1. Create conversation & send message without upstream -> MUST return HTTP 503 (never 422!)
    const createRes = await postConversations(
      makeReq('/api/v1/conversations', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'idem_p0c_create' },
        body: { title: 'P0-C 503 check', executionMode: 'byok' },
      }),
    );
    expect(createRes.status).toBe(201);
    const convId = ((await createRes.json()) as {
      data: { conversation: { conversationId: string } };
    }).data.conversation.conversationId;

    const msgRes = await postMessages(
      makeReq(`/api/v1/conversations/${convId}/messages`, {
        method: 'POST',
        cookie: cookieHeader,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p0c_msg_503',
        },
        body: { content: 'Trigger unconfigured BYOK' },
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(msgRes.status).toBe(503);
    const msgJson = (await msgRes.json()) as { code: string; message: string };
    expect(msgJson.code).toBe('CHANNEL_UNAVAILABLE_NO_FALLBACK');
    expect(msgJson.message).toContain('UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED');

    // 2. Zero canned formal responses left in src/domain/conversations/multiturn.ts
    const multiturnSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'src/domain/conversations/multiturn.ts'),
      'utf8',
    );
    expect(multiturnSrc).not.toContain('已通过正式通道完成核验与整理');
    expect(multiturnSrc).not.toContain('[重答 v');

    // Standalone MultiTurnConversationEngine without configured transport fails closed with 503
    const engine = new MultiTurnConversationEngine();
    const sess = engine.createSession({
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_main',
      title: 'Unconfigured MultiTurn',
      executionMode: 'byok',
    }).session;
    expect(() =>
      engine.executeTurn({
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        conversationId: sess.conversationId,
        operationId: 'op_mt_fail_closed',
        prompt: 'No upstream configured',
      }),
    ).toThrowError(/UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED/);

    // 3. Linux & Windows sandbox runners wire real options.task payloads + inputDigest
    const linuxScript = buildLinuxTaskExecutionScript({
      arch: 'x86_64',
      maxMemoryMb: 256,
      maxPids: 16,
      exclusiveTmpDir: '/tmp/opcorbit-linux-task',
      childScriptPath: '/tmp/worker.mjs',
      nodeExecutablePath: '/usr/bin/node',
      startFrameJson: JSON.stringify({ frameType: 'executor.run.start', inputDigest: 'a'.repeat(64) }),
      taskEnvelopeJson: JSON.stringify({
        envelopeType: 'task_payload',
        payload: { kind: 'echo', message: 'real-linux-task-payload' },
      }),
    });
    expect(linuxScript).toContain('real-linux-task-payload');
    expect(linuxScript).toContain('SECCOMP_MODE_FILTER');
    expect(linuxScript).toContain('PR_SET_PDEATHSIG');

    const winPs1 = buildWindowsTaskExecutionPs1({
      runId: 'run_win_real_01',
      exclusiveTmpDir: 'C:\\Temp\\opcorbit-win-task',
      taskJsonPath: 'C:\\Temp\\task.json',
      outJsonPath: 'C:\\Temp\\out.json',
      expectedInputDigest: 'b'.repeat(64),
    });
    expect(winPs1).toContain('SANDBOX_TASK_DIGEST_MISMATCH');
    expect(winPs1).toContain('RunAppContainerProcess');
    expect(winPs1).toContain('write_tmp_verify');
  });

  it('P1-1 + P1-2 + P1-3: /api/v1/eval/summary rejects anonymous 401, Bearer sessionToken works & invalid Bearer returns 401, Login/Usage/Assignment/Admin UI are hardened', async () => {
    resetRuntimeState();

    // P1-1: Anonymous /api/v1/eval/summary -> 401
    const anonEval = await getEvalSummary(makeReq('/api/v1/eval/summary?milestone=M4'));
    expect(anonEval.status).toBe(401);

    // P1-2: Login returns signed sessionToken -> Authorization: Bearer works on /api/v1/session & /api/v1/eval/summary
    const { sessionToken } = await loginActor('approver_a');
    expect(sessionToken.startsWith('v2.')).toBe(true);

    const bearerSessionRes = await getSession(
      makeReq('/api/v1/session', { bearer: sessionToken }),
    );
    expect(bearerSessionRes.status).toBe(200);

    const bearerEvalRes = await getEvalSummary(
      makeReq('/api/v1/eval/summary?milestone=M4', { bearer: sessionToken }),
    );
    expect(bearerEvalRes.status).toBe(200);

    // Tampered / invalid Bearer token -> 401 UNAUTHENTICATED_CLEAR_SCREEN
    const badBearerRes = await getEvalSummary(
      makeReq('/api/v1/eval/summary?milestone=M4', {
        bearer: `${sessionToken}tampered`,
      }),
    );
    expect(badBearerRes.status).toBe(401);
    expect((await badBearerRes.json()).clearClientCache).toBe(true);

    // P1-2 & P1-3 UI source checks
    const loginSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'app/(auth)/login/page.tsx'),
      'utf8',
    );
    expect(loginSrc).toContain("fetch('/api/v1/session'");
    expect(loginSrc).toContain("router.push('/today')");
    expect(loginSrc).not.toContain('href="/"');

    const usageSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'features/usage/UsageWorkspace.tsx'),
      'utf8',
    );
    expect(usageSrc).not.toContain('x-opcorbit-actor');
    expect(usageSrc).toContain("credentials: 'include'");

    const assignmentSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'features/assignment/AssignmentWorkspace.tsx'),
      'utf8',
    );
    expect(assignmentSrc).not.toContain('/api/v1/conversations/turns');
    expect(assignmentSrc).toContain('/messages');
    expect(assignmentSrc).toContain('CHANNEL_UNAVAILABLE_NO_FALLBACK');

    // UI Polish: AdminConsole wraps 3-column card status badges
    const adminSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'features/administration/AdminConsole.tsx'),
      'utf8',
    );
    expect(adminSrc).toContain('whitespace-normal');
    expect(adminSrc).toContain("whiteSpace: 'normal'");
  });

  it('P1-7: ALL 8 mutation routes unconditionally enforce If-Match (412) and Idempotency-Key (400) with zero op: fallback', async () => {
    resetRuntimeState();
    const relStore = resetReleaseStore();
    const vault = resetArtifactVault(relStore);
    resetDeliverableStore(relStore, vault);
    resetMeteringRuntime({ seedSyntheticDemo: true });
    resetBlindReviewService();

    const { cookieHeader } = await loginActor('approver_a');

    // 1. POST /api/v1/conversations -> missing Idempotency-Key => 400
    const convNoIdem = await postConversations(
      makeReq('/api/v1/conversations', {
        method: 'POST',
        cookie: cookieHeader,
        body: { title: 'No idem' },
      }),
    );
    expect(convNoIdem.status).toBe(400);

    // Create a valid conversation for routes 2, 3, 4
    const convCreated = await postConversations(
      makeReq('/api/v1/conversations', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'test-key-conv' },
        body: { title: 'P1-7 Conv', executionMode: 'byok' },
      }),
    );
    expect(convCreated.status).toBe(201);
    const convId = ((await convCreated.json()) as {
      data: { conversation: { conversationId: string } };
    }).data.conversation.conversationId;

    // 2. POST /api/v1/conversations/[id]/messages -> missing If-Match => 412; missing Idempotency-Key => 400
    const msgNoIfMatch = await postMessages(
      makeReq(`/api/v1/conversations/${convId}/messages`, {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'idem_p17_msg' },
        body: { content: 'hi', explainExistingOnly: true },
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(msgNoIfMatch.status).toBe(412);

    const msgNoIdem = await postMessages(
      makeReq(`/api/v1/conversations/${convId}/messages`, {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'if-match': '"v1"' },
        body: { content: 'hi', explainExistingOnly: true },
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(msgNoIdem.status).toBe(400);

    // 3. POST /api/v1/conversations/[id]/switch-model -> missing If-Match => 412; missing Idempotency-Key (even with operationId!) => 400
    const swNoIfMatch = await postSwitchModel(
      makeReq(`/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'idem_p17_sw' },
        body: { operationId: 'op_p17_sw_01', targetModelId: 'enterprise-gpt-4.1' },
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(swNoIfMatch.status).toBe(412);

    const swNoIdem = await postSwitchModel(
      makeReq(`/api/v1/conversations/${convId}/switch-model`, {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'if-match': '"v1"' },
        body: { operationId: 'op_p17_sw_02', targetModelId: 'enterprise-gpt-4.1' },
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(swNoIdem.status).toBe(400);

    // 4. POST /api/v1/conversations/[id]/reopen -> missing If-Match => 412; missing Idempotency-Key => 400
    const reopenNoIfMatch = await postReopen(
      makeReq(`/api/v1/conversations/${convId}/reopen`, {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'idem_p17_reopen' },
        body: { operationId: 'op_p17_reopen_01', mode: 'reopen_thread', reason: 'test' },
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(reopenNoIfMatch.status).toBe(412);

    const reopenNoIdem = await postReopen(
      makeReq(`/api/v1/conversations/${convId}/reopen`, {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'if-match': '"v1"' },
        body: { operationId: 'op_p17_reopen_02', mode: 'reopen_thread', reason: 'test' },
      }),
      { params: Promise.resolve({ id: convId }) },
    );
    expect(reopenNoIdem.status).toBe(400);

    // 5. POST /api/v1/work-items/[id]/review -> missing If-Match => 412; missing Idempotency-Key => 400
    const reviewBody = {
      action: 'spawn_round',
      operationId: 'op_p17_rev_01',
      artifactId: 'art_alpha_v1',
      artifactVersion: 1,
      artifactSha256: 'c'.repeat(64),
      sanitizedArtifactSummary: 'Summary',
      authorActorId: 'unauthorized_c',
      seats: {
        RV1: { reviewerActorId: 'approver_a', claimedModel: 'm1' },
        RV2: { reviewerActorId: 'reviewer_b', claimedModel: 'm2' },
        RV3: { reviewerActorId: 'single_sme_owner', claimedModel: 'm3' },
      },
    };
    const revNoIfMatch = await postReview(
      makeReq('/api/v1/work-items/wi_alpha_001/review', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'idem_p17_rev' },
        body: reviewBody,
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(revNoIfMatch.status).toBe(412);

    const revNoIdem = await postReview(
      makeReq('/api/v1/work-items/wi_alpha_001/review', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'if-match': '"v1"' },
        body: reviewBody,
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(revNoIdem.status).toBe(400);

    // 6. POST /api/v1/releases -> missing If-Match => 412; missing Idempotency-Key => 400
    const releaseBody = {
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: {
        serviceName: '合成服务',
        requiredInputs: ['清单'],
        deliverableScope: '单页',
      },
      checklist: {
        serviceNameApproved: true,
        requiredInputsApproved: true,
        deliverableScopeApproved: true,
        expiresAtReviewed: true,
      },
      reviewerActorId: 'reviewer_b',
      stage1Confirmation: {
        confirmationId: 'c1_p17',
        actorId: 'approver_a',
        stage: 1,
        actionSummary: '核认',
        confirmedAt: '2026-12-28T06:00:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'c2_p17',
        actorId: 'reviewer_b',
        stage: 2,
        actionSummary: '复核',
        confirmedAt: '2026-12-28T06:01:00.000Z',
      },
    };
    const relNoIfMatch = await postReleases(
      makeReq('/api/v1/releases', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'idem_p17_rel' },
        body: releaseBody,
      }),
    );
    expect(relNoIfMatch.status).toBe(412);

    const relNoIdem = await postReleases(
      makeReq('/api/v1/releases', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'if-match': '"v1"' },
        body: releaseBody,
      }),
    );
    expect(relNoIdem.status).toBe(400);

    // 7. POST /api/v1/metering/reservations/[id]/manual-close -> missing If-Match => 412; missing Idempotency-Key => 400
    const mcBody = {
      riskAcceptanceNote: '远端超时风险承担确认说明，保持预占锁定。',
      unknownCostUpperBoundMicros: 4_600_000,
    };
    const mcNoIfMatch = await postManualClose(
      makeReq('/api/v1/metering/reservations/res_c02_pending_001/manual-close', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'idem_p17_mc' },
        body: mcBody,
      }),
      { params: Promise.resolve({ id: 'res_c02_pending_001' }) },
    );
    expect(mcNoIfMatch.status).toBe(412);

    const mcNoIdem = await postManualClose(
      makeReq('/api/v1/metering/reservations/res_c02_pending_001/manual-close', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'if-match': '"v1"' },
        body: mcBody,
      }),
      { params: Promise.resolve({ id: 'res_c02_pending_001' }) },
    );
    expect(mcNoIdem.status).toBe(400);

    // 8. POST /api/v1/inbox/[id]/read -> missing If-Match => 412; missing Idempotency-Key => 400
    const inboxNoIfMatch = await postInboxRead(
      makeReq('/api/v1/inbox/inb_alpha_approver_001/read', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'idempotency-key': 'test-key-inbox' },
      }),
      { params: Promise.resolve({ id: 'inb_alpha_approver_001' }) },
    );
    expect(inboxNoIfMatch.status).toBe(412);

    const inboxNoIdem = await postInboxRead(
      makeReq('/api/v1/inbox/inb_alpha_approver_001/read', {
        method: 'POST',
        cookie: cookieHeader,
        headers: { 'if-match': '"v1"' },
      }),
      { params: Promise.resolve({ id: 'inb_alpha_approver_001' }) },
    );
    expect(inboxNoIdem.status).toBe(400);
  });

  it('P1-8: forbids silent in-memory fallback for L0 invalidation when DATABASE_URL is configured and PG fails (throws 503 PgL0FastPathUnavailableError)', async () => {
    const runtime = resetRuntimeState();
    const actor = runtime.getActor('approver_a')!;

    // Point DATABASE_URL & DATABASE_URL_TEST to an unreachable port -> MUST fail closed with 503 PgL0FastPathUnavailableError (NEVER fall back to in_memory_deterministic!)
    process.env.DATABASE_URL = 'postgresql://invalid:invalid@127.0.0.1:1/nonexistent_db';
    process.env.DATABASE_URL_TEST =
      'postgresql://invalid:invalid@127.0.0.1:1/nonexistent_db';
    await closeCachedAppPool();

    await expect(
      executePgL0InvalidationForActor({
        actor,
        opportunityId: 'opp_alpha_001',
        authorizedOpportunityIds: ['opp_alpha_001'],
        canViewHiddenDependents: false,
        triggerReason: 'evidence_revised',
        ifMatchEvidenceVersion: 1,
        requestId: 'req_p18_no_fallback',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof PgL0FastPathUnavailableError &&
        err.status === 503 &&
        err.code === 'PG_L0_FAST_PATH_UNAVAILABLE'
      );
    });

    await closeCachedAppPool();
  });
});
