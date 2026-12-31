/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified barrel export for OOH-WB1230-BE-B4 Knowledge Slice.
 */

export {
  InMemoryKnowledgeStore,
  sameWb30Ref,
  sameWb30Space,
  wb30SpaceKey,
  type BotKnowledgeLinkRecord,
  type BotPreferenceAuditAction,
  type BotPreferenceAuditRecord,
  type KnowledgeBotRecord,
  type KnowledgeLibraryAclPort,
  type KnowledgeLibraryAclSnapshot,
  type KnowledgeLibraryCatalogRecord,
  type KnowledgeLibraryReadGrant,
  type KnowledgeSourceCatalogRecord,
  type KnowledgeSourceReadGrant,
  type KnowledgeSourceReadPort,
  type KnowledgeStorePort,
  type SeedKnowledgeBotInput,
  type SeedKnowledgeLibraryInput,
  type SeedKnowledgeSourceInput,
  type StoredBotPreferenceRecord,
} from './store.ts';

export {
  createKnowledgeRefPort,
  createKnowledgeService,
  type GetBotKnowledgeProjectionResult,
  type GetBotPreferenceAuditResult,
  type KnowledgeCacheStats,
  type KnowledgeService,
  type KnowledgeServicePorts,
} from './service.ts';

export {
  WB30_KNOWLEDGE_ROUTES,
  registerKnowledgeRoutes,
} from './routes.ts';

export type {
  ConfirmedKnowledgeItem,
  KnowledgeRefPort,
} from '../core/ports.ts';
