import { and, asc, eq } from 'drizzle-orm';
import type { AgentRevision, BotRecord } from '@contracts/agents';
import { agentRevisions, bots } from '@db/schema/agents';
import type { AppDatabase } from '@/storage/db';
import type { BotInstanceAggregate } from './types';

export interface AgentRepository {
  listBotsByTenant(
    tenantId: string,
    projectIds?: readonly string[],
  ): Promise<BotInstanceAggregate[]>;
  getBotById(
    tenantId: string,
    botId: string,
  ): Promise<BotInstanceAggregate | null>;
  findBotByCanonicalIdentity(
    tenantId: string,
    canonicalIdentity: string,
  ): Promise<BotInstanceAggregate | null>;
  saveNewBot(aggregate: BotInstanceAggregate): Promise<void>;
  updateBot(
    aggregate: BotInstanceAggregate,
    appendedRevision?: AgentRevision,
  ): Promise<void>;
  listRevisions(tenantId: string, botId: string): Promise<AgentRevision[]>;
}

function cloneAggregate(aggregate: BotInstanceAggregate): BotInstanceAggregate {
  return structuredClone(aggregate);
}

/**
 * Pure in-memory repository for deterministic unit tests and
 * zero-DB local preview fallback.
 */
export class InMemoryAgentRepository implements AgentRepository {
  private readonly store = new Map<string, BotInstanceAggregate>();

  private key(tenantId: string, botId: string): string {
    return `${tenantId}::${botId}`;
  }

  async listBotsByTenant(
    tenantId: string,
    projectIds?: readonly string[],
  ): Promise<BotInstanceAggregate[]> {
    const allowedSet = projectIds ? new Set(projectIds) : null;
    const results: BotInstanceAggregate[] = [];
    for (const agg of this.store.values()) {
      if (agg.bot.tenantId !== tenantId) continue;
      if (allowedSet && !allowedSet.has(agg.bot.projectId)) continue;
      results.push(cloneAggregate(agg));
    }
    return results.sort((a, b) =>
      b.bot.updatedAt.localeCompare(a.bot.updatedAt),
    );
  }

  async getBotById(
    tenantId: string,
    botId: string,
  ): Promise<BotInstanceAggregate | null> {
    const found = this.store.get(this.key(tenantId, botId));
    return found ? cloneAggregate(found) : null;
  }

  async findBotByCanonicalIdentity(
    tenantId: string,
    canonicalIdentity: string,
  ): Promise<BotInstanceAggregate | null> {
    for (const agg of this.store.values()) {
      if (
        agg.bot.tenantId === tenantId &&
        agg.canonicalIdentity === canonicalIdentity
      ) {
        return cloneAggregate(agg);
      }
    }
    return null;
  }

  async saveNewBot(aggregate: BotInstanceAggregate): Promise<void> {
    this.store.set(
      this.key(aggregate.bot.tenantId, aggregate.bot.botId),
      cloneAggregate(aggregate),
    );
  }

  async updateBot(
    aggregate: BotInstanceAggregate,
    _appendedRevision?: AgentRevision,
  ): Promise<void> {
    this.store.set(
      this.key(aggregate.bot.tenantId, aggregate.bot.botId),
      cloneAggregate(aggregate),
    );
  }

  async listRevisions(
    tenantId: string,
    botId: string,
  ): Promise<AgentRevision[]> {
    const found = this.store.get(this.key(tenantId, botId));
    if (!found) return [];
    return structuredClone(found.revisions);
  }
}

/**
 * Drizzle ORM / PostgreSQL 18 repository persisting into `bots` and `agent_revisions`
 * (0001_w2_mainnet_102.sql) with in-process metadata projection for extended governance fields.
 */
export class DrizzleAgentRepository implements AgentRepository {
  private readonly db: AppDatabase;
  private readonly metadataCache = new Map<string, BotInstanceAggregate>();

  constructor(db: AppDatabase) {
    this.db = db;
  }

  private key(tenantId: string, botId: string): string {
    return `${tenantId}::${botId}`;
  }

