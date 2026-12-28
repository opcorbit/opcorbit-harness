#!/usr/bin/env node
/**
 * OpcOrbit One-Click Local BYOS Self-Use Launcher (`pnpm start:byos-local`):
 * - Strictly binds ONLY to loopback `127.0.0.1:3000` via shared `assertByosLoopbackHost` (P1-5).
 * - Automatically enables `OPCORBIT_BYOS_LOCAL_CLI=1` (`official_cli_byos` Seatbelt sandbox).
 * - P1-4: ZERO hardcoded passcodes in source or stdout logs! Uses explicit env credentials
 *   when provided, or generates CSPRNG per-run ephemeral passcodes written ONLY to an
 *   owner-exclusive `0600` temp file that is automatically unlinked on exit.
 * - P1-3: Shares the exact same sandboxed, zero-network, env-scrubbed version probe
 *   (`probeLocalByosCliStatus`) used by `GET /api/v1/byos/status` (zero LLM calls).
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertByosLoopbackHost,
  startProductionServing,
} from './start-serving.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const requireFromHere = createRequire(import.meta.url);

const LOOPBACK_ONLY_HOST = '127.0.0.1';
const DEFAULT_LOCAL_PORT = 3000;

export function assertLoopbackHostOnly(rawHost) {
  return assertByosLoopbackHost(rawHost ?? LOOPBACK_ONLY_HOST, true);
}

function loadSharedLocalCliModule() {
  const { register } = requireFromHere('tsx/cjs/api');
  register();
  return requireFromHere(path.join(ROOT_DIR, 'src/delegation/common/local-cli.ts'));
}

function probeTcpPort(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function readPgPortFromLocalConfig() {
  const envFile = path.join(
    os.homedir(),
    '.config',
    'opcorbit-harness',
    'pg-dev.env',
  );
  if (!fs.existsSync(envFile)) return null;
  try {
    const raw = fs.readFileSync(envFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('PGPORT=')) {
        const parsed = Number.parseInt(trimmed.slice('PGPORT='.length).trim(), 10);
        if (Number.isInteger(parsed) && parsed > 0) return parsed;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * P1-4: Generates fresh CSPRNG per-run passcodes (NEVER hardcoded in source or printed to stdout)
 * and persists them ONLY to an owner-exclusive `0600` temp file inside an `0700` dir.
 */
