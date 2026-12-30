/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Regression tests for Issue #8:
 * `/api/plane1/health` must omit `@opcorbit/plane1-automation-daemon` from
 * `packagesWired` in isolated (`ip01`) mode while retaining it in standard mode.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PLANE1_SESSION_TOKEN_HEADER,
  Plane1RuntimeServer,
  type Plane1RuntimeHealthResponse,
} from '../src/index.ts';
import { prepareIp01Host } from '../src/ip01-isolation.ts';

const AUTOMATION_DAEMON_PACKAGE = '@opcorbit/plane1-automation-daemon';
const EXPECTED_ISOLATED_PACKAGES = [
  '@opcorbit/plane1-byos-drivers',
  '@opcorbit/plane1-runtime-guard',
  '@opcorbit/plane1-git-worktree',
  '@opcorbit/plane1-browser-ops',
  '@opcorbit/plane1-cockpit-ui',
  '@opcorbit/plane1-isolation-and-bots',
  '@opcorbit/plane1-remote-and-push',
] as const;

const activeServers: Plane1RuntimeServer[] = [];
const activeHosts: Array<Awaited<ReturnType<typeof prepareIp01Host>>> = [];
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createStubPool(): Pool {
  return {
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Pool;
}

afterEach(async () => {
  for (const server of activeServers.splice(0).reverse()) {
    await server.stop();
  }
  for (const host of activeHosts.splice(0).reverse()) {
    await host.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('GET /api/plane1/health packagesWired', () => {
  it('omits @opcorbit/plane1-automation-daemon in isolated (ip01) mode', async () => {
    const root = createTempDir('opcorbit-issue8-isolated-');
    const identity = {
      deploymentId: 'issue8-isolated-deployment',
      nodeId: 'issue8-isolated-node',
      hostId: os.hostname(),
      root,
      runtimeUrl: 'http://127.0.0.1:19610',
      pgIdentity: '18:opcorbit_issue8_test',
    };
    const host = await prepareIp01Host(
      {
        identity,
        port: 19610,
        pgUrl: 'postgresql://127.0.0.1/opcorbit_issue8_test',
      },
      async () => ({
        evidence: { pgIdentity: identity.pgIdentity, nodes: [identity] },
        release: async () => {},
      }),
    );
    activeHosts.push(host);

    const server = new Plane1RuntimeServer({
      dataDir: root,
      serveHostApp: false,
      ip01: {
        host,
        pool: createStubPool(),
        projectId: 'proj_issue8_isolated',
      },
    });
    activeServers.push(server);
    const addr = await server.start();

    const response = await fetch(`${addr.url}/api/plane1/health`);
    expect(response.status).toBe(200);
    const health = (await response.json()) as Plane1RuntimeHealthResponse;

    expect(health.ok).toBe(true);
    expect(health.plane).toBe('plane1');
    expect(health.ip01).toMatchObject({
      state: 'ready',
      channels: ['offline-stub'],
    });
    expect(health.packagesWired).not.toContain(AUTOMATION_DAEMON_PACKAGE);
    expect(health.packagesWired).toEqual([...EXPECTED_ISOLATED_PACKAGES]);
  });

  it('retains @opcorbit/plane1-automation-daemon in standard mode', async () => {
    const dataDir = createTempDir('opcorbit-issue8-standard-');
    const server = new Plane1RuntimeServer({
      dataDir,
      serveHostApp: false,
      quotaCollectors: [],
    });
    activeServers.push(server);
    const addr = await server.start();

    const response = await fetch(`${addr.url}/api/plane1/health`, {
      headers: {
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
    });
    expect(response.status).toBe(200);
    const health = (await response.json()) as Plane1RuntimeHealthResponse;

    expect(health.ok).toBe(true);
    expect(health.plane).toBe('plane1');
    expect(health.ip01).toBeUndefined();
    expect(health.packagesWired).toContain(AUTOMATION_DAEMON_PACKAGE);
    expect(health.packagesWired).toHaveLength(8);
  });
});
