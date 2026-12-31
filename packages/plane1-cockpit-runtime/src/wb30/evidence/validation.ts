/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Zero-prototype-pollution runtime validators and range parsers for OOH-WB1230-BE-A3.
 * Imports frozen primitives strictly from `../core/index.ts`.
 */

import {
  WB30_FORBIDDEN_KEYS,
  isValidWb30Identifier,
  parseCmd,
  parsePositiveIsoDate,
  parseRef,
  parseSpace,
  wb30Err,
  wb30Ok,
  type CreateArtifactCmd,
  type CreateAttachmentCmd,
  type CreateBookmarkCmd,
  type CreatePlanTasksCmd,
  type StageContextCmd,
  type Wb30ArtifactVisibility,
  type Wb30AttachmentRange,
  type Wb30AttachmentSelectionSpec,
  type Wb30KnowledgeContextRef,
  type Wb30PlanTaskItemIntent,
  type Wb30Ref,
  type Wb30Result,
  type Wb30Space,
} from '../core/index.ts';

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(WB30_FORBIDDEN_KEYS);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const A1_RANGE_RE = /^([A-Za-z]{1,3})([1-9][0-9]*)(?::([A-Za-z]{1,3})([1-9][0-9]*))?$/;
const ROW_PAIR_RE = /^([1-9][0-9]*):([1-9][0-9]*)$/;
const MAX_SYNTHETIC_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_SHEETS_PER_ATTACHMENT = 32;
const MAX_ROWS_PER_SHEET = 50_000;
const MAX_EXCERPT_LENGTH = 8_192;
const MAX_PLAN_TASKS_PER_BATCH = 100;

const ALLOWED_VISIBILITIES: ReadonlySet<string> = new Set<Wb30ArtifactVisibility>([
  'project_members',
  'project_admins',
  'private_personal',
]);

const MAX_GUARD_DEPTH = 32;

function findUnsafeKeyOrCycle(
  value: unknown,
  path: string,
  depth: number,
  ancestors: WeakSet<object>,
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
 * Checks forbidden own keys (__proto__, constructor, prototype) and true cycles
 * while permitting benign DAG sharing of immutable objects (e.g., reused Wb30Space).
 */
export function assertSafeEvidenceInput(
  value: unknown,
  rootLabel = '$',
): Wb30Result<void> {
  const hit = findUnsafeKeyOrCycle(value, rootLabel, 0, new WeakSet<object>());
  if (hit !== null) {
    return wb30Err('VALIDATION_ERROR', `Rejected forbidden or unsafe object key at ${hit}.`, {
      details: { path: hit },
    });
  }
  return wb30Ok(undefined);
}

function cloneSpace(space: Wb30Space): Wb30Space {
  return space.kind === 'personal'
    ? Object.freeze({ kind: 'personal' })
    : Object.freeze({ kind: 'project', projectId: space.projectId });
}

function cloneRef(ref: Wb30Ref): Wb30Ref {
  return Object.freeze({
    space: cloneSpace(ref.space),
    botId: ref.botId,
    conversationId: ref.conversationId,
    messageId: ref.messageId,
    revision: ref.revision,
  });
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

function checkAllowedOwnKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): Wb30Result<void> {
  for (const forbidden of WB30_FORBIDDEN_KEYS) {
    if (Object.hasOwn(obj, forbidden)) {
      return wb30Err('VALIDATION_ERROR', `${label} contains forbidden key "${forbidden}".`);
    }
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEY_SET.has(key)) {
      return wb30Err('VALIDATION_ERROR', `${label} contains forbidden key "${key}".`);
    }
    if (!allowed.has(key)) {
      return wb30Err('VALIDATION_ERROR', `${label} contains unexpected key "${key}".`);
    }
  }
  return wb30Ok(undefined);
}

export function spaceKey(space: Wb30Space): string {
  return space.kind === 'personal' ? 'personal' : `project:${space.projectId}`;
}

export function spacesEqual(a: Wb30Space, b: Wb30Space): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'personal' && b.kind === 'personal') return true;
  if (a.kind === 'project' && b.kind === 'project') {
    return a.projectId === b.projectId;
  }
  return false;
}

