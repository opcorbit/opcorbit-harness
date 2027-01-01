import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { wb30SpaceKey } from '../access/policy.ts';
import {
  wb30Err,
  wb30Ok,
  type CreateAttachmentCmd,
  type GetAttachmentSelectionResult,
  type Wb30AttachmentProcessingStatus,
  type Wb30AttachmentSelectionSpec,
  type Wb30Cmd,
  type Wb30Result,
  type Wb30Space,
} from '../core/contracts.ts';
import type { ContextManifestPort, ContextManifestSnapshot, ThreadReadPort } from '../core/ports.ts';
import type { EvidenceService, GetAttachmentSelectionQuery, MaterializedAttachmentSlice } from '../evidence/service.ts';
import {
  parseA1Bounds,
  parseAttachmentSelectionSpec,
  parseCreateAttachmentCmd,
  parseKnowledgeContextRef,
  parseStageContextCmd,
} from '../evidence/validation.ts';
import { hashedId } from './operations.ts';
import { conflict, loadConversation, missing } from './thread.ts';
import {
  answer,
  businessEffect,
  epochFromSql,
  epochToSql,
  identifier,
  invariant,
  ordered,
  projectOf,
  requireOk,
  spaceFrom,
  timestamp,
  type Db,
  type PgScope,
  type Tx,
} from './transaction.ts';

type SheetRow = Readonly<{ rowNumber: number; values: readonly string[] }>;
type FileInput = CreateAttachmentCmd &
  Readonly<{
    attachmentId: string;
    fileRevision: string;
    status: Wb30AttachmentProcessingStatus;
    unavailableReason: string | null;
    sheets: readonly Readonly<{ sheet: string; totalRows: number }>[];
    availableSelections: readonly Wb30AttachmentSelectionSpec[];
    rowsBySheet: Readonly<Record<string, readonly SheetRow[]>>;
  }>;
type EvidencePg = ContextManifestPort &
  Pick<EvidenceService, 'getAttachmentSelection' | 'materializeContextForExecution'> & {
    putAttachment(file: FileInput, tx: Tx): Promise<Wb30Result<void>>;
    stage(cmd: Wb30Cmd, context: ContextManifestSnapshot, tx: Tx): Promise<Wb30Result<void>>;
    latest(space: Wb30Space, botId: string, conversationId: string): Promise<string | null>;
  };

const bad = () => wb30Err('VALIDATION_ERROR', 'Invalid attachment selection.');
const denied = () => wb30Err('FORBIDDEN', 'Evidence access denied.');
const unavailable = () => wb30Err('CAPABILITY_UNSUPPORTED', 'Attachment not available for transfer.');
const sheetSchema = z.object({ sheet: z.string(), totalRows: z.int().nonnegative() });
const rowSchema = z.object({ row_number: z.int().positive(), cell_values: z.array(z.string()) });
const fileSchema = z.object({
  space_kind: z.string(),
  space_project_id: z.string().nullable(),
  conversation_id: identifier.nullable(),
  created_by: z.string(),
  file_revision: identifier,
  status: z.enum(['ready', 'processing', 'failed', 'unavailable']),
  sheets_json: z.array(sheetSchema),
  size_bytes: z.string(),
  unavailable_reason: z.string().nullable(),
});

