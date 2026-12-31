/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A4 Directory Storage Port & Transactional In-Memory Store.
 *
 * Implements `TransactionalStateSlice` so all directory mutations roll back
 * atomically with core `wb30_operations`/`wb30_audit`/`wb30_outbox` and survive
 * snapshot-based process restart readback.
 */

import type {
  BotLifecycleState,
  BotRuntimeState,
  Wb30BotConfigDraft,
  Wb30BotOverviewConversation,
  Wb30BotOverviewWork,
  Wb30BotPreviewMode,
  Wb30BotTemplate,
  Wb30Space,
} from '../core/contracts.ts';
import type { ClockPort, Wb30TransactionContext } from '../core/ports.ts';
import { SystemClock } from '../core/system-clock.ts';
import type { TransactionalStateSlice } from '../core/test-harness.ts';
import {
  canonicalBotName,
  normalizeBotLifecycle,
  normalizeBotRuntime,
  sameWb30Space,
  wb30SpaceKey,
} from './policy.ts';

export type DirectoryBotSourceMode =
  | 'description'
  | 'template'
  | 'blank'
  | 'copy'
  | 'seeded';

export type DirectoryBotRecord = Readonly<{
  botId: string;
  tenantId: string;
  ownerActorId: string;
  space: Wb30Space;
  allowedSpaces: readonly Wb30Space[];
  name: string;
  canonicalName: string;
  responsibility: string;
  systemPrompt: string;
  outputFormat: string;
  lifecycle: BotLifecycleState;
  runtime: BotRuntimeState;
  botVersion: number;
  botRevision: string;
  permissionRevision: string;
  modelRevision: string;
  knowledgeRevision: string;
  policyEpoch: number;
  defaultModelId: string;
  sourceMode: DirectoryBotSourceMode;
  sourceTemplateId: string | null;
  sourceTemplateRevision: string | null;
  sourcePreviewId: string | null;
  copiedFromBotId: string | null;
  /** Sensitive runtime fields: NEVER exposed in DTO/audit and NEVER copied on bot copy. */
  credentials: readonly string[];
  activeDelegations: readonly string[];
  grantIds: readonly string[];
  pausedReason: string | null;
  reauthorizedAt: string | null;
  createdByActorId: string;
  createdAt: string;
  updatedAt: string;
}>;

export type DirectoryTemplateRecord = Readonly<{
  tenantId: string;
  templateId: string;
  templateRevision: string;
  name: string;
  summary: string;
  systemPrompt: string;
  outputFormat: string;
  createdAt: string;
  updatedAt: string;
}>;

export type DirectoryPreviewRecord = Readonly<{
  previewId: string;
  tenantId: string;
  actorId: string;
  operationId: string;
  space: Wb30Space;
  mode: Wb30BotPreviewMode;
  templateId: string | null;
  templateRevision: string | null;
  config: Wb30BotConfigDraft;
  configGenerationRequested: boolean;
  configGenerationRequestId: string | null;
  consumedByBotId: string | null;
  createdAt: string;
}>;

export type DirectoryConfigGenerationRequest = Readonly<{
  requestId: string;
  tenantId: string;
  actorId: string;
  operationId: string;
  previewId: string;
  space: Wb30Space;
  mode: Wb30BotPreviewMode;
  createdAt: string;
}>;

export type DirectoryConversationRecord = Wb30BotOverviewConversation &
  Readonly<{
    tenantId: string;
    actorId: string;
  }>;

export type DirectoryWorkRecord = Wb30BotOverviewWork &
  Readonly<{
    tenantId: string;
    actorId: string;
  }>;

export type SeedDirectoryBotInput = Readonly<{
  botId: string;
  tenantId: string;
  ownerActorId: string;
  space: Wb30Space;
  allowedSpaces?: readonly Wb30Space[];
  name: string;
  responsibility?: string;
  systemPrompt?: string;
  outputFormat?: string;
  lifecycle?: unknown;
  runtime?: unknown;
  botVersion?: number;
  botRevision?: string;
  permissionRevision?: string;
  modelRevision?: string;
  knowledgeRevision?: string;
  policyEpoch?: number;
  defaultModelId?: string;
  sourceMode?: DirectoryBotSourceMode;
  sourceTemplateId?: string | null;
  sourceTemplateRevision?: string | null;
  sourcePreviewId?: string | null;
  copiedFromBotId?: string | null;
  credentials?: readonly string[];
  activeDelegations?: readonly string[];
  grantIds?: readonly string[];
  pausedReason?: string | null;
  reauthorizedAt?: string | null;
  createdByActorId?: string;
  createdAt?: string;
  updatedAt?: string;
}>;