export function refsEqual(a: Wb30Ref, b: Wb30Ref): boolean {
  return (
    spacesEqual(a.space, b.space) &&
    a.botId === b.botId &&
    a.conversationId === b.conversationId &&
    a.messageId === b.messageId &&
    a.revision === b.revision
  );
}

export type ParsedA1Bounds = Readonly<{
  startCol: number;
  endCol: number;
  startRow: number;
  endRow: number;
  normalizedA1: string;
}>;

function colLettersToIndex(letters: string): number {
  let col = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    col = col * 26 + (upper.charCodeAt(i) - 64);
  }
  return col - 1;
}

export function parseA1Bounds(a1: string): Wb30Result<ParsedA1Bounds> {
  const trimmed = a1.trim();
  const match = A1_RANGE_RE.exec(trimmed);
  if (!match) {
    return wb30Err('VALIDATION_ERROR', `Invalid A1 cell range "${a1}".`);
  }
  const c1 = match[1]!;
  const r1 = Number(match[2]!);
  const c2 = match[3] ?? c1;
  const r2 = match[4] !== undefined ? Number(match[4]) : r1;
  const startCol = colLettersToIndex(c1);
  const endCol = colLettersToIndex(c2);
  if (
    !Number.isSafeInteger(r1) ||
    !Number.isSafeInteger(r2) ||
    r1 < 1 ||
    r2 < r1 ||
    endCol < startCol ||
    r2 > MAX_ROWS_PER_SHEET
  ) {
    return wb30Err('VALIDATION_ERROR', `Out-of-order or invalid A1 cell range "${a1}".`);
  }
  const normalizedA1 =
    match[3] !== undefined
      ? `${c1.toUpperCase()}${r1}:${c2.toUpperCase()}${r2}`
      : `${c1.toUpperCase()}${r1}`;
  return wb30Ok(
    Object.freeze({
      startCol,
      endCol,
      startRow: r1,
      endRow: r2,
      normalizedA1,
    }),
  );
}

const ROWS_RANGE_KEYS: ReadonlySet<string> = new Set(['kind', 'from', 'to']);
const CELLS_RANGE_KEYS: ReadonlySet<string> = new Set(['kind', 'a1']);

export function parseAttachmentRange(input: unknown): Wb30Result<Wb30AttachmentRange> {
  const guard = assertSafeEvidenceInput(input, 'range');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'range must be a plain object.');
  }
  const kind = readOwn(input, 'kind');
  if (kind === 'rows') {
    const keyCheck = checkAllowedOwnKeys(input, ROWS_RANGE_KEYS, 'range');
    if (!keyCheck.ok) return keyCheck;
    const from = readOwn(input, 'from');
    const to = readOwn(input, 'to');
    if (
      typeof from !== 'number' ||
      typeof to !== 'number' ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < 1 ||
      to < from ||
      to > MAX_ROWS_PER_SHEET
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        'rows range requires positive safe integers with 1 <= from <= to.',
      );
    }
    return wb30Ok(Object.freeze({ kind: 'rows', from, to }));
  }
  if (kind === 'cells') {
    const keyCheck = checkAllowedOwnKeys(input, CELLS_RANGE_KEYS, 'range');
    if (!keyCheck.ok) return keyCheck;
    const a1 = readOwn(input, 'a1');
    if (typeof a1 !== 'string') {
      return wb30Err('VALIDATION_ERROR', 'cells range requires an a1 string.');
    }
    const parsedA1 = parseA1Bounds(a1);
    if (!parsedA1.ok) return parsedA1;
    return wb30Ok(Object.freeze({ kind: 'cells', a1: parsedA1.data.normalizedA1 }));
  }
  return wb30Err('VALIDATION_ERROR', 'range.kind must be "rows" or "cells".');
}

const SELECTION_SPEC_KEYS: ReadonlySet<string> = new Set([
  'attachmentId',
  'fileRevision',
  'sheet',
  'range',
]);