  private hydrateFromRows(
    botRow: typeof bots.$inferSelect,
    revisionRows: Array<typeof agentRevisions.$inferSelect>,
  ): BotInstanceAggregate | null {
    const cached = this.metadataCache.get(this.key(botRow.tenantId, botRow.id));
    const revisions: AgentRevision[] = revisionRows.map((row) => ({
      revisionId: row.id,
      botId: row.botId,
      tenantId: row.tenantId,
      versionNumber: row.versionNumber,
      immutable: true,
      systemPrompt: row.systemPrompt,
      allowedTools: [...row.allowedTools],
      defaultExecutionMode:
        row.defaultExecutionMode as AgentRevision['defaultExecutionMode'],
      configSha256: row.configSha256,
      createdByActorId: row.createdByUserId,
      changeSummary: row.changeSummary,
      createdAt:
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : String(row.createdAt),
    }));

    const activeRevision =
      revisions.find((r) => r.revisionId === botRow.activeRevisionId) ??
      revisions[revisions.length - 1];

    if (!activeRevision) {
      return cached ? cloneAggregate(cached) : null;
    }

    const botRecord: BotRecord = {
      botId: botRow.id,
      tenantId: botRow.tenantId,
      projectId: botRow.projectId,
      displayName: botRow.displayName,
      templateId: botRow.templateId,
      activeRevisionId: activeRevision.revisionId,
      activeVersionNumber: botRow.activeVersionNumber,
      lifecycleStatus: botRow.lifecycleStatus as BotRecord['lifecycleStatus'],
      readinessState: botRow.readinessState as BotRecord['readinessState'],
      inheritsCreatorPrivileges: false,
      policyEpoch: Number(botRow.policyEpoch),
      createdByActorId: botRow.createdByUserId,
      deactivatedAt: botRow.deactivatedAt
        ? botRow.deactivatedAt instanceof Date
          ? botRow.deactivatedAt.toISOString()
          : String(botRow.deactivatedAt)
        : null,
      createdAt:
        botRow.createdAt instanceof Date
          ? botRow.createdAt.toISOString()
          : String(botRow.createdAt),
      updatedAt:
        botRow.updatedAt instanceof Date
          ? botRow.updatedAt.toISOString()
          : String(botRow.updatedAt),
    };

    if (cached) {
      return cloneAggregate({
        ...cached,
        bot: botRecord,
        activeRevision,
        revisions,
      });
    }

    return {
      bot: botRecord,
      canonicalIdentity: botRow.displayName
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase(),
      sourceKind: botRow.sourceKind as BotInstanceAggregate['sourceKind'],
      activeRevision,
      revisions,
      outputFormat: '结构化要点列表',
      requiresOpportunity: botRow.templateId === 'tpl_opp_03' || botRow.templateId === 'tpl_brand_04',
      channelConfigured: true,
      stateSeparation: {
        configSaved: true,
        authorizationStatus:
          botRow.lifecycleStatus === 'active' ? 'authorized' : 'unauthorized',
        executionReadiness:
          botRow.lifecycleStatus === 'deactivated' ||
          botRow.lifecycleStatus === 'paused'
            ? 'blocked_paused_or_deactivated'
            : botRow.readinessState === 'ready_for_internal_use'
              ? 'ready_internal_only'
              : botRow.readinessState === 'ready_for_controlled_production'
                ? 'ready_controlled_production'
                : 'needs_authorization',
        eligibilityReason: null,
      },
      provenance: {
        originKind: botRow.sourceKind as BotInstanceAggregate['sourceKind'],
        sourceTemplateId: botRow.templateId,
        sourceTemplateVersion: botRow.templateId ? 1 : null,
        clonedFromBotId: null,
        clonedFromRevisionId: null,
        clonedFromDisplayName: null,
        provenanceBadge: botRow.templateId ? '源自内置模板' : '自定义助手',
      },
      runtimeBindings: {
        activeGrantIds: [],
        customerInstructions: null,
        conversationHistoryTurnIds: [],
        credentialRefs: [],
        linkedOpportunityIds: [],
        pendingLateFeeCents: 0,
        lateFeeNote: null,
      },
      preferredExecutionMode: activeRevision.defaultExecutionMode,
      preferredChannelVersion: 1,
      preferredChannelStatus: 'available',
      preferredChannelInvalidReason: null,
      existingTaskChannelBindings: [],
      auditTrail: [],
    };
  }

  async listBotsByTenant(
    tenantId: string,
    projectIds?: readonly string[],
  ): Promise<BotInstanceAggregate[]> {
    const botRows = await this.db
      .select()
      .from(bots)
      .where(eq(bots.tenantId, tenantId));
    const allowedSet = projectIds ? new Set(projectIds) : null;

    const results: BotInstanceAggregate[] = [];
    for (const botRow of botRows) {
      if (allowedSet && !allowedSet.has(botRow.projectId)) continue;
      const revRows = await this.db
        .select()
        .from(agentRevisions)
        .where(
          and(
            eq(agentRevisions.tenantId, tenantId),
            eq(agentRevisions.botId, botRow.id),
          ),
        )
        .orderBy(asc(agentRevisions.versionNumber));
      const hydrated = this.hydrateFromRows(botRow, revRows);
      if (hydrated) results.push(hydrated);
    }

    return results.sort((a, b) =>
      b.bot.updatedAt.localeCompare(a.bot.updatedAt),
    );
  }

  async getBotById(
    tenantId: string,
    botId: string,
  ): Promise<BotInstanceAggregate | null> {
    const botRows = await this.db
      .select()
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
    const botRow = botRows[0];
    if (!botRow) return null;

    const revRows = await this.db
      .select()
      .from(agentRevisions)
      .where(
        and(
          eq(agentRevisions.tenantId, tenantId),
          eq(agentRevisions.botId, botId),
        ),
      )
      .orderBy(asc(agentRevisions.versionNumber));

    return this.hydrateFromRows(botRow, revRows);
  }

