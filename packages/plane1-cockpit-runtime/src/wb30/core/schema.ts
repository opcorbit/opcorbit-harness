/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Zero-prototype-pollution runtime parsers, deterministic canonical JSON,
 * SHA-256 hashing, and frozen JSON Schema descriptors for OOH-WB1230-BE.
 */

import { createHash } from 'node:crypto';
import {
  WB30_CONTRACT_VERSION,
  wb30Err,
  wb30Ok,
  type Wb30Cmd,
  type Wb30Ref,
  type Wb30Result,
  type Wb30Space,
} from './contracts.ts';

export const WB30_FORBIDDEN_KEYS = Object.freeze([
  '__proto__',
  'constructor',
  'prototype',
] as const);

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(WB30_FORBIDDEN_KEYS);
const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const POSITIVE_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_TRAVERSAL_DEPTH = 32;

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

function findForbiddenKeyPath(
  value: unknown,
  path: string,
  depth: number,
  seen: WeakSet<object>,
): string | null {
  if (depth > MAX_TRAVERSAL_DEPTH) {
    return `${path} (max depth exceeded)`;
  }
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (seen.has(value)) {
    return `${path} (cyclic reference)`;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenKeyPath(value[i], `${path}[${i}]`, depth + 1, seen);
      if (hit !== null) {
        return hit;
      }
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
    const hit = findForbiddenKeyPath(child, `${path}.${key}`, depth + 1, seen);
    if (hit !== null) {
      return hit;
    }
  }

  return null;
}

/**
 * Recursively verifies that an object/array tree contains zero own
 * `__proto__`, `constructor`, or `prototype` keys and no cyclic references.
 */
export function assertNoForbiddenKeys(
  value: unknown,
  rootLabel = '$',
): Wb30Result<void> {
  const hit = findForbiddenKeyPath(value, rootLabel, 0, new WeakSet<object>());
  if (hit !== null) {
    return wb30Err(
      'VALIDATION_ERROR',
      `Rejected forbidden or unsafe object key at ${hit}.`,
      { details: { path: hit } },
    );
  }
  return wb30Ok(undefined);
}

/**
 * Safe JSON.parse wrapper that rejects prototype-pollution keys anywhere in the payload.
 */
export function parseWb30JsonSafe(rawJson: string): Wb30Result<unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return wb30Err('VALIDATION_ERROR', 'Malformed JSON payload.');
  }
  const guard = assertNoForbiddenKeys(parsed);
  if (!guard.ok) {
    return guard;
  }
  return wb30Ok(parsed);
}

export function isValidWb30Identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 128 &&
    !value.includes('\u0000') &&
    SAFE_IDENTIFIER_RE.test(value)
  );
}