export function parseAttachmentSelectionSpec(
  input: unknown,
): Wb30Result<Wb30AttachmentSelectionSpec> {
  const guard = assertSafeEvidenceInput(input, 'selection');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'selection must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, SELECTION_SPEC_KEYS, 'selection');
  if (!keyCheck.ok) return keyCheck;

  const attachmentId = readOwn(input, 'attachmentId');
  const fileRevision = readOwn(input, 'fileRevision');
  const sheet = readOwn(input, 'sheet');
  const rangeRes = parseAttachmentRange(readOwn(input, 'range'));
  if (!rangeRes.ok) return rangeRes;

  if (!isValidWb30Identifier(attachmentId)) {
    return wb30Err('VALIDATION_ERROR', 'selection.attachmentId must be a valid identifier.');
  }
  if (!isValidWb30Identifier(fileRevision)) {
    return wb30Err('VALIDATION_ERROR', 'selection.fileRevision must be a valid identifier.');
  }
  if (typeof sheet !== 'string' || sheet.trim().length === 0 || sheet.length > 128) {
    return wb30Err('VALIDATION_ERROR', 'selection.sheet must be a non-empty string (<= 128 chars).');
  }

  return wb30Ok(
    Object.freeze({
      attachmentId,
      fileRevision,
      sheet: sheet.trim(),
      range: rangeRes.data,
    }),
  );
}

const KNOWLEDGE_REF_KEYS: ReadonlySet<string> = new Set(['knowledgeId', 'revision', 'scope']);

export function parseKnowledgeContextRef(
  input: unknown,
): Wb30Result<Wb30KnowledgeContextRef> {
  const guard = assertSafeEvidenceInput(input, 'knowledgeRef');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'knowledgeRef must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, KNOWLEDGE_REF_KEYS, 'knowledgeRef');
  if (!keyCheck.ok) return keyCheck;

  const knowledgeId = readOwn(input, 'knowledgeId');
  const revision = readOwn(input, 'revision');
  const scopeRes = parseSpace(readOwn(input, 'scope'));
  if (!scopeRes.ok) return scopeRes;
  if (!isValidWb30Identifier(knowledgeId)) {
    return wb30Err('VALIDATION_ERROR', 'knowledgeRef.knowledgeId must be a valid identifier.');
  }
  if (!isValidWb30Identifier(revision)) {
    return wb30Err('VALIDATION_ERROR', 'knowledgeRef.revision must be a valid identifier.');
  }
  return wb30Ok(
    Object.freeze({
      knowledgeId,
      revision,
      scope: scopeRes.data,
    }),
  );
}

const CREATE_ATTACHMENT_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'conversationId',
  'name',
  'mimeType',
  'sizeBytes',
  'contentSha256',
  'sheets',
]);
const SHEET_SPEC_KEYS: ReadonlySet<string> = new Set(['sheet', 'totalRows']);

