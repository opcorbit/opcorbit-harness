/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified barrel export for OOH-WB1230-BE-A4 Directory Slice.
 */

export {
  BOT_LIFECYCLE_STATES,
  BOT_RUNTIME_STATES,
  canonicalBotName,
  computeBotCounts,
  evaluateBotCapabilities,
  isWriterRole,
  normalizeBotLifecycle,
  normalizeBotRuntime,
  normalizeSearchText,
  sameWb30Space,
  wb30SpaceKey,
  type BotUnavailableReasonCode,
  type EvaluateBotCapabilitiesInput,
  type EvaluatedBotState,
} from './policy.ts';

export {
  GLOBAL_TEMPLATE_TENANT,
  InMemoryDirectoryStore,
  type DirectoryBotRecord,
  type DirectoryBotSourceMode,
  type DirectoryConfigGenerationRequest,
  type DirectoryConversationRecord,
  type DirectoryPreviewRecord,
  type DirectoryStorePort,
  type DirectoryTemplateRecord,
  type DirectoryWorkRecord,
  type SeedDirectoryBotInput,
  type SeedDirectoryConversationInput,
  type SeedDirectoryTemplateInput,
  type SeedDirectoryWorkInput,
} from './store.ts';

export {
  createDirectoryService,
  type DirectoryService,
  type DirectoryServicePorts,
  type UpdateBotDraftConfigCmd,
  type UpdateBotDraftConfigResult,
} from './service.ts';

export {
  WB30_DIRECTORY_ROUTES,
  registerDirectoryRoutes,
} from './routes.ts';

export type { BotPolicyCheckResult, BotPolicyPort } from '../core/ports.ts';
