import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { ip01Drafts } from '@db/schema/ip01-drafts';

export type Ip01Draft = typeof ip01Drafts.$inferSelect;
export type Ip01DraftScope = Pick<Ip01Draft, 'tenantId' | 'userId' | 'projectId' | 'botId'>;
type DraftTransaction = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

export interface Ip01DraftWorkSource extends Ip01DraftScope {
  kind: 'approved_draft';
  draftId: string;
  draftVersion: number;
  workItemId: string;
}

/** The writer creates the work and its source relation inside this transaction. */
export type Ip01DraftWorkWriter = (
  tx: DraftTransaction,
  source: Ip01DraftWorkSource,
) => Promise<void>;

export class Ip01DraftError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
    this.name = 'Ip01DraftError';
  }
}

function scopeFilter(scope: Ip01DraftScope) {
  return and(
    eq(ip01Drafts.tenantId, scope.tenantId),
    eq(ip01Drafts.userId, scope.userId),
    eq(ip01Drafts.projectId, scope.projectId),
    eq(ip01Drafts.botId, scope.botId),
  );
}

function requireDraftBody(body: string): void {
  if (typeof body !== 'string' || !body.trim() || body.includes('\u0000')) {
    throw new Ip01DraftError('IP01_INVALID_DRAFT_BODY', 'Draft text is required', 422);
  }
}

function draftNotFound() {
  return new Ip01DraftError('IP01_DRAFT_NOT_FOUND', 'Draft not found', 404);
}

async function privateDraftQuery<T>(query: () => Promise<T>): Promise<T> {
  try {
    return await query();
  } catch (error) {
    if (error instanceof Ip01DraftError) throw error;
    // Drizzle includes SQL parameter values in query errors. Never expose that error or its cause.
    throw new Ip01DraftError('IP01_DRAFT_STORAGE_FAILED', 'Draft storage operation failed', 503);
  }
}

/**
 * The private draft service owns the only writes to ip01_drafts.
 * Only scoped draft views read the body. Approval selects metadata and never reads it.
 */
export class Ip01DraftService {
  private readonly db: NodePgDatabase;

  constructor(
    pool: Pool,
    private readonly canAccess: (scope: Ip01DraftScope) => boolean,
  ) {
    this.db = drizzle(pool, { logger: false });
  }

  private requireScope({ tenantId, userId, projectId, botId }: Ip01DraftScope): Ip01DraftScope {
    const scope = { tenantId, userId, projectId, botId };
    if (!tenantId || !userId || !projectId || !botId || !this.canAccess(scope)) {
      throw draftNotFound();
    }
    return scope;
  }

  async save(target: Ip01DraftScope, body: string): Promise<Ip01Draft> {
    const scope = this.requireScope(target);
    requireDraftBody(body);
    return privateDraftQuery(async () => {
      const [draft] = await this.db.insert(ip01Drafts).values({
        ...scope, draftId: randomUUID(), body, version: 1,
      }).returning();
      if (!draft) throw new Error('Draft insert returned no row');
      return draft;
    });
  }

  async get(target: Ip01DraftScope, draftId: string): Promise<Ip01Draft | null> {
    const scope = this.requireScope(target);
    return privateDraftQuery(async () => {
      const [draft] = await this.db.select().from(ip01Drafts).where(
        and(scopeFilter(scope), eq(ip01Drafts.draftId, draftId)),
      );
      return draft ?? null;
    });
  }

  async list(target: Ip01DraftScope): Promise<Ip01Draft[]> {
    const scope = this.requireScope(target);
    return privateDraftQuery(async () => this.db.select().from(ip01Drafts)
      .where(scopeFilter(scope))
      .orderBy(desc(ip01Drafts.updatedAt), ip01Drafts.draftId));
  }

  async edit(
    target: Ip01DraftScope,
    draftId: string,
    expectedVersion: number,
    body: string,
  ): Promise<Ip01Draft> {
    const scope = this.requireScope(target);
    requireDraftBody(body);
    return privateDraftQuery(() => this.db.transaction(async (tx) => {
      const filter = await this.lockVersion(tx, scope, draftId, expectedVersion);
      if (filter.workItemId !== null) {
        throw new Ip01DraftError('IP01_DRAFT_APPROVED', 'Approved draft is immutable', 409);
      }
      const [draft] = await tx.update(ip01Drafts).set({
        body, version: expectedVersion + 1, updatedAt: new Date(),
      }).where(filter.where).returning();
      if (!draft) throw draftNotFound();
      return draft;
    }));
  }

  async approveAsWork(
    target: Ip01DraftScope,
    input: { draftId: string; expectedVersion: number; approved: true },
    createWork: Ip01DraftWorkWriter,
    reconcileWork?: Ip01DraftWorkWriter,
  ): Promise<Ip01DraftWorkSource> {
    const scope = this.requireScope(target);
    const { draftId, expectedVersion, approved } = input;
    if (approved !== true) {
      throw new Ip01DraftError('IP01_DRAFT_APPROVAL_REQUIRED', 'Explicit approval is required', 422);
    }
    return privateDraftQuery(() => this.db.transaction(async (tx) => {
      const locked = await this.lockVersion(tx, scope, draftId, expectedVersion);
      const source: Ip01DraftWorkSource = {
        kind: 'approved_draft', ...scope, draftId, draftVersion: expectedVersion,
        workItemId: locked.workItemId ?? `wi_ip01_${randomUUID()}`,
      };
      if (locked.workItemId === null) {
        await createWork(tx, { ...source });
        this.requireScope(scope);
        await tx.update(ip01Drafts).set({
          workItemId: source.workItemId, updatedAt: new Date(),
        }).where(locked.where);
        this.requireScope(scope);
      } else if (reconcileWork) {
        await reconcileWork(tx, { ...source });
        this.requireScope(scope);
      }
      return source;
    }));
  }

  private async lockVersion(
    tx: DraftTransaction,
    scope: Ip01DraftScope,
    draftId: string,
    expectedVersion: number,
  ) {
    const where = and(scopeFilter(scope), eq(ip01Drafts.draftId, draftId));
    const [locked] = await tx.select({
      version: ip01Drafts.version, workItemId: ip01Drafts.workItemId,
    }).from(ip01Drafts).where(where).for('update');
    if (!locked) throw draftNotFound();
    this.requireScope(scope);
    if (locked.version !== expectedVersion) {
      throw new Ip01DraftError('IP01_DRAFT_VERSION_MISMATCH', 'Draft version has changed', 412);
    }
    return { where, workItemId: locked.workItemId };
  }
}
