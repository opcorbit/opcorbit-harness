/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Strict, prototype-pollution-free request parsers for Wave A1 (THREAD).
 * Reuses frozen parsers from `../core/index.ts` and validates all own keys explicitly.
 */

import {
  WB30_FORBIDDEN_KEYS,
  assertNoForbiddenKeys,
  isValidWb30Identifier,
  parseCmd,
  parseRef,
  wb30Err,
  wb30Ok,
  type CreateBranchCmd,
  type CreateConversationCmd,
  type CreateTurnCmd,
  type StopRunCmd,
  type Wb30MessageInput,
  type Wb30QuoteRef,
  type Wb30Result,
} from '../core/index.ts';

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(WB30_FORBIDDEN_KEYS);

const MESSAGE_INPUT_KEYS: ReadonlySet<string> = new Set([
  'text',
  'attachmentIds',
  'contextRevision',
  'quoteRefs',
]);

const QUOTE_REF_KEYS: ReadonlySet<string> = new Set(['ref', 'excerpt']);

const CREATE_CONVERSATION_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'draftId',
  'firstMessage',
  'modelRevision',
]);

const CREATE_TURN_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'conversationId',
  'botId',
  'draftId',
  'message',
  'modelRevision',
]);

const CREATE_BRANCH_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'parentConversationId',
  'sourceRef',
  'sourceVersion',
  'selectedMessageIds',
  'label',
]);

const STOP_RUN_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'runId',
  'reason',
]);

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

function validateAllowedOwnKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): Wb30Result<void> {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEY_SET.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains forbidden own key "${key}".`,
      );
    }
    if (!allowed.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains unexpected key "${key}".`,
      );
    }
  }
  return wb30Ok(undefined);
}

function parseQuoteRef(input: unknown, label: string): Wb30Result<Wb30QuoteRef> {
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', `${label} must be a plain object.`);
  }
  const keysCheck = validateAllowedOwnKeys(input, QUOTE_REF_KEYS, label);
  if (!keysCheck.ok) {
    return keysCheck;
  }
  const refRes = parseRef(readOwn(input, 'ref'));
  if (!refRes.ok) {
    return refRes;
  }
  const excerpt = readOwn(input, 'excerpt');
  if (typeof excerpt !== 'string' || excerpt.trim().length === 0 || excerpt.length > 2000) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label}.excerpt must be a non-empty string up to 2000 characters.`,
    );
  }
  return wb30Ok(Object.freeze({ ref: refRes.data, excerpt }));
}

export function parseMessageInput(
  input: unknown,
  label = 'message',
): Wb30Result<Wb30MessageInput> {
  const guard = assertNoForbiddenKeys(input, label);
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', `${label} must be a plain object.`);
  }
  const keysCheck = validateAllowedOwnKeys(input, MESSAGE_INPUT_KEYS, label);
  if (!keysCheck.ok) {
    return keysCheck;
  }

  const rawText = readOwn(input, 'text');
  if (typeof rawText !== 'string' || rawText.trim().length === 0 || rawText.length > 20000) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label}.text must be a non-empty string up to 20000 characters.`,
    );
  }

  const rawAttachmentIds = readOwn(input, 'attachmentIds');
  if (!Array.isArray(rawAttachmentIds) || rawAttachmentIds.length > 64) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label}.attachmentIds must be an array of up to 64 identifiers.`,
    );
  }
  const attachmentIds: string[] = [];
  const seenAttachmentIds = new Set<string>();
  for (let i = 0; i < rawAttachmentIds.length; i += 1) {
    const item = rawAttachmentIds[i];
    if (!isValidWb30Identifier(item)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label}.attachmentIds[${i}] must be a valid identifier.`,
      );
    }
    if (!seenAttachmentIds.has(item)) {
      seenAttachmentIds.add(item);
      attachmentIds.push(item);
    }
  }

  const rawContextRevision = readOwn(input, 'contextRevision');
  let contextRevision: string | null | undefined;
  if (rawContextRevision === undefined) {
    contextRevision = undefined;
  } else if (rawContextRevision === null) {
    contextRevision = null;
  } else if (isValidWb30Identifier(rawContextRevision)) {
    contextRevision = rawContextRevision;
  } else {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label}.contextRevision must be null or a valid identifier.`,
    );
  }

  const rawQuoteRefs = readOwn(input, 'quoteRefs');
  if (!Array.isArray(rawQuoteRefs) || rawQuoteRefs.length > 32) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label}.quoteRefs must be an array of up to 32 quote references.`,
    );
  }
  const quoteRefs: Wb30QuoteRef[] = [];
  for (let i = 0; i < rawQuoteRefs.length; i += 1) {
    const parsedQuote = parseQuoteRef(rawQuoteRefs[i], `${label}.quoteRefs[${i}]`);
    if (!parsedQuote.ok) {
      return parsedQuote;
    }
    quoteRefs.push(parsedQuote.data);
  }

  return wb30Ok(
    Object.freeze({
      text: rawText,
      attachmentIds: Object.freeze(attachmentIds),
      ...(contextRevision !== undefined ? { contextRevision } : {}),
      quoteRefs: Object.freeze(quoteRefs),
    }),
  );
}