export function createEphemeralCredentialsFile(baseTmpDir = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(baseTmpDir, 'opcorbit-byos-creds-'));
  fs.chmodSync(dir, 0o700);
  const filePath = path.join(dir, 'ephemeral-passcodes.json');
  const passcodes = {
    approver_a: randomBytes(18).toString('base64url'),
    reviewer_b: randomBytes(18).toString('base64url'),
    unauthorized_c: randomBytes(18).toString('base64url'),
    single_sme_owner: randomBytes(18).toString('base64url'),
  };
  fs.writeFileSync(filePath, `${JSON.stringify(passcodes, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.chmodSync(filePath, 0o600);
  return {
    dir,
    filePath,
    passcodesJson: JSON.stringify(passcodes),
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}

export async function launchByosLocalSelfUse(options = {}) {
  const host = assertLoopbackHostOnly(options.host ?? process.env.HOST);
  const port = Number(options.port ?? process.env.PORT ?? DEFAULT_LOCAL_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid local port: ${String(port)}`);
  }

  // P2-1: Injectable build check so clean `git archive` tests run without prebuilding `.next/BUILD_ID`
  if (typeof options.checkBuildReady === 'function') {
    await options.checkBuildReady();
  } else {
    const buildIdPath = path.join(ROOT_DIR, '.next', 'BUILD_ID');
    if (!fs.existsSync(buildIdPath)) {
      throw new Error(
        'Missing Next.js production build (.next/BUILD_ID). Please run `pnpm run build` first.',
      );
    }
  }

  // P2-1: Injectable non-intrusive local PG 18 readiness check (zero secret printing)
  let configuredPgPort = 5432;
  let pgConfiguredReachable = false;
  if (typeof options.checkPgReady === 'function') {
    const pgCheck = await options.checkPgReady();
    configuredPgPort = pgCheck?.configuredPgPort ?? 5432;
    pgConfiguredReachable = Boolean(pgCheck?.reachable);
  } else {
    configuredPgPort =
      (process.env.PGPORT ? Number.parseInt(process.env.PGPORT, 10) : null) ??
      readPgPortFromLocalConfig() ??
      5432;
    const pg5432Reachable = await probeTcpPort('127.0.0.1', 5432);
    pgConfiguredReachable =
      configuredPgPort === 5432
        ? pg5432Reachable
        : await probeTcpPort('127.0.0.1', configuredPgPort);
  }

  // Owner Mandate (e2022): Strict zero-relaxation — ONLY codex strict sandbox retained; agy is disabled (0 spawn)!
  // P1-3 + D02 + D03 + P2-1: Injectable client probe defaulting to shared publisher-verified probe
  const status =
    typeof options.probeClients === 'function'
      ? await options.probeClients({ host })
      : await loadSharedLocalCliModule().probeLocalByosCliStatus(
          {
            ...process.env,
            HOST: host,
            OPCORBIT_PUBLIC_BIND_HOST: host,
            OPCORBIT_BYOS_LOCAL_CLI: '1',
          },
          { forceProbe: true },
        );

  // P1-5 + D13: Install unified resource cleanup manager + AbortController BEFORE allocating 0600 credentials or child!
  const startupAbortController = new AbortController();
  const cleanups = [];
  let childCleanupFn = null;
  let cleanupPromise = null;
  const runAllCleanups = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (!startupAbortController.signal.aborted) {
        startupAbortController.abort();
      }
      let childCleanupErr = null;
      // P1-5 + P2-4: Always await shared child cleanup promise (TERM -> KILL -> supervised exit/ESRCH),
      // clean 0600 credentials unconditionally, and NEVER swallow unconfirmed child exit errors!
      if (childCleanupFn) {
        try {
          await childCleanupFn();
        } catch (err) {
          childCleanupErr = err;
        }
      }
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          await cleanups[i]();
        } catch {
          // best-effort credential/temp cleanup
        }
      }
      if (childCleanupErr) {
        throw childCleanupErr;
      }
    })();
    return cleanupPromise;
  };

  const onStartupSignal = () => {
    if (!startupAbortController.signal.aborted) {
      startupAbortController.abort();
    }
    void runAllCleanups().then(
      () => process.exit(130),
      (err) => {
        console.error(
          `[opcorbit-byos-local] Shutdown failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      },
    );
  };
  if (options.registerSignals !== false) {
    process.once('SIGINT', onStartupSignal);
    process.once('SIGTERM', onStartupSignal);
  }
  const detachStartupSignals = () => {
    process.off('SIGINT', onStartupSignal);
    process.off('SIGTERM', onStartupSignal);
  };

  // P1-4: Use explicit env credentials OR generate high-entropy CSPRNG ephemeral passcodes in 0600 temp file
  const explicitEnvPasscodes = process.env.OPCORBIT_ACTOR_PASSCODES_JSON?.trim();
  const ephemeralCreds = explicitEnvPasscodes
    ? null
    : createEphemeralCredentialsFile(options.credentialsBaseDir);
  if (ephemeralCreds) {
    cleanups.push(() => ephemeralCreds.cleanup());
  }
  const actorPasscodesJson =
    explicitEnvPasscodes || ephemeralCreds.passcodesJson;

  // P1-1: Pass discovered local PG port(s) to sandbox deny list
  const extraDeniedPgPorts = Array.from(
    new Set([5432, configuredPgPort].filter((p) => Number.isInteger(p) && p > 0)),
  ).join(',');

  const startServingFn = options.startServingImpl ?? startProductionServing;
  let handle;
  try {
    handle = await startServingFn({
      publicHost: host,
      publicPort: port,
      byosLocalCli: true,
      actorPasscodesJson,
      byosExtraDeniedPgPorts: extraDeniedPgPorts,
      registerStartupSignals: false,
      abortSignal: options.abortSignal ?? startupAbortController.signal,
      nextBin: options.nextBin,
      nextArgs: options.nextArgs,
      childGraceTimeoutMs: options.childGraceTimeoutMs,
      // P1-5: Register child cleanup immediately on spawn (BEFORE waitForReady finishes!)
      onChildCleanupRegistered: (fn) => {
        childCleanupFn = fn;
      },
    });
    // D13: Capture original handle.shutdown BEFORE overwriting handle.shutdown = runAllCleanups!
    const originalShutdown =
      typeof handle?.shutdown === 'function'
        ? handle.shutdown.bind(handle)
        : null;
    if (originalShutdown && originalShutdown !== childCleanupFn) {
      childCleanupFn = originalShutdown;
    }
  } catch (err) {
    detachStartupSignals();
    await runAllCleanups();
    throw err;
  }

  detachStartupSignals();
  handle.shutdown = runAllCleanups;
  handle.ephemeralCredentialsFilePath = ephemeralCreds?.filePath ?? null;

  const loginUrl = `http://${host}:${handle.publicPort}/login`;
  const adminUrl = `http://${host}:${handle.publicPort}/admin`;
  const assistantUrl = `http://${host}:${handle.publicPort}/assistant`;
  const codexInfo = status.clients.codex;

  console.log('');
  console.log('========================================================================');
  console.log('  OpcOrbit Harness · 本机 BYOS 内部自用联调服务已就绪（仅限 127.0.0.1）');
  console.log('========================================================================');
  console.log(`  登录入口  : ${loginUrl}`);
  console.log(`  管理后台  : ${adminUrl}`);
  console.log(`  主助手页  : ${assistantUrl}`);
  console.log(
    '  BYOS 策略 : 严守零放开 · 仅保留 codex 严格沙箱 (official_cli_byos · 0 bind / 0 keychain / 0 sh · agy 已禁行)',
  );
  console.log(
    `  PG 18 状态: ${
      pgConfiguredReachable
        ? `127.0.0.1:${configuredPgPort} 已连通（已加入沙箱端口硬拒清单）`
        : `未检测到 127.0.0.1:${configuredPgPort} 监听（当前以内存确定性状态运行）`
    }`,
  );
  console.log(
    `  codex CLI : ${codexInfo.ready ? `已就绪 (${codexInfo.version} · 官方签名/摘要已核验) · 账号登录态委托给官方 CLI` : `未就绪 (${codexInfo.errorCode ?? 'UNKNOWN'})`}`,
  );
  console.log(
    '  agy CLI   : 已按零放开策略禁行 (AGY_STRICT_SANDBOX_DISABLED · 0 外部进程探测/执行)',
  );
  if (ephemeralCreds) {
    console.log('  ----------------------------------------------------------------------');
    console.log('  本次启动已生成一次性高熵随机口令（未在源码硬编码，亦不输出至终端日志）：');
    console.log(`    属主只读凭证文件 (0600): ${ephemeralCreds.filePath}`);
    console.log('    退出服务时将自动销毁该临时凭证文件。');
  }
  console.log('  ----------------------------------------------------------------------');
  console.log(
    '  安全声明  : 内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
  );
  console.log('========================================================================');
  console.log('');

  return handle;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectEntry) {
  let activeHandle = null;
  let pendingSignal = false;
  let shuttingDown = false;
  const runReadyShutdown = () => {
    if (!activeHandle || shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      let exitCode = 0;
      try {
        await activeHandle.shutdown();
      } catch (err) {
        exitCode = 1;
        console.error(
          '[opcorbit-byos-local] 关闭失败:',
          err instanceof Error ? err.message : err,
        );
      } finally {
        process.exit(exitCode);
      }
    })();
  };
  const onDirectSignal = () => {
    pendingSignal = true;
    if (activeHandle) {
      runReadyShutdown();
    }
  };
  process.once('SIGINT', onDirectSignal);
  process.once('SIGTERM', onDirectSignal);

  launchByosLocalSelfUse()
    .then((handle) => {
      activeHandle = handle;
      if (pendingSignal) {
        runReadyShutdown();
      }
    })
    .catch((err) => {
      console.error(
        '[opcorbit-byos-local] 启动失败:',
        err instanceof Error ? err.message : err,
      );
      process.exit(1);
    });
}