async function put(db: Db, file: FileInput) {
  const {
    space,
    conversationId,
    operationId,
    expectedPolicyEpoch,
    expectedRevision,
    name,
    mimeType,
    sizeBytes,
    contentSha256,
    sheets,
  } = file;
  const parsed = parseCreateAttachmentCmd({
    space,
    conversationId,
    operationId,
    expectedPolicyEpoch,
    expectedRevision,
    name,
    mimeType,
    sizeBytes,
    contentSha256,
    sheets,
  });
  if (!parsed.ok) return parsed;
  const { tenantId, actorId, policyEpoch } = db.scope.actor;
  if (expectedPolicyEpoch !== policyEpoch || expectedRevision !== null) return conflict(file.fileRevision);
  if (
    !identifier.safeParse(file.attachmentId).success ||
    !identifier.safeParse(file.fileRevision).success ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    !/^[a-f0-9]{64}$/.test(contentSha256)
  )
    return bad();
  const op = await db.entity('wb30_attachment', file.attachmentId, hashedId('att', file.attachmentId));
  invariant(op.operationId === operationId && isDeepStrictEqual(op.space, space));
  await db.policy(space);
  if (conversationId && !(await loadConversation(db, conversationId, space, true))) return missing();
  await db.lock('attachment', [file.attachmentId]);
  const counts = new Map(sheets.map((s) => [s.sheet, s.totalRows]));
  if (counts.size !== sheets.length) return bad();
  for (const item of file.availableSelections) {
    if (
      !parseAttachmentSelectionSpec(item).ok ||
      item.attachmentId !== file.attachmentId ||
      item.fileRevision !== file.fileRevision ||
      !counts.has(item.sheet)
    )
      return bad();
  }
  const inserted = await db.client.query(
    `INSERT INTO wb30_attachments(attachment_id,tenant_id,space_kind,space_project_id,
    conversation_id,name,mime_type,size_bytes,content_sha256,file_revision,status,available_selections_json,sheets_json,created_by,operation_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::bigint,$9,$10,$11,$12,$13,$14,$15)
    ON CONFLICT (attachment_id) DO NOTHING RETURNING attachment_id`,
    [
      file.attachmentId,
      tenantId,
      space.kind,
      projectOf(space),
      conversationId ?? null,
      name,
      mimeType,
      epochToSql(sizeBytes, 0),
      contentSha256,
      file.fileRevision,
      file.status,
      JSON.stringify(file.availableSelections),
      JSON.stringify(sheets),
      actorId,
      operationId,
    ],
  );
  if (!inserted.rowCount) return wb30Err('REVISION_CONFLICT', 'Attachment could not be created.');
  await db.client.query(`INSERT INTO wb30_attachment_detail(tenant_id,attachment_id,unavailable_reason) VALUES($1,$2,$3)`, [
    tenantId,
    file.attachmentId,
    file.unavailableReason,
  ]);
  for (const [sheet, rows] of Object.entries(file.rowsBySheet)) {
    const seen = new Set<number>();
    for (const row of rows) {
      if (
        !counts.has(sheet) ||
        seen.has(row.rowNumber) ||
        row.rowNumber > counts.get(sheet)! ||
        !rowSchema.safeParse({ row_number: row.rowNumber, cell_values: row.values }).success
      )
        return bad();
      seen.add(row.rowNumber);
      await db.client.query(
        `INSERT INTO wb30_attachment_rows(tenant_id,attachment_id,file_revision,sheet,row_number,cell_values)
        VALUES($1,$2,$3,$4,$5,$6)`,
        [tenantId, file.attachmentId, file.fileRevision, sheet, row.rowNumber, row.values],
      );
    }
  }
  op.resultRevision = file.fileRevision;
  op.changed = true;
  return wb30Ok(undefined);
}

async function selectionInfo(db: Db, query: GetAttachmentSelectionQuery, conversationId?: string) {
  const { space: requested, ...raw } = query;
  const parsed = parseAttachmentSelectionSpec(raw);
  if (!parsed.ok) return parsed;
  const { attachmentId, fileRevision, sheet, range } = parsed.data;
  const { actor } = db.scope;
  const { rows } = await db.client.query(
    `SELECT a.space_kind,a.space_project_id,a.conversation_id,a.created_by,a.file_revision,
    a.status,a.sheets_json,a.size_bytes,d.unavailable_reason FROM wb30_attachments a
    JOIN wb30_attachment_detail d USING(tenant_id,attachment_id) WHERE a.tenant_id=$1 AND a.attachment_id=$2
    ${db.writable ? 'FOR SHARE OF a,d' : ''}`,
    [actor.tenantId, attachmentId],
  );
  if (!rows.length) return missing();
  const f = fileSchema.parse(rows[0]),
    space = spaceFrom(f);
  epochFromSql(f.size_bytes, 0);
  if (!(await db.scope.visible(space, f.created_by)) || (requested && !isDeepStrictEqual(requested, space))) return denied();
  if (conversationId && f.conversation_id && f.conversation_id !== conversationId) return missing();
  if (f.status !== 'ready' || f.unavailable_reason !== null) return unavailable();
  if (f.file_revision !== fileRevision) return conflict(f.file_revision);
  const page = f.sheets_json.find((s) => s.sheet === sheet);
  if (!page) return missing();
  const bounds =
    range.kind === 'rows'
      ? { startRow: range.from, endRow: range.to, startCol: 0, endCol: undefined }
      : requireOk(parseA1Bounds(range.a1));
  if (bounds.endRow > page.totalRows) return bad();
  return wb30Ok({ spec: parsed.data, bounds });
}

async function selection(
  db: Db,
  query: GetAttachmentSelectionQuery,
  conversationId?: string,
): Promise<Wb30Result<GetAttachmentSelectionResult>> {
  const { spec, bounds } = requireOk(await selectionInfo(db, query, conversationId));
  const { attachmentId, fileRevision, sheet } = spec;
  const { actor } = db.scope;
  const data = await db.client.query(
    `SELECT row_number,cell_values FROM wb30_attachment_rows
    WHERE tenant_id=$1 AND attachment_id=$2 AND file_revision=$3 AND sheet=$4 AND row_number BETWEEN $5 AND $6
    ORDER BY row_number ${db.writable ? 'FOR SHARE' : ''}`,
    [actor.tenantId, attachmentId, fileRevision, sheet, bounds.startRow, bounds.endRow],
  );
  if (data.rowCount !== bounds.endRow - bounds.startRow + 1) return unavailable();
  const selected: SheetRow[] = [];
  for (const raw of data.rows) {
    const row = rowSchema.parse(raw);
    if (bounds.endCol !== undefined && bounds.endCol >= row.cell_values.length) return bad();
    selected.push({
      rowNumber: row.row_number,
      values: row.cell_values.slice(bounds.startCol, bounds.endCol === undefined ? undefined : bounds.endCol + 1),
    });
  }
  return wb30Ok({ ...spec, available: true, rows: selected });
}