export function parseCreateConversationCmd(
  input: unknown,
): Wb30Result<CreateConversationCmd> {
  const guard = assertNoForbiddenKeys(input, 'CreateConversationCmd');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'CreateConversationCmd must be a plain object.');
  }
  const keysCheck = validateAllowedOwnKeys(
    input,
    CREATE_CONVERSATION_KEYS,
    'CreateConversationCmd',
  );
  if (!keysCheck.ok) {
    return keysCheck;
  }

  const cmdRes = parseCmd(input, { allowUnknownKeys: true });
  if (!cmdRes.ok) {
    return cmdRes;
  }

  const botId = readOwn(input, 'botId');
  if (!isValidWb30Identifier(botId)) {
    return wb30Err('VALIDATION_ERROR', 'CreateConversationCmd.botId must be a valid identifier.');
  }

  const draftId = readOwn(input, 'draftId');
  if (!isValidWb30Identifier(draftId)) {
    return wb30Err('VALIDATION_ERROR', 'CreateConversationCmd.draftId must be a valid identifier.');
  }

  const modelRevision = readOwn(input, 'modelRevision');
  if (!isValidWb30Identifier(modelRevision)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'CreateConversationCmd.modelRevision must be a valid identifier.',
    );
  }

  const firstMessageRes = parseMessageInput(
    readOwn(input, 'firstMessage'),
    'CreateConversationCmd.firstMessage',
  );
  if (!firstMessageRes.ok) {
    return firstMessageRes;
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      botId,
      draftId,
      modelRevision,
      firstMessage: firstMessageRes.data,
    }),
  );
}

export function parseCreateTurnCmd(
  input: unknown,
  pathConversationId?: string,
): Wb30Result<CreateTurnCmd> {
  const guard = assertNoForbiddenKeys(input, 'CreateTurnCmd');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'CreateTurnCmd must be a plain object.');
  }
  const keysCheck = validateAllowedOwnKeys(input, CREATE_TURN_KEYS, 'CreateTurnCmd');
  if (!keysCheck.ok) {
    return keysCheck;
  }

  const cmdRes = parseCmd(input, { allowUnknownKeys: true });
  if (!cmdRes.ok) {
    return cmdRes;
  }

  const rawConversationId = readOwn(input, 'conversationId');
  let conversationId: string;
  if (pathConversationId !== undefined) {
    if (!isValidWb30Identifier(pathConversationId)) {
      return wb30Err('VALIDATION_ERROR', 'Path parameter :cid must be a valid identifier.');
    }
    if (rawConversationId !== undefined && rawConversationId !== pathConversationId) {
      return wb30Err(
        'VALIDATION_ERROR',
        'CreateTurnCmd.conversationId must match the route parameter :cid.',
      );
    }
    conversationId = pathConversationId;
  } else {
    if (!isValidWb30Identifier(rawConversationId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'CreateTurnCmd.conversationId must be a valid identifier.',
      );
    }
    conversationId = rawConversationId;
  }

  const botId = readOwn(input, 'botId');
  if (!isValidWb30Identifier(botId)) {
    return wb30Err('VALIDATION_ERROR', 'CreateTurnCmd.botId must be a valid identifier.');
  }

  const rawDraftId = readOwn(input, 'draftId');
  let draftId: string | undefined;
  if (rawDraftId !== undefined) {
    if (!isValidWb30Identifier(rawDraftId)) {
      return wb30Err('VALIDATION_ERROR', 'CreateTurnCmd.draftId must be a valid identifier.');
    }
    draftId = rawDraftId;
  }

  const modelRevision = readOwn(input, 'modelRevision');
  if (!isValidWb30Identifier(modelRevision)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'CreateTurnCmd.modelRevision must be a valid identifier.',
    );
  }

  const messageRes = parseMessageInput(readOwn(input, 'message'), 'CreateTurnCmd.message');
  if (!messageRes.ok) {
    return messageRes;
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      conversationId,
      botId,
      ...(draftId !== undefined ? { draftId } : {}),
      modelRevision,
      message: messageRes.data,
    }),
  );
}