export function parseCreateAttachmentCmd(input: unknown): Wb30Result<CreateAttachmentCmd> {
  const guard = assertSafeEvidenceInput(input, 'CreateAttachmentCmd');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'CreateAttachmentCmd must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, CREATE_ATTACHMENT_KEYS, 'CreateAttachmentCmd');
  if (!keyCheck.ok) return keyCheck;

  const cmdRes = parseCmd({
    operationId: readOwn(input, 'operationId'),
    space: readOwn(input, 'space'),
    expectedRevision: readOwn(input, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
  });
  if (!cmdRes.ok) return cmdRes;

  const conversationId = readOwn(input, 'conversationId');
  if (
    conversationId !== undefined &&
    conversationId !== null &&
    !isValidWb30Identifier(conversationId)
  ) {
    return wb30Err('VALIDATION_ERROR', 'conversationId must be null or a valid identifier.');
  }

  const name = readOwn(input, 'name');
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > 255) {
    return wb30Err('VALIDATION_ERROR', 'name must be a non-empty string (<= 255 chars).');
  }
  if (name.includes('\u0000') || name.includes('/') || name.includes('\\')) {
    return wb30Err('VALIDATION_ERROR', 'name must not contain path separators or null bytes.');
  }

  const mimeType = readOwn(input, 'mimeType');
  if (typeof mimeType !== 'string' || mimeType.trim().length === 0 || mimeType.length > 128) {
    return wb30Err('VALIDATION_ERROR', 'mimeType must be a non-empty string (<= 128 chars).');
  }

  const sizeBytes = readOwn(input, 'sizeBytes');
  if (
    typeof sizeBytes !== 'number' ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    sizeBytes > MAX_SYNTHETIC_ATTACHMENT_BYTES
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      `sizeBytes must be an integer between 0 and ${MAX_SYNTHETIC_ATTACHMENT_BYTES}.`,
    );
  }

  const contentSha256 = readOwn(input, 'contentSha256');
  if (typeof contentSha256 !== 'string' || !SHA256_HEX_RE.test(contentSha256)) {
    return wb30Err('VALIDATION_ERROR', 'contentSha256 must be a 64-char lowercase hex SHA-256.');
  }

  const rawSheets = readOwn(input, 'sheets');
  let sheets: readonly Readonly<{ sheet: string; totalRows: number }>[] | undefined;
  if (rawSheets !== undefined) {
    if (!Array.isArray(rawSheets) || rawSheets.length > MAX_SHEETS_PER_ATTACHMENT) {
      return wb30Err(
        'VALIDATION_ERROR',
        `sheets must be an array of at most ${MAX_SHEETS_PER_ATTACHMENT} items.`,
      );
    }
    const parsedSheets: Readonly<{ sheet: string; totalRows: number }>[] = [];
    const seenNames = new Set<string>();
    for (const item of rawSheets) {
      if (!isPlainRecord(item)) {
        return wb30Err('VALIDATION_ERROR', 'Each sheet entry must be a plain object.');
      }
      const sk = checkAllowedOwnKeys(item, SHEET_SPEC_KEYS, 'sheet');
      if (!sk.ok) return sk;
      const sheetName = readOwn(item, 'sheet');
      const totalRows = readOwn(item, 'totalRows');
      if (typeof sheetName !== 'string' || sheetName.trim().length === 0 || sheetName.length > 128) {
        return wb30Err('VALIDATION_ERROR', 'sheet name must be a non-empty string (<= 128 chars).');
      }
      const trimmedSheet = sheetName.trim();
      if (seenNames.has(trimmedSheet)) {
        return wb30Err('VALIDATION_ERROR', `Duplicate sheet name "${trimmedSheet}".`);
      }
      seenNames.add(trimmedSheet);
      if (
        typeof totalRows !== 'number' ||
        !Number.isSafeInteger(totalRows) ||
        totalRows < 1 ||
        totalRows > MAX_ROWS_PER_SHEET
      ) {
        return wb30Err(
          'VALIDATION_ERROR',
          `sheet.totalRows must be an integer between 1 and ${MAX_ROWS_PER_SHEET}.`,
        );
      }
      parsedSheets.push(Object.freeze({ sheet: trimmedSheet, totalRows }));
    }
    sheets = Object.freeze(parsedSheets);
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      ...(conversationId !== undefined ? { conversationId: conversationId as string | null } : {}),
      name: name.trim(),
      mimeType: mimeType.trim(),
      sizeBytes,
      contentSha256,
      ...(sheets !== undefined ? { sheets } : {}),
    }),
  );
}

const STAGE_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'conversationId',
  'botId',
  'messageIds',
  'selections',
  'knowledgeRefs',
  'noTransfer',
]);

