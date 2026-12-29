#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Local launcher for Plane 1 Runtime Server (`127.0.0.1`), usable standalone
 * or spawned by Tauri 2 Desktop (`PLANE1_PORT=0`, `PLANE1_BOOTSTRAP_JSON_STDOUT=1`).
 * Never prints `sessionToken` or `humanConfirmToken` to stdout/stderr or HTML.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Plane1RuntimeServer } from '../src/server.ts';

function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) {
    return [
      'tauri://localhost',
      'http://tauri.localhost',
      'http://127.0.0.1:*',
      'http://localhost:*',
    ];
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function main(): Promise<void> {
  const rawPort = process.env.PLANE1_PORT;
  const parsedPort = rawPort !== undefined ? Number(rawPort) : 4310;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 4310;
  const dataDir = process.env.PLANE1_DATA_DIR;
  const repoRoot = process.env.PLANE1_REPO_ROOT;
  const allowedOrigins = parseAllowedOrigins(process.env.PLANE1_ALLOWED_ORIGINS);
  const serveHostApp = process.env.PLANE1_SERVE_HOST_APP !== '0';
  const emitJsonLine = process.env.PLANE1_BOOTSTRAP_JSON_STDOUT === '1';

  const gitAllowedBaseDirs: string[] = [];
  if (repoRoot && fs.existsSync(repoRoot)) {
    gitAllowedBaseDirs.push(path.dirname(path.resolve(repoRoot)));
    gitAllowedBaseDirs.push(path.resolve(repoRoot));
  }
  if (dataDir) {
    gitAllowedBaseDirs.push(path.resolve(dataDir));
  }

  const rawParentPid = process.env.OPCORBIT_PARENT_PID;
  const parsedParentPid =
    rawParentPid && /^\d+$/.test(rawParentPid.trim())
      ? Number(rawParentPid.trim())
      : undefined;
  const parentPid =
    parsedParentPid && Number.isInteger(parsedParentPid) && parsedParentPid > 1
      ? parsedParentPid
      : undefined;

  const server = new Plane1RuntimeServer({
    host: '127.0.0.1',
    port,
    dataDir,
    sessionToken: process.env.PLANE1_SESSION_TOKEN || undefined,
    humanConfirmToken: process.env.PLANE1_HUMAN_CONFIRM_TOKEN || undefined,
    humanConfirmHmacSecret:
      process.env.PLANE1_HUMAN_CONFIRM_HMAC_SECRET || undefined,
    requireSignedHumanTicket:
      process.env.PLANE1_REQUIRE_SIGNED_HUMAN_TICKET === '1',
    parentPid,
    onParentDead: () => {
      process.exit(0);
    },
    allowedOrigins,
    gitAllowedBaseDirs:
      gitAllowedBaseDirs.length > 0 ? gitAllowedBaseDirs : undefined,
    serveHostApp,
  });

  if (repoRoot && fs.existsSync(path.join(repoRoot, '.git'))) {
    try {
      const resolvedRoot = path.resolve(repoRoot);
      const repo = await server.repoRegistry.registerRepo({
        tenantId: server.tenantId,
        name: path.basename(resolvedRoot),
        rootPath: resolvedRoot,
        worktreeBaseDir: path.join(server.dataDir, 'worktrees'),
      });
      await server.gitRepository.createWorktree({
        tenantId: server.tenantId,
        repoId: repo.id,
        worktreePath: resolvedRoot,
        branchName: 'current',
        baseRef: 'HEAD',
        headSha: null,
        isMainWorktree: true,
      });
    } catch {
      // Non-fatal if repo registration fails (e.g. non-git data dir)
    }
  }

  const addr = await server.start();

  if (emitJsonLine) {
    // Strictly non-secret readiness signal for Tauri Rust parent process
    process.stdout.write(
      JSON.stringify({
        ready: true,
        host: addr.host,
        port: addr.port,
        url: addr.url,
        pid: process.pid,
      }) + '\n',
    );
  } else {
    console.log(`[plane1-cockpit-runtime] Listening on ${addr.url}`);
    console.log(
      `[plane1-cockpit-runtime] Health (authenticated): ${addr.url}/api/plane1/health`,
    );
    console.log(
      `[plane1-cockpit-runtime] Out-of-band session token issued (never embedded in GET / HTML).`,
    );
  }

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}

void main();