export function parseCreateBranchCmd(
  input: unknown,
  pathConversationId?: string,
): Wb30Result<CreateBranchCmd> {
  const guard = assertNoForbiddenKeys(input, 'CreateBranchCmd');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'CreateBranchCmd must be a plain object.');
  }
  const keysCheck = validateAllowedOwnKeys(input, CREATE_BRANCH_KEYS, 'CreateBranchCmd');
  if (!keysCheck.ok) {
    return keysCheck;
  }

  const cmdRes = parseCmd(input, { allowUnknownKeys: true });
  if (!cmdRes.ok) {
    return cmdRes;
  }

  const rawParentId = readOwn(input, 'parentConversationId');
  let parentConversationId: string;
  if (pathConversationId !== undefined) {
    if (!isValidWb30Identifier(pathConversationId)) {
      return wb30Err('VALIDATION_ERROR', 'Path parameter :cid must be a valid identifier.');
    }
    if (rawParentId !== undefined && rawParentId !== pathConversationId) {
      return wb30Err(
        'VALIDATION_ERROR',
        'CreateBranchCmd.parentConversationId must match the route parameter :cid.',
      );
    }
    parentConversationId = pathConversationId;
  } else {
    if (!isValidWb30Identifier(rawParentId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'CreateBranchCmd.parentConversationId must be a valid identifier.',
      );
    }
    parentConversationId = rawParentId;
  }

  const sourceRefRes = parseRef(readOwn(input, 'sourceRef'));
  if (!sourceRefRes.ok) {
    return sourceRefRes;
  }

  const sourceVersion = readOwn(input, 'sourceVersion');
  if (!isValidWb30Identifier(sourceVersion)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'CreateBranchCmd.sourceVersion must be a valid identifier.',
    );
  }

  const rawSelectedIds = readOwn(input, 'selectedMessageIds');
  if (!Array.isArray(rawSelectedIds) || rawSelectedIds.length === 0 || rawSelectedIds.length > 200) {
    return wb30Err(
      'VALIDATION_ERROR',
      'CreateBranchCmd.selectedMessageIds must be a non-empty array of explicit message identifiers.',
    );
  }
  const selectedMessageIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawSelectedIds.length; i += 1) {
    const id = rawSelectedIds[i];
    if (!isValidWb30Identifier(id)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `CreateBranchCmd.selectedMessageIds[${i}] must be a valid identifier.`,
      );
    }
    if (seen.has(id)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `CreateBranchCmd.selectedMessageIds contains duplicate messageId "${id}".`,
      );
    }
    seen.add(id);
    selectedMessageIds.push(id);
  }

  const rawLabel = readOwn(input, 'label');
  let label: string | undefined;
  if (rawLabel !== undefined) {
    if (typeof rawLabel !== 'string' || rawLabel.trim().length === 0 || rawLabel.length > 128) {
      return wb30Err(
        'VALIDATION_ERROR',
        'CreateBranchCmd.label must be a non-empty string up to 128 characters.',
      );
    }
    label = rawLabel.trim();
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      parentConversationId,
      sourceRef: sourceRefRes.data,
      sourceVersion,
      selectedMessageIds: Object.freeze(selectedMessageIds),
      ...(label !== undefined ? { label } : {}),
    }),
  );
}

export function parseStopRunCmd(
  input: unknown,
  pathRunId?: string,
): Wb30Result<StopRunCmd> {
  const guard = assertNoForbiddenKeys(input, 'StopRunCmd');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'StopRunCmd must be a plain object.');
  }
  const keysCheck = validateAllowedOwnKeys(input, STOP_RUN_KEYS, 'StopRunCmd');
  if (!keysCheck.ok) {
    return keysCheck;
  }

  const cmdRes = parseCmd(input, { allowUnknownKeys: true });
  if (!cmdRes.ok) {
    return cmdRes;
  }

  const rawRunId = readOwn(input, 'runId');
  let runId: string;
  if (pathRunId !== undefined) {
    if (!isValidWb30Identifier(pathRunId)) {
      return wb30Err('VALIDATION_ERROR', 'Path parameter :runId must be a valid identifier.');
    }
    if (rawRunId !== undefined && rawRunId !== pathRunId) {
      return wb30Err(
        'VALIDATION_ERROR',
        'StopRunCmd.runId must match the route parameter :runId.',
      );
    }
    runId = pathRunId;
  } else {
    if (!isValidWb30Identifier(rawRunId)) {
      return wb30Err('VALIDATION_ERROR', 'StopRunCmd.runId must be a valid identifier.');
    }
    runId = rawRunId;
  }

  const reason = readOwn(input, 'reason');
  if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > 512) {
    return wb30Err(
      'VALIDATION_ERROR',
      'StopRunCmd.reason must be a non-empty string up to 512 characters.',
    );
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      runId,
      reason: reason.trim(),
    }),
  );
}