function validateOwnKeysAllowed(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  label: string,
): Wb30Result<void> {
  for (const forbidden of WB30_FORBIDDEN_KEYS) {
    if (Object.hasOwn(obj, forbidden)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains forbidden own key "${forbidden}".`,
      );
    }
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEY_SET.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains forbidden own key "${key}".`,
      );
    }
    if (!allowedKeys.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains unexpected key "${key}".`,
      );
    }
  }
  return wb30Ok(undefined);
}

const PERSONAL_SPACE_KEYS: ReadonlySet<string> = new Set(['kind']);
const PROJECT_SPACE_KEYS: ReadonlySet<string> = new Set(['kind', 'projectId']);

export function parseSpace(input: unknown): Wb30Result<Wb30Space> {
  const guard = assertNoForbiddenKeys(input, 'space');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'space must be a plain object.');
  }
  const kind = readOwn(input, 'kind');
  if (kind === 'personal') {
    const keyCheck = validateOwnKeysAllowed(input, PERSONAL_SPACE_KEYS, 'space');
    if (!keyCheck.ok) {
      return keyCheck;
    }
    return wb30Ok(Object.freeze({ kind: 'personal' }));
  }
  if (kind === 'project') {
    const keyCheck = validateOwnKeysAllowed(input, PROJECT_SPACE_KEYS, 'space');
    if (!keyCheck.ok) {
      return keyCheck;
    }
    const projectId = readOwn(input, 'projectId');
    if (!isValidWb30Identifier(projectId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'space.projectId must be a non-empty valid identifier.',
      );
    }
    return wb30Ok(Object.freeze({ kind: 'project', projectId }));
  }
  return wb30Err(
    'VALIDATION_ERROR',
    'space.kind must be either "personal" or "project".',
  );
}

const REF_KEYS: ReadonlySet<string> = new Set([
  'space',
  'botId',
  'conversationId',
  'messageId',
  'revision',
]);

export function parseRef(input: unknown): Wb30Result<Wb30Ref> {
  const guard = assertNoForbiddenKeys(input, 'ref');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'ref must be a plain object.');
  }
  const keyCheck = validateOwnKeysAllowed(input, REF_KEYS, 'ref');
  if (!keyCheck.ok) {
    return keyCheck;
  }
  const spaceResult = parseSpace(readOwn(input, 'space'));
  if (!spaceResult.ok) {
    return spaceResult;
  }
  const botId = readOwn(input, 'botId');
  const conversationId = readOwn(input, 'conversationId');
  const messageId = readOwn(input, 'messageId');
  const revision = readOwn(input, 'revision');

  if (!isValidWb30Identifier(botId)) {
    return wb30Err('VALIDATION_ERROR', 'ref.botId must be a valid identifier.');
  }
  if (!isValidWb30Identifier(conversationId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'ref.conversationId must be a valid identifier.',
    );
  }
  if (!isValidWb30Identifier(messageId)) {
    return wb30Err('VALIDATION_ERROR', 'ref.messageId must be a valid identifier.');
  }
  if (!isValidWb30Identifier(revision)) {
    return wb30Err('VALIDATION_ERROR', 'ref.revision must be a valid identifier.');
  }

  return wb30Ok(
    Object.freeze({
      space: spaceResult.data,
      botId,
      conversationId,
      messageId,
      revision,
    }),
  );
}

const CMD_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
]);

export function parseCmd(
  input: unknown,
  options?: Readonly<{ allowUnknownKeys?: boolean }>,
): Wb30Result<Wb30Cmd> {
  const guard = assertNoForbiddenKeys(input, 'cmd');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'cmd must be a plain object.');
  }
  if (!options?.allowUnknownKeys) {
    const keyCheck = validateOwnKeysAllowed(input, CMD_KEYS, 'cmd');
    if (!keyCheck.ok) {
      return keyCheck;
    }
  }

  const operationId = readOwn(input, 'operationId');
  if (!isValidWb30Identifier(operationId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'cmd.operationId must be a valid identifier.',
    );
  }

  const spaceResult = parseSpace(readOwn(input, 'space'));
  if (!spaceResult.ok) {
    return spaceResult;
  }

  if (!Object.hasOwn(input, 'expectedRevision')) {
    return wb30Err(
      'VALIDATION_ERROR',
      'cmd.expectedRevision must be explicitly provided (string or null).',
    );
  }
  const expectedRevision = readOwn(input, 'expectedRevision');
  if (expectedRevision !== null && !isValidWb30Identifier(expectedRevision)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'cmd.expectedRevision must be null or a valid revision identifier.',
    );
  }

  const expectedPolicyEpoch = readOwn(input, 'expectedPolicyEpoch');
  if (
    typeof expectedPolicyEpoch !== 'number' ||
    !Number.isSafeInteger(expectedPolicyEpoch) ||
    expectedPolicyEpoch < 0
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'cmd.expectedPolicyEpoch must be a non-negative safe integer.',
    );
  }

  return wb30Ok(
    Object.freeze({
      operationId,
      space: spaceResult.data,
      expectedRevision,
      expectedPolicyEpoch,
    }),
  );
}

/**
 * Validates a strict positive calendar ISO date (`YYYY-MM-DD`, year >= 1970).
 */
export function parsePositiveIsoDate(input: unknown): Wb30Result<string> {
  if (typeof input !== 'string') {
    return wb30Err('VALIDATION_ERROR', 'Date must be a YYYY-MM-DD string.');
  }
  const match = POSITIVE_ISO_DATE_RE.exec(input);
  if (!match) {
    return wb30Err('VALIDATION_ERROR', 'Date must match YYYY-MM-DD format.');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31) {
    return wb30Err('VALIDATION_ERROR', 'Date is out of valid calendar range.');
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return wb30Err('VALIDATION_ERROR', 'Date is not a valid calendar day.');
  }
  return wb30Ok(input);
}

function canonicalizeNode(
  value: unknown,
  path: string,
  depth: number,
  seen: WeakSet<object>,
): string {
  if (depth > MAX_TRAVERSAL_DEPTH) {
    throw new Error(`Canonicalization exceeded max depth at ${path}`);
  }
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(value)) {
        throw new Error(`Non-finite number cannot be canonicalized at ${path}`);
      }
      const normalized = Object.is(value, -0) ? 0 : value;
      return JSON.stringify(normalized);
    }
    case 'string':
      return JSON.stringify(value);
    case 'undefined':
    case 'bigint':
    case 'function':
    case 'symbol':
      throw new Error(`Unsupported JSON value type "${typeof value}" at ${path}`);
    case 'object': {
      if (seen.has(value)) {
        throw new Error(`Cyclic reference detected at ${path}`);
      }
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          const encodedItems: string[] = [];
          for (let i = 0; i < value.length; i += 1) {
            const item = value[i];
            if (item === undefined) {
              throw new Error(`Array contains undefined element at ${path}[${i}]`);
            }
            encodedItems.push(
              canonicalizeNode(item, `${path}[${i}]`, depth + 1, seen),
            );
          }
          return `[${encodedItems.join(',')}]`;
        }

        if (!isPlainRecord(value)) {
          throw new Error(`Non-plain object cannot be canonicalized at ${path}`);
        }

        for (const forbidden of WB30_FORBIDDEN_KEYS) {
          if (Object.hasOwn(value, forbidden)) {
            throw new Error(`Forbidden key "${forbidden}" detected at ${path}`);
          }
        }

        const keys = Object.keys(value).sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        const pairs: string[] = [];
        for (const key of keys) {
          if (FORBIDDEN_KEY_SET.has(key)) {
            throw new Error(`Forbidden key "${key}" detected at ${path}`);
          }
          if (!Object.hasOwn(value, key)) {
            continue;
          }
          const propValue = value[key];
          if (propValue === undefined) {
            continue;
          }
          pairs.push(
            `${JSON.stringify(key)}:${canonicalizeNode(
              propValue,
              `${path}.${key}`,
              depth + 1,
              seen,
            )}`,
          );
        }
        return `{${pairs.join(',')}}`;
      } finally {
        seen.delete(value);
      }
    }
    default:
      throw new Error(`Unsupported value type at ${path}`);
  }
}

/**
 * Deterministic key-order JSON serialization rejecting prototype-pollution keys
 * and non-JSON values (NaN, Infinity, functions, symbols, cycles).
 */
export function canonicalizeJson(value: unknown): string {
  return canonicalizeNode(value, '$', 0, new WeakSet<object>());
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hashCanonicalPayload(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
}

// ---------------------------------------------------------------------------
// Frozen Versioned JSON Schema Catalog
// ---------------------------------------------------------------------------

function deepFreeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) {
        deepFreeze(child);
      }
    }
  }
  return value;
}

const IDENTIFIER_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: 128,
  pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$',
} as const;

const SPACE_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: { kind: { const: 'personal' } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'projectId'],
      properties: {
        kind: { const: 'project' },
        projectId: IDENTIFIER_SCHEMA,
      },
    },
  ],
} as const;

const REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['space', 'botId', 'conversationId', 'messageId', 'revision'],
  properties: {
    space: SPACE_SCHEMA,
    botId: IDENTIFIER_SCHEMA,
    conversationId: IDENTIFIER_SCHEMA,
    messageId: IDENTIFIER_SCHEMA,
    revision: IDENTIFIER_SCHEMA,
  },
} as const;

const CMD_PROPERTIES = {
  operationId: IDENTIFIER_SCHEMA,
  space: SPACE_SCHEMA,
  expectedRevision: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
  expectedPolicyEpoch: { type: 'integer', minimum: 0 },
} as const;

const CMD_REQUIRED = [
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
] as const;

export const WB30_JSON_SCHEMAS = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  contractVersion: WB30_CONTRACT_VERSION,
  primitives: {
    Wb30Space: SPACE_SCHEMA,
    Wb30Ref: REF_SCHEMA,
    Wb30Cmd: {
      type: 'object',
      additionalProperties: false,
      required: CMD_REQUIRED,
      properties: CMD_PROPERTIES,
    },
    Wb30Receipt: {
      type: 'object',
      additionalProperties: false,
      required: [
        'operationId',
        'resourceId',
        'revision',
        'receiptId',
        'persistedAt',
        'serverVerified',
      ],
      properties: {
        operationId: IDENTIFIER_SCHEMA,
        resourceId: IDENTIFIER_SCHEMA,
        revision: IDENTIFIER_SCHEMA,
        receiptId: IDENTIFIER_SCHEMA,
        persistedAt: { type: 'string', format: 'date-time' },
        serverVerified: { const: true },
      },
    },
    Wb30OperationRecord: {
      type: 'object',
      required: ['operationId', 'state', 'updatedAt'],
      properties: {
        operationId: IDENTIFIER_SCHEMA,
        state: { enum: ['pending', 'committed', 'rejected', 'unknown'] },
        updatedAt: { type: 'string', format: 'date-time' },
      },
    },
  },
  waveA: {
    CreateConversationCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'draftId', 'firstMessage', 'modelRevision'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        draftId: IDENTIFIER_SCHEMA,
        modelRevision: IDENTIFIER_SCHEMA,
        firstMessage: {
          type: 'object',
          additionalProperties: false,
          required: ['text', 'attachmentIds', 'quoteRefs'],
          properties: {
            text: { type: 'string', minLength: 1 },
            attachmentIds: { type: 'array', items: IDENTIFIER_SCHEMA },
            contextRevision: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
            quoteRefs: { type: 'array' },
          },
        },
      },
    },
    CreateTurnCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'conversationId', 'botId', 'message', 'modelRevision'],
      properties: {
        ...CMD_PROPERTIES,
        conversationId: IDENTIFIER_SCHEMA,
        botId: IDENTIFIER_SCHEMA,
        draftId: IDENTIFIER_SCHEMA,
        modelRevision: IDENTIFIER_SCHEMA,
        message: { type: 'object' },
      },
    },
    CreateBranchCmd: {
      type: 'object',
      additionalProperties: false,
      required: [
        ...CMD_REQUIRED,
        'parentConversationId',
        'sourceRef',
        'sourceVersion',
        'selectedMessageIds',
      ],
      properties: {
        ...CMD_PROPERTIES,
        parentConversationId: IDENTIFIER_SCHEMA,
        sourceRef: REF_SCHEMA,
        sourceVersion: IDENTIFIER_SCHEMA,
        selectedMessageIds: {
          type: 'array',
          minItems: 1,
          items: IDENTIFIER_SCHEMA,
        },
        label: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    StopRunCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'runId', 'reason'],
      properties: {
        ...CMD_PROPERTIES,
        runId: IDENTIFIER_SCHEMA,
        reason: { type: 'string', minLength: 1, maxLength: 512 },
      },
    },
    SetTaskCompletionCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'taskId', 'done'],
      properties: {
        ...CMD_PROPERTIES,
        taskId: IDENTIFIER_SCHEMA,
        done: { type: 'boolean' },
      },
    },
    SetDecisionDeferralCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'decisionId', 'deferred'],
      properties: {
        ...CMD_PROPERTIES,
        decisionId: IDENTIFIER_SCHEMA,
        deferred: { type: 'boolean' },
        until: { oneOf: [{ type: 'null' }, { type: 'string', format: 'date-time' }] },
      },
    },
    CreateAttachmentCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'name', 'mimeType', 'sizeBytes', 'contentSha256'],
      properties: {
        ...CMD_PROPERTIES,
        conversationId: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
        name: { type: 'string', minLength: 1, maxLength: 255 },
        mimeType: { type: 'string', minLength: 1, maxLength: 128 },
        sizeBytes: { type: 'integer', minimum: 0 },
        contentSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      },
    },
    StageContextCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'conversationId', 'botId', 'messageIds', 'selections', 'knowledgeRefs'],
      properties: {
        ...CMD_PROPERTIES,
        conversationId: IDENTIFIER_SCHEMA,
        botId: IDENTIFIER_SCHEMA,
        messageIds: { type: 'array', items: IDENTIFIER_SCHEMA },
        selections: { type: 'array' },
        knowledgeRefs: { type: 'array' },
        noTransfer: { type: 'boolean' },
      },
    },
    CreateBookmarkCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'source', 'targetMessageId'],
      properties: {
        ...CMD_PROPERTIES,
        source: REF_SCHEMA,
        targetMessageId: IDENTIFIER_SCHEMA,
        sourceLinkKey: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
        note: { type: 'string', maxLength: 512 },
      },
    },
    CreateArtifactCmd: {
      type: 'object',
      additionalProperties: false,
      required: [
        ...CMD_REQUIRED,
        'source',
        'sourceVersion',
        'targetProjectId',
        'visibility',
        'title',
        'selectedExcerpt',
      ],
      properties: {
        ...CMD_PROPERTIES,
        source: REF_SCHEMA,
        sourceVersion: IDENTIFIER_SCHEMA,
        targetProjectId: IDENTIFIER_SCHEMA,
        visibility: {
          enum: ['project_members', 'project_admins', 'private_personal'],
        },
        title: { type: 'string', minLength: 1, maxLength: 255 },
        selectedExcerpt: { type: 'string', minLength: 1 },
      },
    },
    CreatePlanTasksCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'planId', 'planRevision', 'sourceRef', 'targetProjectId', 'tasks', 'carryIds'],
      properties: {
        ...CMD_PROPERTIES,
        planId: IDENTIFIER_SCHEMA,
        planRevision: IDENTIFIER_SCHEMA,
        sourceRef: REF_SCHEMA,
        targetProjectId: IDENTIFIER_SCHEMA,
        tasks: { type: 'array', minItems: 1 },
        carryIds: { type: 'array', items: IDENTIFIER_SCHEMA },
      },
    },
    CreateBotPreviewCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'mode', 'requestOfflineConfigGeneration'],
      properties: {
        ...CMD_PROPERTIES,
        mode: { enum: ['description', 'template', 'blank'] },
        templateId: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
        templateRevision: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
        description: { oneOf: [{ type: 'null' }, { type: 'string' }] },
        requestOfflineConfigGeneration: { type: 'boolean' },
      },
    },
    CreateBotCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'mode', 'config'],
      properties: {
        ...CMD_PROPERTIES,
        previewId: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
        mode: { enum: ['description', 'template', 'blank'] },
        templateId: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
        templateRevision: { oneOf: [{ type: 'null' }, IDENTIFIER_SCHEMA] },
        config: { type: 'object' },
      },
    },
    PauseBotCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'reason'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        reason: { type: 'string', minLength: 1, maxLength: 512 },
      },
    },
    ResumeBotCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'authorizationConfirmed'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        authorizationConfirmed: { const: true },
      },
    },
    CopyBotCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'sourceBotId', 'targetSpace', 'name', 'inheritance'],
      properties: {
        ...CMD_PROPERTIES,
        sourceBotId: IDENTIFIER_SCHEMA,
        targetSpace: SPACE_SCHEMA,
        name: { type: 'string', minLength: 1, maxLength: 128 },
        inheritance: { const: 'structure_only' },
      },
    },
  },
  waveB: {
    PatchBotRoleCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'expectedBotRevision', 'draft'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        expectedBotRevision: IDENTIFIER_SCHEMA,
        draft: { type: 'object' },
      },
    },
    CreateBotTrialCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'expectedBotRevision', 'draft', 'input', 'isolation'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        expectedBotRevision: IDENTIFIER_SCHEMA,
        draft: { type: 'object' },
        input: { type: 'string', minLength: 1 },
        isolation: { const: 'profile-trial-only' },
      },
    },
    PatchBotAccessCmd: {
      type: 'object',
      additionalProperties: false,
      required: [
        ...CMD_REQUIRED,
        'botId',
        'expectedPermissionRevision',
        'skillChanges',
        'toolChanges',
        'locationSpaces',
      ],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        expectedPermissionRevision: IDENTIFIER_SCHEMA,
        skillChanges: { type: 'array' },
        toolChanges: { type: 'array' },
        locationSpaces: { type: 'array', items: SPACE_SCHEMA },
      },
    },
    PatchBotModelCmd: {
      type: 'object',
      additionalProperties: false,
      required: [
        ...CMD_REQUIRED,
        'botId',
        'expectedModelRevision',
        'defaultModelId',
        'connectionId',
        'budgetCents',
        'currency',
        'billingOwner',
        'unavailablePolicyId',
      ],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        expectedModelRevision: IDENTIFIER_SCHEMA,
        defaultModelId: IDENTIFIER_SCHEMA,
        connectionId: IDENTIFIER_SCHEMA,
        budgetCents: { oneOf: [{ type: 'null' }, { type: 'integer', minimum: 0 }] },
        currency: { type: 'string', minLength: 3, maxLength: 8 },
        billingOwner: IDENTIFIER_SCHEMA,
        unavailablePolicyId: IDENTIFIER_SCHEMA,
      },
    },
    PatchBotKnowledgeCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'expectedKnowledgeRevision', 'libraryRefs'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        expectedKnowledgeRevision: IDENTIFIER_SCHEMA,
        libraryRefs: { type: 'array' },
      },
    },
    CreateBotPreferenceCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'expectedKnowledgeRevision', 'sourceRef', 'sourceVersion', 'excerpt'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        expectedKnowledgeRevision: IDENTIFIER_SCHEMA,
        sourceRef: REF_SCHEMA,
        sourceVersion: IDENTIFIER_SCHEMA,
        excerpt: { type: 'string', minLength: 1 },
      },
    },
    ConfirmBotPreferenceCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'preferenceId', 'expectedKnowledgeRevision', 'scope'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        preferenceId: IDENTIFIER_SCHEMA,
        expectedKnowledgeRevision: IDENTIFIER_SCHEMA,
        scope: SPACE_SCHEMA,
      },
    },
    RevokeBotPreferenceCmd: {
      type: 'object',
      additionalProperties: false,
      required: [...CMD_REQUIRED, 'botId', 'preferenceId', 'expectedKnowledgeRevision', 'scope'],
      properties: {
        ...CMD_PROPERTIES,
        botId: IDENTIFIER_SCHEMA,
        preferenceId: IDENTIFIER_SCHEMA,
        expectedKnowledgeRevision: IDENTIFIER_SCHEMA,
        scope: SPACE_SCHEMA,
      },
    },
  },
});
