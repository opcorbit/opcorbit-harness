/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Dynamic runtime loader & narrow structural interface for `Plane1RuntimeServer`.
 * Keeps root Next.js `tsc --noEmit` cleanly decoupled from server-only driver
 * packages while executing the exact real `Plane1RuntimeServer` class at runtime.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from './pg18-cluster.ts';

export interface FixtureDecisionAttempt {
  readonly outcome: string;
  readonly selectedOptionIds?: readonly string[] | null;
}

export interface FixtureDecisionStore {
  hasCard(cardId: string): boolean;
  createCard(input: {
    readonly id: string;
    readonly botId: string;
    readonly runId: string;
    readonly taskId: string;
    readonly title: string;
    readonly summary: string;
    readonly targetLabel?: string;
    readonly requiresDoubleConfirm?: boolean;
    readonly options: readonly {
      readonly id: string;
      readonly label: string;
      readonly description?: string;
    }[];
  }): unknown;
  markRead(input: { readonly cardId: string; readonly actorId: string }): unknown;
  advancePolicyEpoch(nextEpoch: number, reason: string): number;
  getDecisionAttempts(cardId: string): readonly FixtureDecisionAttempt[];
}

export interface Wb30FixtureRuntimeServer {
  readonly decisionStore: FixtureDecisionStore;
  start(): Promise<{ readonly host: string; readonly port: number; readonly url: string } | null>;
  stop(): Promise<void>;
}

export type Plane1RuntimeServerCtor = new (
  options: Readonly<Record<string, unknown>>,
) => Wb30FixtureRuntimeServer;

let cachedCtor: Plane1RuntimeServerCtor | null = null;

export async function loadPlane1RuntimeServerCtor(): Promise<Plane1RuntimeServerCtor> {
  if (cachedCtor) {
    return cachedCtor;
  }
  const serverModulePath = path.join(
    REPO_ROOT,
    'packages',
    'plane1-cockpit-runtime',
    'src',
    'server.ts',
  );
  const mod = (await import(pathToFileURL(serverModulePath).href)) as {
    Plane1RuntimeServer: Plane1RuntimeServerCtor;
  };
  cachedCtor = mod.Plane1RuntimeServer;
  return cachedCtor;
}