export function parseStageContextCmd(input: unknown): Wb30Result<StageContextCmd> {
  const guard = assertSafeEvidenceInput(input, 'StageContextCmd');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'StageContextCmd must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, STAGE_CONTEXT_KEYS, 'StageContextCmd');
  if (!keyCheck.ok) return keyCheck;

  const cmdRes = parseCmd({
    operationId: readOwn(input, 'operationId'),
    space: readOwn(input, 'space'),
    expectedRevision: readOwn(input, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
  });
  if (!cmdRes.ok) return cmdRes;

  const conversationId = readOwn(input, 'conversationId');
  const botId = readOwn(input, 'botId');
  if (!isValidWb30Identifier(conversationId)) {
    return wb30Err('VALIDATION_ERROR', 'conversationId must be a valid identifier.');
  }
  if (!isValidWb30Identifier(botId)) {
    return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
  }

  const rawMessageIds = readOwn(input, 'messageIds');
  if (!Array.isArray(rawMessageIds)) {
    return wb30Err('VALIDATION_ERROR', 'messageIds must be an array of valid identifiers.');
  }
  const messageIds: string[] = [];
  const seenMsgIds = new Set<string>();
  for (const id of rawMessageIds) {
    if (!isValidWb30Identifier(id)) {
      return wb30Err('VALIDATION_ERROR', 'Every messageId must be a valid identifier.');
    }
    if (!seenMsgIds.has(id)) {
      seenMsgIds.add(id);
      messageIds.push(id);
    }
  }

  const rawSelections = readOwn(input, 'selections');
  if (!Array.isArray(rawSelections)) {
    return wb30Err('VALIDATION_ERROR', 'selections must be an array.');
  }
  const selections: Wb30AttachmentSelectionSpec[] = [];
  for (const item of rawSelections) {
    const parsed = parseAttachmentSelectionSpec(item);
    if (!parsed.ok) return parsed;
    selections.push(parsed.data);
  }

  const rawKnowledgeRefs = readOwn(input, 'knowledgeRefs');
  if (!Array.isArray(rawKnowledgeRefs)) {
    return wb30Err('VALIDATION_ERROR', 'knowledgeRefs must be an array.');
  }
  const knowledgeRefs: Wb30KnowledgeContextRef[] = [];
  for (const item of rawKnowledgeRefs) {
    const parsed = parseKnowledgeContextRef(item);
    if (!parsed.ok) return parsed;
    knowledgeRefs.push(parsed.data);
  }

  const noTransfer = readOwn(input, 'noTransfer');
  if (noTransfer !== undefined && typeof noTransfer !== 'boolean') {
    return wb30Err('VALIDATION_ERROR', 'noTransfer must be a boolean if provided.');
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      conversationId,
      botId,
      messageIds: Object.freeze(messageIds),
      selections: Object.freeze(selections),
      knowledgeRefs: Object.freeze(knowledgeRefs),
      ...(noTransfer !== undefined ? { noTransfer } : {}),
    }),
  );
}

const CREATE_BOOKMARK_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'source',
  'targetMessageId',
  'sourceLinkKey',
  'note',
]);

export function parseCreateBookmarkCmd(input: unknown): Wb30Result<CreateBookmarkCmd> {
  const guard = assertSafeEvidenceInput(input, 'CreateBookmarkCmd');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'CreateBookmarkCmd must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, CREATE_BOOKMARK_KEYS, 'CreateBookmarkCmd');
  if (!keyCheck.ok) return keyCheck;

  const cmdRes = parseCmd({
    operationId: readOwn(input, 'operationId'),
    space: readOwn(input, 'space'),
    expectedRevision: readOwn(input, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
  });
  if (!cmdRes.ok) return cmdRes;

  const sourceRes = parseRef(readOwn(input, 'source'));
  if (!sourceRes.ok) return sourceRes;

  const targetMessageId = readOwn(input, 'targetMessageId');
  if (!isValidWb30Identifier(targetMessageId)) {
    return wb30Err('VALIDATION_ERROR', 'targetMessageId must be a valid identifier.');
  }
  // F3: Explicit targetMessageId must match source.messageId (never substitute another turn).
  if (targetMessageId !== sourceRes.data.messageId) {
    return wb30Err(
      'VALIDATION_ERROR',
      'targetMessageId must strictly match source.messageId.',
    );
  }

  const sourceLinkKey = readOwn(input, 'sourceLinkKey');
  if (
    sourceLinkKey !== undefined &&
    sourceLinkKey !== null &&
    !isValidWb30Identifier(sourceLinkKey)
  ) {
    return wb30Err('VALIDATION_ERROR', 'sourceLinkKey must be null or a valid identifier.');
  }

  const note = readOwn(input, 'note');
  if (note !== undefined && (typeof note !== 'string' || note.length > 512)) {
    return wb30Err('VALIDATION_ERROR', 'note must be a string (<= 512 chars) if provided.');
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      source: cloneRef(sourceRes.data),
      targetMessageId,
      ...(sourceLinkKey !== undefined ? { sourceLinkKey: sourceLinkKey as string | null } : {}),
      ...(note !== undefined ? { note } : {}),
    }),
  );
}

