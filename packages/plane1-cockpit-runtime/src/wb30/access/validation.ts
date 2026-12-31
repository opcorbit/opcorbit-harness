/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Strict prototype-pollution-free request & confirmation parsers for OOH-WB1230-BE-B2 ACCESS.
 */

import {
  wb30Err,
  wb30Ok,
  type Wb30Cmd,
  type Wb30Result,
  type Wb30Space,
  type Wb30ToolAccessMode,
} from '../core/contracts.ts';
import {
  WB30_FORBIDDEN_KEYS,
  isValidWb30Identifier,
  parseCmd,
  parseSpace,
} from '../core/schema.ts';
import {
  deduplicateWb30Spaces,
  isValidToolAccessMode,
  wb30SpaceKey,
} from './policy.ts';

export type NormalizedSkillChange = Readonly<{
  skillId: string;
  enabled: boolean;
}>;

export type NormalizedToolChange = Readonly<{
  toolId: string;
  mode: Wb30ToolAccessMode;
}>;

export type NormalizedPatchBotAccessInput = Readonly<{
  cmd: Wb30Cmd;
  botId: string;
  expectedPermissionRevision: string;
  skillChanges: readonly NormalizedSkillChange[];
  toolChanges: readonly NormalizedToolChange[];
  /** Null when caller omitted locationSpaces/locationIds (meaning keep current locations). */
  locationSpaces: readonly Wb30Space[] | null;
}>;

export type Wb30ActionConfirmation = Readonly<{
  confirmationId: string;
  actionId: string;
  actorId: string;
  botId: string;
  toolId: string;
  space: Wb30Space;
  confirmed: true;
  confirmedAt: string;
  permissionRevision?: string;
  expiresAt?: string;
  targetFingerprint?: string;
}>;

const ALLOWED_PATCH_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'expectedPermissionRevision',
  'skillChanges',
  'toolChanges',
  'locationSpaces',
  'locationIds',
]);

const ALLOWED_SKILL_CHANGE_KEYS: ReadonlySet<string> = new Set([
  'skillId',
  'id',
  'enabled',
]);

const ALLOWED_TOOL_CHANGE_KEYS: ReadonlySet<string> = new Set([
  'toolId',
  'id',
  'mode',
]);

const ALLOWED_CONFIRMATION_KEYS: ReadonlySet<string> = new Set([
  'confirmationId',
  'actionId',
  'actorId',
  'botId',
  'toolId',
  'space',
  'confirmed',
  'confirmedAt',
  'permissionRevision',
  'expiresAt',
  'targetFingerprint',
]);

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(WB30_FORBIDDEN_KEYS);
const MAX_GUARD_DEPTH = 32;

function findUnsafeKeyOrCycle(
  value: unknown,
  path: string,
  depth: number,
  ancestors: Set<object>,
): string | null {
  if (depth > MAX_GUARD_DEPTH) {
    return `${path} (max depth exceeded)`;
  }
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (ancestors.has(value)) {
    return `${path} (cyclic reference)`;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const hit = findUnsafeKeyOrCycle(value[i], `${path}[${i}]`, depth + 1, ancestors);
        if (hit !== null) return hit;
      }
      return null;
    }

    for (const forbidden of WB30_FORBIDDEN_KEYS) {
      if (Object.hasOwn(value, forbidden)) {
        return `${path}.${forbidden}`;
      }
    }

    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEY_SET.has(key)) {
        return `${path}.${key}`;
      }
      const child = (value as Record<string, unknown>)[key];
      const hit = findUnsafeKeyOrCycle(child, `${path}.${key}`, depth + 1, ancestors);
      if (hit !== null) return hit;
    }
    return null;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * DAG-safe prototype-pollution and true-cycle guard.
 * Rejects `__proto__`, `constructor`, `prototype`, and genuine cyclic references
 * while allowing shared frozen value references (e.g. reusing a frozen `Wb30Space` constant).
 */