async function latest(db: Db, space: Wb30Space, bot: string, c: string) {
  const { actor } = db.scope;
  if (!(await db.scope.authority.authorize(actor, space)).ok) return null;
  const {
    rows: [row],
  } = await db.client.query<{ context_revision: string }>(
    `SELECT context_revision FROM wb30_contexts
    WHERE tenant_id=$1 AND (space_kind='project' OR actor_id=$2) AND space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4
      AND bot_id=$5 AND conversation_id=$6 ORDER BY created_at DESC,context_revision COLLATE "C" DESC LIMIT 1`,
    [actor.tenantId, actor.actorId, space.kind, projectOf(space), bot, c],
  );
  return row?.context_revision ?? null;
}

async function checkManifest(
  db: Db,
  thread: ThreadReadPort,
  m: ContextManifestSnapshot,
  mode: 'stage' | 'resolve' | 'materialize',
) {
  const { scope } = db,
    { actor } = scope;
  const { space, botId, conversationId, selections, messageIds, knowledgeRefs } = m;
  if (m.noTransfer && selections.length) return unavailable();
  if (!(await scope.visible(space, actor.actorId))) return denied();
  const c = await loadConversation(db, conversationId, space);
  if (
    c
      ? c.bot_id !== botId
      : messageIds.length > 0 || !(await scope.authority.canReadDraft?.(actor, space, botId, conversationId, db.tx))
  )
    return missing();
  const messages = messageIds.length ? requireOk(await thread.getMessagesByIds(actor, m)) : [];
  if (
    messages.length !== messageIds.length ||
    messages.some(
      (item, i) =>
        item.ref.messageId !== messageIds[i] ||
        !isDeepStrictEqual(item.ref.space, space) ||
        item.ref.botId !== botId ||
        item.ref.conversationId !== conversationId,
    )
  )
    return missing();
  for (const spec of selections) {
    if (mode === 'stage') requireOk(await selection(db, { ...spec, space }, conversationId));
    if (mode === 'resolve') requireOk(await selectionInfo(db, { ...spec, space }, conversationId));
  }
  const confirmed = knowledgeRefs.length
    ? requireOk(
        await scope.authority.knowledgeRefs.listConfirmedKnowledge(actor, {
          space,
          botId,
          requestedRefs: knowledgeRefs,
        }),
      )
    : [];
  const knowledgeItems = [];
  for (const ref of knowledgeRefs) {
    const found = confirmed.find(
      (item) =>
        item.knowledgeId === ref.knowledgeId &&
        item.revision === ref.revision &&
        isDeepStrictEqual(item.scope, ref.scope) &&
        isDeepStrictEqual(item.scope, space),
    );
    if (!found) return denied();
    knowledgeItems.push(found);
  }
  return wb30Ok({ messages, knowledgeItems });
}