const CREATE_ARTIFACT_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'source',
  'sourceVersion',
  'targetProjectId',
  'visibility',
  'title',
  'selectedExcerpt',
]);

export function parseCreateArtifactCmd(input: unknown): Wb30Result<CreateArtifactCmd> {
  const guard = assertSafeEvidenceInput(input, 'CreateArtifactCmd');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'CreateArtifactCmd must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, CREATE_ARTIFACT_KEYS, 'CreateArtifactCmd');
  if (!keyCheck.ok) return keyCheck;

  const cmdRes = parseCmd({
    operationId: readOwn(input, 'operationId'),
    space: readOwn(input, 'space'),
    expectedRevision: readOwn(input, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
  });
  if (!cmdRes.ok) return cmdRes;

  const sourceRes = parseRef(readOwn(input, 'source'));
  if (!sourceRes.ok) return sourceRes;

  const sourceVersion = readOwn(input, 'sourceVersion');
  if (!isValidWb30Identifier(sourceVersion)) {
    return wb30Err('VALIDATION_ERROR', 'sourceVersion must be a valid identifier.');
  }

  const targetProjectId = readOwn(input, 'targetProjectId');
  if (!isValidWb30Identifier(targetProjectId)) {
    return wb30Err('VALIDATION_ERROR', 'targetProjectId must be a valid identifier.');
  }

  const visibility = readOwn(input, 'visibility');
  if (typeof visibility !== 'string' || !ALLOWED_VISIBILITIES.has(visibility)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'visibility must be one of "project_members", "project_admins", or "private_personal".',
    );
  }

  const title = readOwn(input, 'title');
  if (typeof title !== 'string' || title.trim().length === 0 || title.length > 255) {
    return wb30Err('VALIDATION_ERROR', 'title must be a non-empty string (<= 255 chars).');
  }

  const selectedExcerpt = readOwn(input, 'selectedExcerpt');
  if (
    typeof selectedExcerpt !== 'string' ||
    selectedExcerpt.trim().length === 0 ||
    selectedExcerpt.length > MAX_EXCERPT_LENGTH
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      `selectedExcerpt must be a non-empty string (<= ${MAX_EXCERPT_LENGTH} chars).`,
    );
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      source: cloneRef(sourceRes.data),
      sourceVersion,
      targetProjectId,
      visibility: visibility as Wb30ArtifactVisibility,
      title: title.trim(),
      selectedExcerpt: selectedExcerpt.trim(),
    }),
  );
}

const PLAN_TASK_INTENT_KEYS: ReadonlySet<string> = new Set([
  'taskId',
  'title',
  'ownerId',
  'dueDate',
  'scope',
  'idempotencyKey',
]);

function parsePlanTaskIntent(input: unknown): Wb30Result<Wb30PlanTaskItemIntent> {
  const guard = assertSafeEvidenceInput(input, 'task');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'Each task item must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, PLAN_TASK_INTENT_KEYS, 'task');
  if (!keyCheck.ok) return keyCheck;

  const taskId = readOwn(input, 'taskId');
  if (!isValidWb30Identifier(taskId)) {
    return wb30Err('VALIDATION_ERROR', 'task.taskId must be a valid identifier.');
  }
  const title = readOwn(input, 'title');
  if (typeof title !== 'string' || title.trim().length === 0 || title.length > 255) {
    return wb30Err('VALIDATION_ERROR', 'task.title must be a non-empty string (<= 255 chars).');
  }
  const ownerId = readOwn(input, 'ownerId');
  if (ownerId !== null && !isValidWb30Identifier(ownerId)) {
    return wb30Err('VALIDATION_ERROR', 'task.ownerId must be null or a valid identifier.');
  }
  const dueDate = readOwn(input, 'dueDate');
  if (dueDate !== null) {
    const parsedDate = parsePositiveIsoDate(dueDate);
    if (!parsedDate.ok) return parsedDate;
  }
  const scope = readOwn(input, 'scope');
  if (typeof scope !== 'string' || scope.length > 2048) {
    return wb30Err('VALIDATION_ERROR', 'task.scope must be a string (<= 2048 chars).');
  }
  const idempotencyKey = readOwn(input, 'idempotencyKey');
  if (
    typeof idempotencyKey !== 'string' ||
    idempotencyKey.trim().length === 0 ||
    idempotencyKey.length > 256 ||
    idempotencyKey.includes('\u0000')
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'task.idempotencyKey must be a non-empty string (<= 256 chars).',
    );
  }

  return wb30Ok(
    Object.freeze({
      taskId,
      title: title.trim(),
      ownerId: ownerId as string | null,
      dueDate: dueDate as string | null,
      scope: scope.trim(),
      idempotencyKey: idempotencyKey.trim(),
    }),
  );
}

