/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A4 · F4 State Separation & Capability Policy Engine.
 *
 * Strictly separates `lifecycle`, `runtime`, `capabilities`, and `unavailableReason`:
 * - Unrecognized or missing lifecycle/runtime NEVER defaults to `active`/`idle`; it maps to `unknown`.
 * - An `active` bot whose runtime is `offline`, `blocked`, `error`, or `unknown` keeps
 *   `lifecycle === 'active'` (never mislabeled paused/deactivated) while `capabilities.canStart === false`
 *   with an explicit `unavailableReason`.
 * - `unknown` lifecycle fails closed on all capabilities (`canStart/canEdit/canPause/canResume/canCopy = false`).
 */

import type {
  BotCapabilities,
  BotLifecycleState,
  BotRuntimeState,
  GetBotsResult,
  Wb30ActorRole,
  Wb30BotSummary,
  Wb30Space,
} from '../core/contracts.ts';

export const BOT_LIFECYCLE_STATES = Object.freeze([
  'active',
  'draft',
  'paused',
  'deactivated',
  'unknown',
] as const satisfies readonly BotLifecycleState[]);

export const BOT_RUNTIME_STATES = Object.freeze([
  'idle',
  'running',
  'waiting_human',
  'offline',
  'error',
  'blocked',
  'unknown',
] as const satisfies readonly BotRuntimeState[]);

export type BotUnavailableReasonCode =
  | 'lifecycle_unknown_pending_verification'
  | 'lifecycle_draft_requires_authorization'
  | 'lifecycle_paused'
  | 'lifecycle_deactivated'
  | 'runtime_offline'
  | 'runtime_blocked'
  | 'runtime_error'
  | 'runtime_unknown_pending_verification'
  | 'read_only_role'
  | 'actor_not_authorized';

const LIFECYCLE_SET: ReadonlySet<string> = new Set(BOT_LIFECYCLE_STATES);
const RUNTIME_SET: ReadonlySet<string> = new Set(BOT_RUNTIME_STATES);
const STARTABLE_RUNTIME_SET: ReadonlySet<BotRuntimeState> = new Set<BotRuntimeState>([
  'idle',
  'running',
  'waiting_human',
]);

/**
 * Normalizes any raw lifecycle input strictly without prototype lookup.
 * Missing or unrecognized values ALWAYS map to `'unknown'`, never `'active'`.
 */
export function normalizeBotLifecycle(raw: unknown): BotLifecycleState {
  if (typeof raw === 'string' && LIFECYCLE_SET.has(raw)) {
    return raw as BotLifecycleState;
  }
  return 'unknown';
}

/**
 * Normalizes any raw runtime input strictly without prototype lookup.
 * Missing or unrecognized values ALWAYS map to `'unknown'`, never `'idle'`.
 */
export function normalizeBotRuntime(raw: unknown): BotRuntimeState {
  if (typeof raw === 'string' && RUNTIME_SET.has(raw)) {
    return raw as BotRuntimeState;
  }
  return 'unknown';
}

export function isWriterRole(role: Wb30ActorRole): boolean {
  return role === 'owner' || role === 'member';
}

export type EvaluateBotCapabilitiesInput = Readonly<{
  lifecycle: unknown;
  runtime: unknown;
  actorRole: Wb30ActorRole;
  policyAuthorized?: boolean;
}>;

export type EvaluatedBotState = Readonly<{
  lifecycle: BotLifecycleState;
  runtime: BotRuntimeState;
  capabilities: BotCapabilities;
}>;

/**
 * Deterministic F4 capability matrix evaluator.
 */
export function evaluateBotCapabilities(
  input: EvaluateBotCapabilitiesInput,
): EvaluatedBotState {
  const lifecycle = normalizeBotLifecycle(input.lifecycle);
  const runtime = normalizeBotRuntime(input.runtime);
  const authorized = input.policyAuthorized !== false;
  const writer = isWriterRole(input.actorRole);

  let botStartable = false;
  let botReason: BotUnavailableReasonCode | null = null;

  switch (lifecycle) {
    case 'unknown':
      botStartable = false;
      botReason = 'lifecycle_unknown_pending_verification';
      break;
    case 'draft':
      botStartable = false;
      botReason = 'lifecycle_draft_requires_authorization';
      break;
    case 'paused':
      botStartable = false;
      botReason = 'lifecycle_paused';
      break;
    case 'deactivated':
      botStartable = false;
      botReason = 'lifecycle_deactivated';
      break;
    case 'active':
      if (STARTABLE_RUNTIME_SET.has(runtime)) {
        botStartable = true;
        botReason = null;
      } else if (runtime === 'offline') {
        botStartable = false;
        botReason = 'runtime_offline';
      } else if (runtime === 'blocked') {
        botStartable = false;
        botReason = 'runtime_blocked';
      } else if (runtime === 'error') {
        botStartable = false;
        botReason = 'runtime_error';
      } else {
        botStartable = false;
        botReason = 'runtime_unknown_pending_verification';
      }
      break;
  }

  const canStart = authorized && writer && botStartable;
  const canEdit =
    authorized && writer && lifecycle !== 'deactivated' && lifecycle !== 'unknown';
  const canPause = authorized && writer && lifecycle === 'active';
  const canResume = authorized && writer && lifecycle === 'paused';
  const canCopy = authorized && writer && lifecycle !== 'unknown';

  let unavailableReason: BotUnavailableReasonCode | null = null;
  if (!authorized) {
    unavailableReason = 'actor_not_authorized';
  } else if (botReason !== null) {
    unavailableReason = botReason;
  } else if (!writer) {
    unavailableReason = 'read_only_role';
  }

  return Object.freeze({
    lifecycle,
    runtime,
    capabilities: Object.freeze({
      canStart,
      canEdit,
      canPause,
      canResume,
      canCopy,
      unavailableReason,
    }),
  });
}

/**
 * Computes strictly separated F4 counts (`active` vs `startable` vs `paused`/`deactivated`/`draft`/`unknown`).
 * Guarantees:
 * - `active + draft + paused + deactivated + unknown === items.length`
 * - `startable <= active`
 */
export function computeBotCounts(
  items: readonly Wb30BotSummary[],
): GetBotsResult['counts'] {
  let active = 0;
  let draft = 0;
  let paused = 0;
  let deactivated = 0;
  let unknown = 0;
  let startable = 0;

  for (const item of items) {
    switch (item.lifecycle) {
      case 'active':
        active += 1;
        break;
      case 'draft':
        draft += 1;
        break;
      case 'paused':
        paused += 1;
        break;
      case 'deactivated':
        deactivated += 1;
        break;
      case 'unknown':
        unknown += 1;
        break;
    }
    if (item.capabilities.canStart) {
      startable += 1;
    }
  }

  return Object.freeze({
    active,
    draft,
    paused,
    deactivated,
    unknown,
    startable,
  });
}

export function normalizeSearchText(text: string): string {
  return text.normalize('NFKC').trim().toLowerCase();
}

/**
 * Canonicalizes a bot display name to block confusable full-width/zero-width impersonation.
 */
export function canonicalBotName(name: string): string {
  return normalizeSearchText(name.replace(/[\u200B-\u200D\uFEFF]/g, '')).replace(
    /\s+/g,
    ' ',
  );
}

export function sameWb30Space(a: Wb30Space, b: Wb30Space): boolean {
  if (a.kind === 'personal') {
    return b.kind === 'personal';
  }
  return b.kind === 'project' && a.projectId === b.projectId;
}

export function wb30SpaceKey(space: Wb30Space): string {
  return space.kind === 'personal' ? 'personal' : `project:${space.projectId}`;
}