async function stage(db: Db, thread: ThreadReadPort, cmd: Wb30Cmd, m: ContextManifestSnapshot) {
  const { space, botId, conversationId, contextRevision, messageIds, selections, knowledgeRefs, noTransfer } = m;
  const { actor } = db.scope;
  if (noTransfer && selections.length) return unavailable();
  if (!isDeepStrictEqual(space, cmd.space) || !identifier.safeParse(contextRevision).success) return bad();
  const parsed = parseStageContextCmd({ ...cmd, botId, conversationId, messageIds, selections, knowledgeRefs, noTransfer });
  if (!parsed.ok) return parsed;
  const op = await db.entity(
    'wb30_context',
    contextRevision,
    hashedId('ctx', actor.actorId, botId, wb30SpaceKey(space), conversationId, contextRevision),
  );
  invariant(op.operationId === cmd.operationId && isDeepStrictEqual(op.space, space));
  await db.policy(space);
  await db.lock('bot', [botId]);
  const bot = await db.client.query(
    `SELECT FROM wb30_bots WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3
    AND space_project_id IS NOT DISTINCT FROM $4 AND (space_kind='project' OR owner_actor_id=$5)
    AND policy_epoch=$6::bigint FOR SHARE`,
    [actor.tenantId, botId, space.kind, projectOf(space), actor.actorId, epochToSql(actor.policyEpoch, 0)],
  );
  if (!bot.rowCount) return missing();
  await db.lock('conversation', [conversationId]);
  await loadConversation(db, conversationId, space, true);
  await db.lock('message', ...ordered(messageIds).map((id) => [conversationId, id]));
  await db.lock('attachment', ...ordered(selections.map((s) => s.attachmentId)).map((id) => [id]));
  const current = await latest(db, space, botId, conversationId);
  if (cmd.expectedPolicyEpoch !== actor.policyEpoch || (cmd.expectedRevision !== null && cmd.expectedRevision !== current))
    return wb30Err('REVISION_CONFLICT', 'Context changed.', { currentRevision: current });
  requireOk(await checkManifest(db, thread, m, 'stage'));
  const inserted = await db.client.query(
    `INSERT INTO wb30_contexts(context_revision,tenant_id,actor_id,space_kind,space_project_id,
    bot_id,conversation_id,message_ids_json,selections_json,knowledge_refs_json,no_transfer,operation_id,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (context_revision) DO NOTHING RETURNING context_revision`,
    [
      contextRevision,
      actor.tenantId,
      actor.actorId,
      space.kind,
      projectOf(space),
      botId,
      conversationId,
      JSON.stringify(messageIds),
      JSON.stringify(selections),
      JSON.stringify(knowledgeRefs),
      noTransfer,
      cmd.operationId,
      m.createdAt,
    ],
  );
  if (!inserted.rowCount) return wb30Err('REVISION_CONFLICT', 'Context could not be created.');
  op.resultRevision = contextRevision;
  op.changed = true;
  return wb30Ok(undefined);
}

export function evidenceStore(scope: PgScope, thread: ThreadReadPort): EvidencePg {
  const port: EvidencePg = {
    putAttachment: (file, tx) => scope.write(tx, (db) => businessEffect(tx, () => put(db, file))),
    stage: (cmd, m, tx) => scope.write(tx, (db) => businessEffect(tx, () => stage(db, thread, cmd, m))),
    latest: (space, bot, c) => scope.read(undefined, (db) => latest(db, space, bot, c)),
    getAttachmentSelection: (actor, query) =>
      answer(() =>
        scope.read(undefined, (db) => {
          scope.assertActor(actor);
          return selection(db, query);
        }),
      ),
    resolveContextManifest: (actor, input) =>
      answer(() =>
        scope.read(undefined, async (db) => {
          scope.assertActor(actor);
          const { space, botId, conversationId, contextRevision } = input;
          if (!(await scope.authority.authorize(actor, space)).ok) return denied();
          const {
            rows: [row],
          } = await db.client.query(
            `SELECT message_ids_json,selections_json,knowledge_refs_json,no_transfer,created_at
        FROM wb30_contexts WHERE tenant_id=$1 AND (space_kind='project' OR actor_id=$2) AND context_revision=$3 AND space_kind=$4
          AND space_project_id IS NOT DISTINCT FROM $5 AND bot_id=$6 AND conversation_id=$7`,
            [actor.tenantId, actor.actorId, contextRevision, space.kind, projectOf(space), botId, conversationId],
          );
          if (!row) return missing();
          const m = {
            contextRevision,
            space,
            botId,
            conversationId,
            messageIds: z.array(identifier).parse(row.message_ids_json),
            selections: z
              .array(z.unknown())
              .parse(row.selections_json)
              .map((x) => requireOk(parseAttachmentSelectionSpec(x))),
            knowledgeRefs: z
              .array(z.unknown())
              .parse(row.knowledge_refs_json)
              .map((x) => requireOk(parseKnowledgeContextRef(x))),
            noTransfer: z.boolean().parse(row.no_transfer),
            createdAt: timestamp.parse(row.created_at),
          };
          requireOk(await checkManifest(db, thread, m, 'resolve'));
          return wb30Ok(m);
        }),
      ),
    materializeContextForExecution: (actor, input) =>
      answer(() =>
        scope.read(undefined, async (db) => {
          const manifest = requireOk(await port.resolveContextManifest(actor, input));
          const { messages, knowledgeItems } = requireOk(await checkManifest(db, thread, manifest, 'materialize'));
          const attachmentSlices: MaterializedAttachmentSlice[] = [];
          const selectedRowMarkers: string[] = [];
          for (const selection of manifest.selections) {
            const result = requireOk(await port.getAttachmentSelection(actor, { ...selection, space: manifest.space }));
            if (!result.available) return unavailable();
            attachmentSlices.push({ selection, rows: result.rows });
            for (const row of result.rows) selectedRowMarkers.push(...row.values);
          }
          return wb30Ok({
            manifest,
            messages,
            attachmentSlices,
            selectedRowMarkers,
            knowledgeItems,
            attachmentReadsDelta: attachmentSlices.length,
          });
        }),
      ),
  };
  return port;
}
