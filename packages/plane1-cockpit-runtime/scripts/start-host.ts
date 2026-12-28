#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Local launcher for Plane 1 Runtime Server + Thin Host Cockpit UI (`127.0.0.1`).
 */

import { Plane1RuntimeServer } from '../src/server.ts';

async function main(): Promise<void> {
  const port = Number(process.env.PLANE1_PORT ?? '4310');
  const dataDir = process.env.PLANE1_DATA_DIR;

  const server = new Plane1RuntimeServer({
    host: '127.0.0.1',
    port: Number.isFinite(port) ? port : 4310,
    dataDir,
    serveHostApp: true,
  });

  const addr = await server.start();
  console.log(`[plane1-cockpit-runtime] Listening on ${addr.url}`);
  console.log(
    `[plane1-cockpit-runtime] Health (authenticated): ${addr.url}/api/plane1/health`,
  );
  console.log(
    `[plane1-cockpit-runtime] Out-of-band session token issued (never embedded in GET / HTML).`,
  );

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