const CREATE_PLAN_TASKS_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'planId',
  'planRevision',
  'sourceRef',
  'targetProjectId',
  'tasks',
  'carryIds',
]);

export function parseCreatePlanTasksCmd(input: unknown): Wb30Result<CreatePlanTasksCmd> {
  const guard = assertSafeEvidenceInput(input, 'CreatePlanTasksCmd');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'CreatePlanTasksCmd must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, CREATE_PLAN_TASKS_KEYS, 'CreatePlanTasksCmd');
  if (!keyCheck.ok) return keyCheck;

  const cmdRes = parseCmd({
    operationId: readOwn(input, 'operationId'),
    space: readOwn(input, 'space'),
    expectedRevision: readOwn(input, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
  });
  if (!cmdRes.ok) return cmdRes;

  const planId = readOwn(input, 'planId');
  const planRevision = readOwn(input, 'planRevision');
  const targetProjectId = readOwn(input, 'targetProjectId');
  if (!isValidWb30Identifier(planId)) {
    return wb30Err('VALIDATION_ERROR', 'planId must be a valid identifier.');
  }
  if (!isValidWb30Identifier(planRevision)) {
    return wb30Err('VALIDATION_ERROR', 'planRevision must be a valid identifier.');
  }
  if (!isValidWb30Identifier(targetProjectId)) {
    return wb30Err('VALIDATION_ERROR', 'targetProjectId must be a valid identifier.');
  }

  const sourceRefRes = parseRef(readOwn(input, 'sourceRef'));
  if (!sourceRefRes.ok) return sourceRefRes;

  const rawTasks = readOwn(input, 'tasks');
  if (!Array.isArray(rawTasks) || rawTasks.length === 0 || rawTasks.length > MAX_PLAN_TASKS_PER_BATCH) {
    return wb30Err(
      'VALIDATION_ERROR',
      `tasks must be a non-empty array (1..${MAX_PLAN_TASKS_PER_BATCH}).`,
    );
  }
  const tasks: Wb30PlanTaskItemIntent[] = [];
  const seenTaskIds = new Set<string>();
  const seenKeys = new Set<string>();
  for (const item of rawTasks) {
    const parsed = parsePlanTaskIntent(item);
    if (!parsed.ok) return parsed;
    if (seenTaskIds.has(parsed.data.taskId)) {
      return wb30Err('VALIDATION_ERROR', `Duplicate taskId "${parsed.data.taskId}" in batch.`);
    }
    if (seenKeys.has(parsed.data.idempotencyKey)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `Duplicate idempotencyKey "${parsed.data.idempotencyKey}" in batch.`,
      );
    }
    seenTaskIds.add(parsed.data.taskId);
    seenKeys.add(parsed.data.idempotencyKey);
    tasks.push(parsed.data);
  }

  const rawCarryIds = readOwn(input, 'carryIds');
  if (!Array.isArray(rawCarryIds)) {
    return wb30Err('VALIDATION_ERROR', 'carryIds must be an array of valid identifiers.');
  }
  const carryIds: string[] = [];
  const seenCarry = new Set<string>();
  for (const id of rawCarryIds) {
    if (!isValidWb30Identifier(id)) {
      return wb30Err('VALIDATION_ERROR', 'Every carryId must be a valid identifier.');
    }
    if (!seenCarry.has(id)) {
      seenCarry.add(id);
      carryIds.push(id);
    }
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      planId,
      planRevision,
      sourceRef: cloneRef(sourceRefRes.data),
      targetProjectId,
      tasks: Object.freeze(tasks),
      carryIds: Object.freeze(carryIds),
    }),
  );
}