  async findBotByCanonicalIdentity(
    tenantId: string,
    canonicalIdentity: string,
  ): Promise<BotInstanceAggregate | null> {
    const all = await this.listBotsByTenant(tenantId);
    return (
      all.find((item) => item.canonicalIdentity === canonicalIdentity) ?? null
    );
  }

  async saveNewBot(aggregate: BotInstanceAggregate): Promise<void> {
    const { bot, activeRevision } = aggregate;
    await this.db.transaction(async (tx) => {
      await tx.insert(bots).values({
        id: bot.botId,
        tenantId: bot.tenantId,
        projectId: bot.projectId,
        displayName: bot.displayName,
        templateId: bot.templateId,
        sourceKind: aggregate.sourceKind,
        activeRevisionId: activeRevision.revisionId,
        activeVersionNumber: bot.activeVersionNumber,
        lifecycleStatus: bot.lifecycleStatus,
        readinessState: bot.readinessState,
        inheritsCreatorPrivileges: false,
        policyEpoch: bot.policyEpoch,
        createdByUserId: bot.createdByActorId,
        deactivatedAt: bot.deactivatedAt ? new Date(bot.deactivatedAt) : null,
        createdAt: new Date(bot.createdAt),
        updatedAt: new Date(bot.updatedAt),
      });

      await tx.insert(agentRevisions).values({
        id: activeRevision.revisionId,
        botId: activeRevision.botId,
        tenantId: activeRevision.tenantId,
        versionNumber: activeRevision.versionNumber,
        immutable: true,
        systemPrompt: activeRevision.systemPrompt,
        allowedTools: [...activeRevision.allowedTools],
        defaultExecutionMode: activeRevision.defaultExecutionMode,
        configSha256: activeRevision.configSha256,
        createdByUserId: activeRevision.createdByActorId,
        changeSummary: activeRevision.changeSummary,
        createdAt: new Date(activeRevision.createdAt),
      });
    });

    this.metadataCache.set(
      this.key(bot.tenantId, bot.botId),
      cloneAggregate(aggregate),
    );
  }

  async updateBot(
    aggregate: BotInstanceAggregate,
    appendedRevision?: AgentRevision,
  ): Promise<void> {
    const { bot } = aggregate;
    await this.db.transaction(async (tx) => {
      if (appendedRevision) {
        await tx.insert(agentRevisions).values({
          id: appendedRevision.revisionId,
          botId: appendedRevision.botId,
          tenantId: appendedRevision.tenantId,
          versionNumber: appendedRevision.versionNumber,
          immutable: true,
          systemPrompt: appendedRevision.systemPrompt,
          allowedTools: [...appendedRevision.allowedTools],
          defaultExecutionMode: appendedRevision.defaultExecutionMode,
          configSha256: appendedRevision.configSha256,
          createdByUserId: appendedRevision.createdByActorId,
          changeSummary: appendedRevision.changeSummary,
          createdAt: new Date(appendedRevision.createdAt),
        });
      }

      await tx
        .update(bots)
        .set({
          displayName: bot.displayName,
          activeRevisionId: bot.activeRevisionId,
          activeVersionNumber: bot.activeVersionNumber,
          lifecycleStatus: bot.lifecycleStatus,
          readinessState: bot.readinessState,
          policyEpoch: bot.policyEpoch,
          deactivatedAt: bot.deactivatedAt ? new Date(bot.deactivatedAt) : null,
          updatedAt: new Date(bot.updatedAt),
        })
        .where(and(eq(bots.tenantId, bot.tenantId), eq(bots.id, bot.botId)));
    });

    this.metadataCache.set(
      this.key(bot.tenantId, bot.botId),
      cloneAggregate(aggregate),
    );
  }

  async listRevisions(
    tenantId: string,
    botId: string,
  ): Promise<AgentRevision[]> {
    const rows = await this.db
      .select()
      .from(agentRevisions)
      .where(
        and(
          eq(agentRevisions.tenantId, tenantId),
          eq(agentRevisions.botId, botId),
        ),
      )
      .orderBy(asc(agentRevisions.versionNumber));

    return rows.map((row) => ({
      revisionId: row.id,
      botId: row.botId,
      tenantId: row.tenantId,
      versionNumber: row.versionNumber,
      immutable: true,
      systemPrompt: row.systemPrompt,
      allowedTools: [...row.allowedTools],
      defaultExecutionMode:
        row.defaultExecutionMode as AgentRevision['defaultExecutionMode'],
      configSha256: row.configSha256,
      createdByActorId: row.createdByUserId,
      changeSummary: row.changeSummary,
      createdAt:
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : String(row.createdAt),
    }));
  }
}