export function assertAccessPayloadSafe(
  value: unknown,
  rootLabel = '$',
): Wb30Result<void> {
  const hit = findUnsafeKeyOrCycle(value, rootLabel, 0, new Set<object>());
  if (hit !== null) {
    return wb30Err(
      'VALIDATION_ERROR',
      `Rejected forbidden or unsafe object key at ${hit}.`,
      { details: { path: hit } },
    );
  }
  return wb30Ok(undefined);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function validateAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): Wb30Result<void> {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains unexpected key "${key}".`,
      );
    }
  }
  return wb30Ok(undefined);
}

export function parseAccessSpaceFromQuery(
  query: Readonly<Record<string, string>>,
): Wb30Result<Wb30Space | null> {
  const spaceKind = Object.hasOwn(query, 'space') ? query.space : undefined;
  const projectId = Object.hasOwn(query, 'projectId')
    ? query.projectId
    : undefined;

  if (spaceKind === undefined) {
    if (projectId !== undefined) {
      return wb30Err(
        'VALIDATION_ERROR',
        'projectId cannot be specified without space="project".',
      );
    }
    return wb30Ok(null);
  }

  if (spaceKind === 'personal') {
    if (projectId !== undefined) {
      return wb30Err(
        'VALIDATION_ERROR',
        'space="personal" must not specify projectId.',
      );
    }
    return parseSpace({ kind: 'personal' });
  }

  if (spaceKind === 'project') {
    return parseSpace({ kind: 'project', projectId });
  }

  return wb30Err(
    'VALIDATION_ERROR',
    'Query parameter "space" must be either "personal" or "project".',
  );
}

function parseLocationIdToSpace(raw: unknown, index: number): Wb30Result<Wb30Space> {
  if (typeof raw !== 'string') {
    return wb30Err(
      'VALIDATION_ERROR',
      `locationIds[${index}] must be a non-empty string.`,
    );
  }
  if (raw === 'personal') {
    return wb30Ok(Object.freeze({ kind: 'personal' as const }));
  }
  const projectId = raw.startsWith('project:') ? raw.slice('project:'.length) : raw;
  if (!isValidWb30Identifier(projectId) || projectId === 'personal') {
    return wb30Err(
      'VALIDATION_ERROR',
      `locationIds[${index}] must be "personal" or a valid project identifier.`,
    );
  }
  return wb30Ok(Object.freeze({ kind: 'project' as const, projectId }));
}

export function parsePatchBotAccessInput(
  rawBody: unknown,
  routeBotId?: string,
): Wb30Result<NormalizedPatchBotAccessInput> {
  const guard = assertAccessPayloadSafe(rawBody, 'patchBotAccess');
  if (!guard.ok) return guard;
  if (!isPlainRecord(rawBody)) {
    return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
  }

  const keyCheck = validateAllowedKeys(
    rawBody,
    ALLOWED_PATCH_KEYS,
    'patchBotAccess',
  );
  if (!keyCheck.ok) return keyCheck;

  const baseCmdRes = parseCmd({
    operationId: readOwn(rawBody, 'operationId'),
    space: readOwn(rawBody, 'space'),
    expectedRevision: readOwn(rawBody, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(rawBody, 'expectedPolicyEpoch'),
  });
  if (!baseCmdRes.ok) return baseCmdRes;
  const cmd = baseCmdRes.data;

  const bodyBotId = readOwn(rawBody, 'botId');
  const resolvedBotId = bodyBotId ?? routeBotId;
  if (!isValidWb30Identifier(resolvedBotId)) {
    return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
      operationId: cmd.operationId,
    });
  }
  if (
    routeBotId !== undefined &&
    bodyBotId !== undefined &&
    bodyBotId !== routeBotId
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Body botId must match route parameter :id.',
      { operationId: cmd.operationId },
    );
  }

  const rawExpectedPermRev = readOwn(rawBody, 'expectedPermissionRevision');
  let expectedPermissionRevision: string;
  if (rawExpectedPermRev !== undefined) {
    if (!isValidWb30Identifier(rawExpectedPermRev)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'expectedPermissionRevision must be a valid revision identifier.',
        { operationId: cmd.operationId },
      );
    }
    if (
      cmd.expectedRevision !== null &&
      cmd.expectedRevision !== rawExpectedPermRev
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        'expectedRevision and expectedPermissionRevision must match when both are provided.',
        { operationId: cmd.operationId },
      );
    }
    expectedPermissionRevision = rawExpectedPermRev;
  } else if (cmd.expectedRevision !== null) {
    expectedPermissionRevision = cmd.expectedRevision;
  } else {
    return wb30Err(
      'VALIDATION_ERROR',
      'expectedPermissionRevision is required for optimistic locking.',
      { operationId: cmd.operationId },
    );
  }

  // Parse skillChanges
  const rawSkillChanges = readOwn(rawBody, 'skillChanges');
  if (!Array.isArray(rawSkillChanges)) {
    return wb30Err('VALIDATION_ERROR', 'skillChanges must be an array.', {
      operationId: cmd.operationId,
    });
  }
  const seenSkills = new Set<string>();
  const skillChanges: NormalizedSkillChange[] = [];
  for (let i = 0; i < rawSkillChanges.length; i += 1) {
    const item = rawSkillChanges[i];
    if (!isPlainRecord(item)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `skillChanges[${i}] must be a plain object.`,
        { operationId: cmd.operationId },
      );
    }
    const itemKeys = validateAllowedKeys(
      item,
      ALLOWED_SKILL_CHANGE_KEYS,
      `skillChanges[${i}]`,
    );
    if (!itemKeys.ok) return itemKeys;

    const rawSkillId = readOwn(item, 'skillId');
    const rawAliasId = readOwn(item, 'id');
    if (
      rawSkillId !== undefined &&
      rawAliasId !== undefined &&
      rawSkillId !== rawAliasId
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        `skillChanges[${i}] has conflicting skillId and id values.`,
        { operationId: cmd.operationId },
      );
    }
    const skillId = rawSkillId ?? rawAliasId;
    if (!isValidWb30Identifier(skillId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `skillChanges[${i}].skillId must be a valid identifier.`,
        { operationId: cmd.operationId },
      );
    }
    if (seenSkills.has(skillId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `Duplicate skillId "${skillId}" in skillChanges.`,
        { operationId: cmd.operationId },
      );
    }
    const enabled = readOwn(item, 'enabled');
    if (typeof enabled !== 'boolean') {
      return wb30Err(
        'VALIDATION_ERROR',
        `skillChanges[${i}].enabled must be a boolean.`,
        { operationId: cmd.operationId },
      );
    }
    seenSkills.add(skillId);
    skillChanges.push(Object.freeze({ skillId, enabled }));
  }

  // Parse toolChanges
  const rawToolChanges = readOwn(rawBody, 'toolChanges');
  if (!Array.isArray(rawToolChanges)) {
    return wb30Err('VALIDATION_ERROR', 'toolChanges must be an array.', {
      operationId: cmd.operationId,
    });
  }
  const seenTools = new Set<string>();
  const toolChanges: NormalizedToolChange[] = [];
  for (let i = 0; i < rawToolChanges.length; i += 1) {
    const item = rawToolChanges[i];
    if (!isPlainRecord(item)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `toolChanges[${i}] must be a plain object.`,
        { operationId: cmd.operationId },
      );
    }
    const itemKeys = validateAllowedKeys(
      item,
      ALLOWED_TOOL_CHANGE_KEYS,
      `toolChanges[${i}]`,
    );
    if (!itemKeys.ok) return itemKeys;

    const rawToolId = readOwn(item, 'toolId');
    const rawAliasId = readOwn(item, 'id');
    if (
      rawToolId !== undefined &&
      rawAliasId !== undefined &&
      rawToolId !== rawAliasId
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        `toolChanges[${i}] has conflicting toolId and id values.`,
        { operationId: cmd.operationId },
      );
    }
    const toolId = rawToolId ?? rawAliasId;
    if (!isValidWb30Identifier(toolId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `toolChanges[${i}].toolId must be a valid identifier.`,
        { operationId: cmd.operationId },
      );
    }
    if (seenTools.has(toolId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `Duplicate toolId "${toolId}" in toolChanges.`,
        { operationId: cmd.operationId },
      );
    }
    const mode = readOwn(item, 'mode');
    if (!isValidToolAccessMode(mode)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `toolChanges[${i}].mode must be "allow", "confirm", or "deny".`,
        { operationId: cmd.operationId },
      );
    }
    seenTools.add(toolId);
    toolChanges.push(Object.freeze({ toolId, mode }));
  }

  // Parse locationSpaces or locationIds alias
  const hasLocationSpaces = Object.hasOwn(rawBody, 'locationSpaces');
  const hasLocationIds = Object.hasOwn(rawBody, 'locationIds');
  if (hasLocationSpaces && hasLocationIds) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Specify either locationSpaces or locationIds, not both.',
      { operationId: cmd.operationId },
    );
  }

  let locationSpaces: readonly Wb30Space[] | null = null;
  if (hasLocationSpaces) {
    const rawSpaces = readOwn(rawBody, 'locationSpaces');
    if (!Array.isArray(rawSpaces)) {
      return wb30Err('VALIDATION_ERROR', 'locationSpaces must be an array.', {
        operationId: cmd.operationId,
      });
    }
    const parsedSpaces: Wb30Space[] = [];
    const seenKeys = new Set<string>();
    for (let i = 0; i < rawSpaces.length; i += 1) {
      const spaceRes = parseSpace(rawSpaces[i]);
      if (!spaceRes.ok) return spaceRes;
      const key = wb30SpaceKey(spaceRes.data);
      if (seenKeys.has(key)) {
        return wb30Err(
          'VALIDATION_ERROR',
          `Duplicate space "${key}" in locationSpaces.`,
          { operationId: cmd.operationId },
        );
      }
      seenKeys.add(key);
      parsedSpaces.push(spaceRes.data);
    }
    locationSpaces = deduplicateWb30Spaces(parsedSpaces);
  } else if (hasLocationIds) {
    const rawIds = readOwn(rawBody, 'locationIds');
    if (!Array.isArray(rawIds)) {
      return wb30Err('VALIDATION_ERROR', 'locationIds must be an array.', {
        operationId: cmd.operationId,
      });
    }
    const parsedSpaces: Wb30Space[] = [];
    const seenKeys = new Set<string>();
    for (let i = 0; i < rawIds.length; i += 1) {
      const spaceRes = parseLocationIdToSpace(rawIds[i], i);
      if (!spaceRes.ok) return spaceRes;
      const key = wb30SpaceKey(spaceRes.data);
      if (seenKeys.has(key)) {
        return wb30Err(
          'VALIDATION_ERROR',
          `Duplicate location "${key}" in locationIds.`,
          { operationId: cmd.operationId },
        );
      }
      seenKeys.add(key);
      parsedSpaces.push(spaceRes.data);
    }
    locationSpaces = deduplicateWb30Spaces(parsedSpaces);
  }

  return wb30Ok(
    Object.freeze({
      cmd,
      botId: resolvedBotId,
      expectedPermissionRevision,
      skillChanges: Object.freeze(skillChanges),
      toolChanges: Object.freeze(toolChanges),
      locationSpaces,
    }),
  );
}

export function parseActionConfirmation(
  raw: unknown,
): Wb30Result<Wb30ActionConfirmation> {
  const guard = assertAccessPayloadSafe(raw, 'actionConfirmation');
  if (!guard.ok) return guard;
  if (!isPlainRecord(raw)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation must be a plain object.',
    );
  }
  const keyCheck = validateAllowedKeys(
    raw,
    ALLOWED_CONFIRMATION_KEYS,
    'actionConfirmation',
  );
  if (!keyCheck.ok) return keyCheck;

  const confirmationId = readOwn(raw, 'confirmationId');
  const actionId = readOwn(raw, 'actionId');
  const actorId = readOwn(raw, 'actorId');
  const botId = readOwn(raw, 'botId');
  const toolId = readOwn(raw, 'toolId');
  const confirmed = readOwn(raw, 'confirmed');
  const confirmedAt = readOwn(raw, 'confirmedAt');
  const permissionRevision = readOwn(raw, 'permissionRevision');
  const expiresAt = readOwn(raw, 'expiresAt');
  const targetFingerprint = readOwn(raw, 'targetFingerprint');

  if (!isValidWb30Identifier(confirmationId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.confirmationId must be a valid identifier.',
    );
  }
  if (!isValidWb30Identifier(actionId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.actionId must be a valid identifier.',
    );
  }
  if (!isValidWb30Identifier(actorId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.actorId must be a valid identifier.',
    );
  }
  if (!isValidWb30Identifier(botId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.botId must be a valid identifier.',
    );
  }
  if (!isValidWb30Identifier(toolId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.toolId must be a valid identifier.',
    );
  }
  const spaceRes = parseSpace(readOwn(raw, 'space'));
  if (!spaceRes.ok) return spaceRes;

  if (confirmed !== true) {
    return wb30Err(
      'FORBIDDEN',
      'Single-action confirmation must explicitly confirm the action (confirmed: true).',
    );
  }
  if (typeof confirmedAt !== 'string' || !Number.isFinite(Date.parse(confirmedAt))) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.confirmedAt must be a valid ISO timestamp.',
    );
  }
  if (
    permissionRevision !== undefined &&
    !isValidWb30Identifier(permissionRevision)
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.permissionRevision must be a valid revision identifier.',
    );
  }
  if (
    expiresAt !== undefined &&
    (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)))
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.expiresAt must be a valid ISO timestamp.',
    );
  }
  if (
    targetFingerprint !== undefined &&
    (typeof targetFingerprint !== 'string' ||
      targetFingerprint.trim().length === 0 ||
      targetFingerprint.length > 256)
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actionConfirmation.targetFingerprint must be a non-empty string up to 256 chars.',
    );
  }

  return wb30Ok(
    Object.freeze({
      confirmationId,
      actionId,
      actorId,
      botId,
      toolId,
      space: spaceRes.data,
      confirmed: true as const,
      confirmedAt,
      ...(permissionRevision !== undefined ? { permissionRevision } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(targetFingerprint !== undefined ? { targetFingerprint } : {}),
    }),
  );
}