/**
 * Parses space from HTTP query params (`spaceKind` and/or `projectId`).
 * Personal space must never be represented by an empty projectId.
 */
export function parseSpaceFromQuery(
  query: Readonly<Record<string, string>>,
): Wb30Result<Wb30Space> {
  const spaceKind = Object.hasOwn(query, 'spaceKind') ? query.spaceKind : undefined;
  const projectId = Object.hasOwn(query, 'projectId') ? query.projectId : undefined;

  if (spaceKind === 'personal') {
    if (projectId !== undefined) {
      return wb30Err(
        'VALIDATION_ERROR',
        'projectId must not be supplied when spaceKind is "personal".',
      );
    }
    return wb30Ok(Object.freeze({ kind: 'personal' }));
  }

  if (spaceKind === 'project' || (spaceKind === undefined && projectId !== undefined)) {
    if (!isValidWb30Identifier(projectId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'projectId must be a non-empty valid identifier for project space.',
      );
    }
    return wb30Ok(Object.freeze({ kind: 'project', projectId }));
  }

  if (spaceKind === undefined && projectId === undefined) {
    return wb30Ok(Object.freeze({ kind: 'personal' }));
  }

  return wb30Err('VALIDATION_ERROR', 'spaceKind must be "personal" or "project".');
}

/**
 * Parses an attachment range from HTTP query params:
 * - Structured: `rangeKind=rows&from=2&to=4` or `rangeKind=cells&a1=B2:C3`
 * - Compact: `range=2:4` or `range=B2:C3`
 */
export function parseRangeFromQuery(
  query: Readonly<Record<string, string>>,
): Wb30Result<Wb30AttachmentRange> {
  const rangeKind = Object.hasOwn(query, 'rangeKind') ? query.rangeKind : undefined;
  const compactRange = Object.hasOwn(query, 'range') ? query.range : undefined;

  if (rangeKind === 'rows') {
    const rawFrom = Object.hasOwn(query, 'from') ? query.from : undefined;
    const rawTo = Object.hasOwn(query, 'to') ? query.to : undefined;
    if (rawFrom === undefined || rawTo === undefined) {
      return wb30Err('VALIDATION_ERROR', 'rows range requires "from" and "to" query params.');
    }
    if (!/^[1-9][0-9]*$/.test(rawFrom) || !/^[1-9][0-9]*$/.test(rawTo)) {
      return wb30Err('VALIDATION_ERROR', 'rows range "from" and "to" must be positive integers.');
    }
    return parseAttachmentRange({ kind: 'rows', from: Number(rawFrom), to: Number(rawTo) });
  }

  if (rangeKind === 'cells') {
    const a1 = Object.hasOwn(query, 'a1') ? query.a1 : undefined;
    if (a1 === undefined) {
      return wb30Err('VALIDATION_ERROR', 'cells range requires an "a1" query param.');
    }
    return parseAttachmentRange({ kind: 'cells', a1 });
  }

  if (rangeKind === undefined && compactRange !== undefined) {
    const rowMatch = ROW_PAIR_RE.exec(compactRange.trim());
    if (rowMatch) {
      return parseAttachmentRange({
        kind: 'rows',
        from: Number(rowMatch[1]),
        to: Number(rowMatch[2]),
      });
    }
    return parseAttachmentRange({ kind: 'cells', a1: compactRange });
  }

  return wb30Err(
    'VALIDATION_ERROR',
    'Provide either rangeKind=rows&from=&to=, rangeKind=cells&a1=, or range=2:4 / B2:C3.',
  );
}
