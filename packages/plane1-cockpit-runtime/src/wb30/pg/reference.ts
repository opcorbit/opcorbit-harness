import { z } from 'zod';
import { wb30Err, wb30Ok, type Wb30Space, type Wb30Result, type Wb30Receipt } from '../core/contracts.ts';
import { sha256Hex } from '../core/schema.ts';
import type { StoredOperationEntry } from '../core/ports.ts';
import { command, type Infrastructure } from './operations.ts';
import { advance, conflict, loadConversation, lockedHead, missing, type Change, type Head } from './thread.ts';
import {
  answer,
  identifier,
  invariant,
  ordered,
  requireOk,
  spaceFrom,
  timestamp,
  type Db,
  type PgScope,
} from './transaction.ts';

export type RefInput = Readonly<{ kind: 'contract' | 'order' | 'url'; value: string }>;
type Bind = Change & Readonly<{ reference: RefInput; receiptIds: readonly string[] }>;
type Approval = Readonly<{
  receiptId: string;
  resourceType: 'deliverable_draft' | 'release';
  resourceId: string;
  version: number;
  recordedAt: string;
}>;
type Hit = Head & Readonly<{ approvals: readonly Approval[] }>;

const sensitiveKeys = new Set([
  'token',
  'signature',
  'credential',
  'api_key',
  'apikey',
  'secret',
  'password',
  'auth',
  'access_token',
  'refresh_token',
  'id_token',
  'authorization',
  'api-key',
  'client_secret',
  'x-amz-credential',
  'x-amz-signature',
  'x-amz-security-token',
  'x-goog-signature',
  'x-goog-credential',
  'sig',
]);
export function canonicalUrl(raw: string): string | null {
  if (
    typeof raw !== 'string' ||
    raw !== raw.trim() ||
    Buffer.byteLength(raw, 'utf8') > 2048 ||
    raw.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(raw) ||
    /%(?![0-9a-f]{2})/i.test(raw) ||
    !/^https?:\/\/[^/?#]/i.test(raw) ||
    /^https?:\/\/[^/?#]*@/i.test(raw)
  )
    return null;
  try {
    const u = new URL(raw);
    if (!u.hostname || u.username || u.password || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
    for (const key of u.searchParams.keys()) {
      if (sensitiveKeys.has(key.toLowerCase())) return null;
    }
    u.hash = '';
    return Buffer.byteLength(u.href, 'utf8') <= 2048 ? u.href : null;
  } catch {
    return null;
  }
}

function normalize(tenantId: string, ref: RefInput) {
  if (!ref || typeof ref.value !== 'string') return null;
  const { kind, value } = ref;
  let canonical: string | null;
  if (kind === 'url') canonical = canonicalUrl(value);
  else if (kind === 'contract' || kind === 'order') {
    if (/[\p{Cc}\p{Cf}]/u.test(value)) return null;
    canonical = value
      .normalize('NFKC')
      .trim()
      .replace(/[a-z]/g, (c) => c.toUpperCase());
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._/-]{0,127}$/u.test(canonical)) return null;
  } else return null;
  return canonical ? { kind, digest: sha256Hex(JSON.stringify(['wb30-ref-v1', tenantId, kind, canonical])) } : null;
}

const approval = z.object({
  receipt_id: identifier,
  resource_type: z.enum(['deliverable_draft', 'release']),
  resource_id: identifier,
  version: z.int().positive(),
  recorded_at: timestamp,
});

// The receipt FK alone cannot constrain the underlying release/draft to this project.
// The final boolean is internal. Existing bindings and every read require an explicit edge.
async function verify(db: Db, c: string, receiptId: string, adding = false): Promise<Approval> {
  const { rows } = await db.client.query(
    `SELECT a.receipt_id,a.resource_type,a.resource_id,a.version,a.recorded_at
    FROM wb30_conversations c
    JOIN approval_receipts a ON a.tenant_id=c.tenant_id AND a.project_id=c.space_project_id
    JOIN releases r ON r.id=a.release_id AND r.tenant_id=c.tenant_id AND r.project_id=c.space_project_id
      AND r.opportunity_id=a.opportunity_id
    JOIN opportunities o ON o.id=a.opportunity_id AND o.tenant_id=c.tenant_id AND o.project_id=c.space_project_id
    JOIN users u ON u.id=a.approver_actor_id AND u.tenant_id=c.tenant_id AND u.id=r.approver_user_id
      AND u.active AND u.allowed_project_ids ? c.space_project_id
    JOIN users v ON v.id=a.reviewer_actor_id AND v.tenant_id=c.tenant_id AND v.active AND v.allowed_project_ids ? c.space_project_id
    LEFT JOIN deliverable_drafts d ON a.resource_type='deliverable_draft' AND d.id=a.resource_id
      AND d.tenant_id=c.tenant_id AND d.project_id=c.space_project_id AND d.release_id=r.id
      AND d.opportunity_id=o.id AND d.version=a.version AND d.rendered_sha256=a.expected_rendered_sha256
    WHERE c.tenant_id=$1 AND c.conversation_id=$2 AND c.space_kind='project' AND a.receipt_id=$3
      AND a.version>=1 AND a.expected_rendered_sha256 COLLATE "C" ~ '^[0-9a-f]{64}$'
      AND a.sod_mode=r.sod_mode AND a.self_review_marker=r.self_review_marker
      AND ((a.sod_mode='two_person' AND NOT r.sme_single_person_mode AND NOT a.self_review_marker
          AND v.id=r.reviewer_user_id AND u.id<>v.id AND u.role IN ('opportunity_approver','sme_owner')
          AND v.role IN ('deliverable_reviewer','sme_owner'))
        OR (a.sod_mode='single_person_self_review' AND a.self_review_marker AND r.sme_single_person_mode
          AND u.id=v.id AND u.role='sme_owner' AND (r.reviewer_user_id IS NULL OR r.reviewer_user_id=u.id)
          AND r.confirmation_stage2_at>r.confirmation_stage1_at))
      AND ((a.resource_type='release' AND a.resource_id=r.id AND a.version=r.version
           AND r.three_field_value_digest=a.expected_rendered_sha256 AND r.server_receipt_id=a.receipt_id)
        OR (a.resource_type='deliverable_draft' AND d.id IS NOT NULL AND d.reviewer_user_id=v.id
           AND d.approval_receipt_id=a.receipt_id))
      AND ($4::boolean OR EXISTS (
        SELECT 1 FROM wb30_thread_approvals e WHERE e.tenant_id=c.tenant_id
          AND e.conversation_id=c.conversation_id AND e.project_id=c.space_project_id AND e.receipt_id=a.receipt_id
      ))`,
    [db.scope.actor.tenantId, c, receiptId, adding],
  );
  if (rows.length !== 1) return requireOk(missing());
  const a = approval.parse(rows[0]);
  return {
    receiptId: a.receipt_id,
    resourceType: a.resource_type,
    resourceId: a.resource_id,
    version: a.version,
    recordedAt: a.recorded_at,
  };
}

async function edges(db: Db, c: string, projectId: string) {
  const { rows } = await db.client.query<{ receipt_id: string }>(
    `SELECT receipt_id FROM wb30_thread_approvals
    WHERE tenant_id=$1 AND conversation_id=$2 AND project_id=$3 ORDER BY receipt_id COLLATE "C"`,
    [db.scope.actor.tenantId, c, projectId],
  );
  return rows.map((row) => row.receipt_id);
}

async function authorized(db: Db, projectId: string, id: string) {
  return db.scope.authority.canReadApproval(db.scope.actor, projectId, id, db.tx);
}

async function approvals(db: Db, c: string, space: Wb30Space) {
  const result: Approval[] = [];
  if (space.kind === 'project') {
    for (const id of await edges(db, c, space.projectId)) {
      if (await authorized(db, space.projectId, id)) result.push(await verify(db, c, id));
    }
  }
  return result;
}

export async function recheckMatter(db: Db, entry: StoredOperationEntry) {
  if (!entry.action.startsWith('wb30.thread.') || entry.action === 'wb30.thread.run.stop') return;
  const c = entry.resourceId;
  if (!c || !(await loadConversation(db, c, entry.space))) requireOk(missing());
  if (entry.action !== 'wb30.thread.reference.bind') return;
  const hit = z
    .object({
      conversationId: identifier,
      approvals: z.array(
        z.object({
          receiptId: identifier,
          resourceType: z.enum(['release', 'deliverable_draft']),
          resourceId: identifier,
          version: z.int(),
          recordedAt: z.iso.datetime(),
        }),
      ),
    })
    .parse(entry.responseData);
  invariant(hit.conversationId === c);
  for (const cached of hit.approvals) {
    if (entry.space.kind !== 'project' || !(await authorized(db, entry.space.projectId, cached.receiptId)))
      requireOk(missing());
    const live = await verify(db, hit.conversationId, cached.receiptId);
    if (
      cached.resourceId !== live.resourceId ||
      cached.version !== live.version ||
      cached.resourceType !== live.resourceType ||
      cached.recordedAt !== live.recordedAt
    )
      requireOk(missing());
  }
}

async function lockReceipts(db: Db, projectId: string, ids: string[]) {
  const t = db.scope.actor.tenantId;
  const opportunities: string[] = [],
    releases: string[] = [],
    drafts: string[] = [];
  await db.lock('receipt', ...ids.map((id) => [projectId, id]));
  for (const id of ids) {
    if (!(await authorized(db, projectId, id))) requireOk(missing());
    const {
      rows: [a],
    } = await db.client.query(
      `SELECT opportunity_id,release_id,resource_type,resource_id
      FROM approval_receipts WHERE tenant_id=$1 AND project_id=$2 AND receipt_id=$3 FOR SHARE`,
      [t, projectId, id],
    );
    if (!a) requireOk(missing());
    opportunities.push(a.opportunity_id);
    releases.push(a.release_id);
    if (a.resource_type === 'deliverable_draft') drafts.push(a.resource_id);
  }
  const groups = [
    ['opportunity', opportunities, 'SELECT id FROM opportunities WHERE tenant_id=$1 AND project_id=$2 AND id=$3 FOR SHARE'],
    ['release', releases, 'SELECT id FROM releases WHERE tenant_id=$1 AND project_id=$2 AND id=$3 FOR SHARE'],
    ['draft', drafts, 'SELECT id FROM deliverable_drafts WHERE tenant_id=$1 AND project_id=$2 AND id=$3 FOR SHARE'],
  ] as const;
  for (const [domain, keys, sql] of groups) {
    const unique = ordered(keys);
    await db.lock(domain, ...unique.map((id) => [projectId, id]));
    for (const key of unique) if ((await db.client.query(sql, [t, projectId, key])).rowCount !== 1) requireOk(missing());
  }
}

async function add(
  db: Db,
  input: Bind,
  reference: NonNullable<ReturnType<typeof normalize>>,
  ids: string[],
): Promise<Wb30Result<Hit>> {
  const head = await lockedHead(db, input);
  if (!head.ok) return head;
  const { space, conversationId: c, operationId } = input;
  const { actor, clock } = db.scope;
  const t = actor.tenantId;
  if (ids.length && space.kind !== 'project') return missing();
  const existing = space.kind === 'project' ? await edges(db, c, space.projectId) : [];
  const visible: string[] = [];
  if (space.kind === 'project') {
    for (const id of existing) if (await authorized(db, space.projectId, id)) visible.push(id);
    await lockReceipts(db, space.projectId, ordered([...visible, ...ids]));
    for (const id of ordered([...visible, ...ids])) await verify(db, c, id, !existing.includes(id));
  }
  const { kind, digest } = reference;
  await db.lock('reference', [kind, digest, c]);
  const now = clock.nowIso();
  const args = [t, c, actor.actorId, operationId, now];
  const result = await db.client.query(
    `INSERT INTO wb30_thread_references(tenant_id,conversation_id,actor_id,operation_id,
    bound_at,kind,canonical_sha256) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT ON CONSTRAINT wb30_thread_references_pkey DO NOTHING RETURNING conversation_id`,
    [...args, kind, digest],
  );
  let added = result.rowCount ?? 0;
  if (!added)
    invariant(
      (
        await db.client.query(
          `SELECT FROM wb30_thread_references
    WHERE tenant_id=$1 AND conversation_id=$2 AND kind=$3 AND canonical_sha256=$4 FOR SHARE`,
          [t, c, kind, digest],
        )
      ).rowCount === 1,
    );
  if (space.kind === 'project')
    for (const id of ids) {
      const edge = await db.client.query(
        `INSERT INTO wb30_thread_approvals(tenant_id,conversation_id,actor_id,operation_id,
      bound_at,project_id,receipt_id) VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT ON CONSTRAINT wb30_thread_approvals_pkey DO NOTHING RETURNING receipt_id`,
        [...args, space.projectId, id],
      );
      if (!edge.rowCount) await verify(db, c, id);
      added += edge.rowCount ?? 0;
    }
  if (!added) return conflict(head.data.revision);
  const next = await advance(db, input, head.data.archivedAt, now);
  return wb30Ok({ ...next, approvals: await approvals(db, c, space) });
}

export function referenceStore(scope: PgScope, ports: Infrastructure) {
  const invalid = () => wb30Err('VALIDATION_ERROR', 'Invalid reference or receipt identifier.');
  return {
    async bind(input: Bind): Promise<Wb30Result<Hit & { receipt: Wb30Receipt }>> {
      const reference = normalize(scope.actor.tenantId, input.reference);
      if (!reference || !Array.isArray(input.receiptIds) || !input.receiptIds.every((id) => identifier.safeParse(id).success))
        return invalid();
      const receiptIds = ordered(input.receiptIds);
      const { conversationId } = input;
      return command<Hit>(
        scope,
        ports,
        input,
        'wb30.thread.reference.bind',
        { conversationId, reference, receiptIds },
        conversationId,
        (db) => add(db, input, reference, receiptIds),
      );
    },
    async lookup(input: RefInput): Promise<Wb30Result<readonly Hit[]>> {
      const ref = normalize(scope.actor.tenantId, input);
      if (!ref) return invalid();
      return answer(() =>
        scope.read(undefined, async (db) => {
          const { rows } = await db.client.query(
            `SELECT c.conversation_id,c.owner_actor_id,c.space_kind,c.space_project_id,
          c.revision,a.archived_at FROM wb30_thread_references r
          JOIN wb30_conversations c USING(tenant_id,conversation_id)
          LEFT JOIN wb30_thread_archive a USING(tenant_id,conversation_id)
          WHERE r.tenant_id=$1 AND r.kind=$2 AND r.canonical_sha256=$3
            AND (c.space_kind='project' OR c.owner_actor_id=$4) ORDER BY c.conversation_id COLLATE "C"`,
            [scope.actor.tenantId, ref.kind, ref.digest, scope.actor.actorId],
          );
          const hits: Hit[] = [];
          for (const row of rows) {
            const space = spaceFrom({ space_kind: row.space_kind, space_project_id: row.space_project_id });
            if (!(await scope.visible(space, row.owner_actor_id))) continue;
            const conversationId = identifier.parse(row.conversation_id);
            hits.push({
              conversationId,
              revision: identifier.parse(row.revision),
              archivedAt: timestamp.nullable().parse(row.archived_at),
              approvals: await approvals(db, conversationId, space),
            });
          }
          return wb30Ok(hits);
        }),
      );
    },
  };
}