export type SeedDirectoryTemplateInput = Readonly<{
  tenantId?: string;
  templateId: string;
  templateRevision: string;
  name: string;
  summary: string;
  systemPrompt: string;
  outputFormat: string;
  createdAt?: string;
  updatedAt?: string;
}>;

export type SeedDirectoryConversationInput = DirectoryConversationRecord;
export type SeedDirectoryWorkInput = DirectoryWorkRecord;

export interface DirectoryStorePort {
  listBotsByTenant(
    tenantId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly DirectoryBotRecord[]>;

  getBot(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<DirectoryBotRecord | null>;

  findBotByCanonicalNameInSpace(
    tenantId: string,
    space: Wb30Space,
    ownerActorId: string,
    canonicalName: string,
    excludeBotId?: string,
    tx?: Wb30TransactionContext,
  ): Promise<DirectoryBotRecord | null>;

  saveBot(
    record: DirectoryBotRecord,
    tx?: Wb30TransactionContext,
  ): Promise<DirectoryBotRecord>;

  listTemplates(
    tenantId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly Wb30BotTemplate[]>;

  getTemplate(
    tenantId: string,
    templateId: string,
    tx?: Wb30TransactionContext,
  ): Promise<Wb30BotTemplate | null>;

  savePreview(
    record: DirectoryPreviewRecord,
    tx?: Wb30TransactionContext,
  ): Promise<DirectoryPreviewRecord>;

  getPreview(
    tenantId: string,
    previewId: string,
    tx?: Wb30TransactionContext,
  ): Promise<DirectoryPreviewRecord | null>;

  recordConfigGenerationRequest(
    request: DirectoryConfigGenerationRequest,
    tx?: Wb30TransactionContext,
  ): Promise<void>;

  listConfigGenerationRequests(
    tenantId: string,
  ): Promise<readonly DirectoryConfigGenerationRequest[]>;

  listConversationsForBot(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly DirectoryConversationRecord[]>;

  listWorkForBot(
    tenantId: string,
    botId: string,
    tx?: Wb30TransactionContext,
  ): Promise<readonly DirectoryWorkRecord[]>;
}

interface SerializedDirectoryStore {
  readonly bots: readonly DirectoryBotRecord[];
  readonly templates: readonly DirectoryTemplateRecord[];
  readonly previews: readonly DirectoryPreviewRecord[];
  readonly configGenerationRequests: readonly DirectoryConfigGenerationRequest[];
  readonly conversations: readonly DirectoryConversationRecord[];
  readonly work: readonly DirectoryWorkRecord[];
}

function tenantBotKey(tenantId: string, botId: string): string {
  return `${tenantId}\u0000${botId}`;
}

function tenantTemplateKey(tenantId: string, templateId: string): string {
  return `${tenantId}\u0000${templateId}`;
}

function tenantPreviewKey(tenantId: string, previewId: string): string {
  return `${tenantId}\u0000${previewId}`;
}

function deduplicateSpaces(spaces: readonly Wb30Space[]): readonly Wb30Space[] {
  const seen = new Set<string>();
  const out: Wb30Space[] = [];
  for (const space of spaces) {
    const key = wb30SpaceKey(space);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(Object.freeze(structuredClone(space)));
    }
  }
  return Object.freeze(out);
}

export const GLOBAL_TEMPLATE_TENANT = '*' as const;

export class InMemoryDirectoryStore
  implements DirectoryStorePort, TransactionalStateSlice
{
  readonly name: string;

  private readonly clock: ClockPort;
  private readonly bots = new Map<string, DirectoryBotRecord>();
  private readonly templates = new Map<string, DirectoryTemplateRecord>();
  private readonly previews = new Map<string, DirectoryPreviewRecord>();
  private readonly configGenerationRequests: DirectoryConfigGenerationRequest[] = [];
  private readonly conversations: DirectoryConversationRecord[] = [];
  private readonly work: DirectoryWorkRecord[] = [];

  constructor(
    options?: Readonly<{
      name?: string;
      seedDefaultTemplates?: boolean;
      clock?: ClockPort;
    }>,
  ) {
    this.name = options?.name ?? 'wb30-directory';
    this.clock = options?.clock ?? new SystemClock();
    if (options?.seedDefaultTemplates !== false) {
      const seededAt = this.clock.nowIso();
      this.seedTemplate({
        tenantId: GLOBAL_TEMPLATE_TENANT,
        templateId: 'tpl_meeting_minutes',
        templateRevision: 'tplrev-1',
        name: '纪要助手',
        summary: '整理会议纪要、决定、待办与负责人。',
        systemPrompt: '仅根据提供的会议记录整理决定、待办、负责人与截止日期，缺少日期标注待确认。',
        outputFormat: '决定清单 / 待办事项（负责人、日期）',
        createdAt: seededAt,
        updatedAt: seededAt,
      });
      this.seedTemplate({
        tenantId: GLOBAL_TEMPLATE_TENANT,
        templateId: 'tpl_research_analyst',
        templateRevision: 'tplrev-1',
        name: '调研分析助手',
        summary: '核查材料出处、比较方案差异并列出关键缺口。',
        systemPrompt: '先给结论再给证据出处，严格区分事实、判断与信息缺口。',
        outputFormat: '核心结论 / 证据对照 / 信息缺口',
        createdAt: seededAt,
        updatedAt: seededAt,
      });
    }
  }

  seedBot(input: SeedDirectoryBotInput): DirectoryBotRecord {
    const botVersion = input.botVersion ?? 1;
    const timestamp = input.updatedAt ?? input.createdAt ?? this.clock.nowIso();
    const spaces = deduplicateSpaces(
      input.allowedSpaces && input.allowedSpaces.length > 0
        ? [input.space, ...input.allowedSpaces]
        : [input.space],
    );
    const record: DirectoryBotRecord = Object.freeze({
      botId: input.botId,
      tenantId: input.tenantId,
      ownerActorId: input.ownerActorId,
      space: Object.freeze(structuredClone(input.space)),
      allowedSpaces: spaces,
      name: input.name,
      canonicalName: canonicalBotName(input.name),
      responsibility: input.responsibility ?? '',
      systemPrompt: input.systemPrompt ?? '',
      outputFormat: input.outputFormat ?? '结构化结论',
      lifecycle: normalizeBotLifecycle(input.lifecycle),
      runtime: normalizeBotRuntime(input.runtime),
      botVersion,
      botRevision: input.botRevision ?? `botrev-${botVersion}`,
      permissionRevision: input.permissionRevision ?? 'permrev-1',
      modelRevision: input.modelRevision ?? 'modelrev-1',
      knowledgeRevision: input.knowledgeRevision ?? 'kbrev-1',
      policyEpoch: input.policyEpoch ?? 1,
      defaultModelId: input.defaultModelId ?? 'offline-stub-default',
      sourceMode: input.sourceMode ?? 'seeded',
      sourceTemplateId: input.sourceTemplateId ?? null,
      sourceTemplateRevision: input.sourceTemplateRevision ?? null,
      sourcePreviewId: input.sourcePreviewId ?? null,
      copiedFromBotId: input.copiedFromBotId ?? null,
      credentials: Object.freeze([...(input.credentials ?? [])]),
      activeDelegations: Object.freeze([...(input.activeDelegations ?? [])]),
      grantIds: Object.freeze([...(input.grantIds ?? [])]),
      pausedReason: input.pausedReason ?? null,
      reauthorizedAt: input.reauthorizedAt ?? null,
      createdByActorId: input.createdByActorId ?? input.ownerActorId,
      createdAt: input.createdAt ?? timestamp,
      updatedAt: timestamp,
    });
    this.bots.set(tenantBotKey(record.tenantId, record.botId), record);
    return structuredClone(record);
  }

  seedTemplate(input: SeedDirectoryTemplateInput): DirectoryTemplateRecord {
    const timestamp = input.updatedAt ?? input.createdAt ?? this.clock.nowIso();
    const record: DirectoryTemplateRecord = Object.freeze({
      tenantId: input.tenantId ?? GLOBAL_TEMPLATE_TENANT,
      templateId: input.templateId,
      templateRevision: input.templateRevision,
      name: input.name,
      summary: input.summary,
      systemPrompt: input.systemPrompt,
      outputFormat: input.outputFormat,
      createdAt: input.createdAt ?? timestamp,
      updatedAt: timestamp,
    });
    this.templates.set(tenantTemplateKey(record.tenantId, record.templateId), record);
    return structuredClone(record);
  }

  seedConversation(input: SeedDirectoryConversationInput): void {
    this.conversations.push(Object.freeze(structuredClone(input)));
  }

  seedWork(input: SeedDirectoryWorkInput): void {
    this.work.push(Object.freeze(structuredClone(input)));
  }

  async listBotsByTenant(tenantId: string): Promise<readonly DirectoryBotRecord[]> {
    const out: DirectoryBotRecord[] = [];
    for (const record of this.bots.values()) {
      if (record.tenantId === tenantId) {
        out.push(structuredClone(record));
      }
    }
    return Object.freeze(out);
  }

  async getBot(
    tenantId: string,
    botId: string,
  ): Promise<DirectoryBotRecord | null> {
    const found = this.bots.get(tenantBotKey(tenantId, botId));
    return found ? structuredClone(found) : null;
  }

  async findBotByCanonicalNameInSpace(
    tenantId: string,
    space: Wb30Space,
    ownerActorId: string,
    canonicalName: string,
    excludeBotId?: string,
  ): Promise<DirectoryBotRecord | null> {
    for (const record of this.bots.values()) {
      if (record.tenantId !== tenantId) continue;
      if (excludeBotId !== undefined && record.botId === excludeBotId) continue;
      if (record.canonicalName !== canonicalName) continue;
      const inSpace = record.allowedSpaces.some((s) => sameWb30Space(s, space));
      if (!inSpace) continue;
      if (space.kind === 'personal' && record.ownerActorId !== ownerActorId) {
        continue;
      }
      return structuredClone(record);
    }
    return null;
  }

  async saveBot(record: DirectoryBotRecord): Promise<DirectoryBotRecord> {
    const frozen: DirectoryBotRecord = Object.freeze(structuredClone(record));
    this.bots.set(tenantBotKey(frozen.tenantId, frozen.botId), frozen);
    return structuredClone(frozen);
  }

  async listTemplates(tenantId: string): Promise<readonly Wb30BotTemplate[]> {
    const byId = new Map<string, Wb30BotTemplate>();
    const tenantTemplateNames = new Set<string>();
    for (const tpl of this.templates.values()) {
      if (tpl.tenantId === tenantId) {
        tenantTemplateNames.add(tpl.name.trim().toLowerCase());
      }
    }
    // Global defaults first; tenant-specific overrides take precedence by templateId or normalized name.
    for (const tpl of this.templates.values()) {
      if (tpl.tenantId === GLOBAL_TEMPLATE_TENANT) {
        if (tenantTemplateNames.has(tpl.name.trim().toLowerCase())) {
          continue;
        }
        byId.set(
          tpl.templateId,
          Object.freeze({
            templateId: tpl.templateId,
            templateRevision: tpl.templateRevision,
            name: tpl.name,
            summary: tpl.summary,
            systemPrompt: tpl.systemPrompt,
            outputFormat: tpl.outputFormat,
          }),
        );
      }
    }
    for (const tpl of this.templates.values()) {
      if (tpl.tenantId === tenantId) {
        byId.set(
          tpl.templateId,
          Object.freeze({
            templateId: tpl.templateId,
            templateRevision: tpl.templateRevision,
            name: tpl.name,
            summary: tpl.summary,
            systemPrompt: tpl.systemPrompt,
            outputFormat: tpl.outputFormat,
          }),
        );
      }
    }
    const items = Array.from(byId.values()).sort((a, b) =>
      a.templateId < b.templateId ? -1 : a.templateId > b.templateId ? 1 : 0,
    );
    return Object.freeze(items);
  }

  async getTemplate(
    tenantId: string,
    templateId: string,
  ): Promise<Wb30BotTemplate | null> {
    const tenantTpl = this.templates.get(tenantTemplateKey(tenantId, templateId));
    const found =
      tenantTpl ??
      this.templates.get(tenantTemplateKey(GLOBAL_TEMPLATE_TENANT, templateId));
    if (!found) {
      return null;
    }
    return Object.freeze({
      templateId: found.templateId,
      templateRevision: found.templateRevision,
      name: found.name,
      summary: found.summary,
      systemPrompt: found.systemPrompt,
      outputFormat: found.outputFormat,
    });
  }

  async savePreview(
    record: DirectoryPreviewRecord,
  ): Promise<DirectoryPreviewRecord> {
    const frozen: DirectoryPreviewRecord = Object.freeze(structuredClone(record));
    this.previews.set(tenantPreviewKey(frozen.tenantId, frozen.previewId), frozen);
    return structuredClone(frozen);
  }

  async getPreview(
    tenantId: string,
    previewId: string,
  ): Promise<DirectoryPreviewRecord | null> {
    const found = this.previews.get(tenantPreviewKey(tenantId, previewId));
    return found ? structuredClone(found) : null;
  }

  async recordConfigGenerationRequest(
    request: DirectoryConfigGenerationRequest,
  ): Promise<void> {
    this.configGenerationRequests.push(Object.freeze(structuredClone(request)));
  }

  async listConfigGenerationRequests(
    tenantId: string,
  ): Promise<readonly DirectoryConfigGenerationRequest[]> {
    return Object.freeze(
      this.configGenerationRequests
        .filter((req) => req.tenantId === tenantId)
        .map((req) => structuredClone(req)),
    );
  }

  async listConversationsForBot(
    tenantId: string,
    botId: string,
  ): Promise<readonly DirectoryConversationRecord[]> {
    return Object.freeze(
      this.conversations
        .filter((c) => c.tenantId === tenantId && c.botId === botId)
        .map((c) => structuredClone(c)),
    );
  }

  async listWorkForBot(
    tenantId: string,
    botId: string,
  ): Promise<readonly DirectoryWorkRecord[]> {
    return Object.freeze(
      this.work
        .filter((w) => w.tenantId === tenantId && w.botId === botId)
        .map((w) => structuredClone(w)),
    );
  }

  captureSnapshot(): SerializedDirectoryStore {
    return {
      bots: structuredClone(Array.from(this.bots.values())),
      templates: structuredClone(Array.from(this.templates.values())),
      previews: structuredClone(Array.from(this.previews.values())),
      configGenerationRequests: structuredClone(this.configGenerationRequests),
      conversations: structuredClone(this.conversations),
      work: structuredClone(this.work),
    };
  }

  restoreSnapshot(snapshot: unknown): void {
    if (!snapshot || typeof snapshot !== 'object') {
      return;
    }
    const parsed = structuredClone(snapshot) as SerializedDirectoryStore;
    this.bots.clear();
    for (const bot of parsed.bots ?? []) {
      this.bots.set(tenantBotKey(bot.tenantId, bot.botId), Object.freeze(bot));
    }
    this.templates.clear();
    for (const tpl of parsed.templates ?? []) {
      this.templates.set(
        tenantTemplateKey(tpl.tenantId, tpl.templateId),
        Object.freeze(tpl),
      );
    }
    this.previews.clear();
    for (const preview of parsed.previews ?? []) {
      this.previews.set(
        tenantPreviewKey(preview.tenantId, preview.previewId),
        Object.freeze(preview),
      );
    }
    this.configGenerationRequests.length = 0;
    for (const req of parsed.configGenerationRequests ?? []) {
      this.configGenerationRequests.push(Object.freeze(req));
    }
    this.conversations.length = 0;
    for (const conv of parsed.conversations ?? []) {
      this.conversations.push(Object.freeze(conv));
    }
    this.work.length = 0;
    for (const item of parsed.work ?? []) {
      this.work.push(Object.freeze(item));
    }
  }
}
