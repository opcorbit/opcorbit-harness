/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified barrel export for OOH-WB1230-BE-B1 Role Slice.
 */

export {
  WB30_ROLE_DEFAULT_TRIAL_DISCLOSURE,
  WB30_ROLE_TRIAL_ISOLATION,
  type BotRoleDraftInput,
  type BotRoleRecord,
  type BotRoleRevisionRecord,
  type BotRoleRevisionSnapshot,
  type BotRoleSnapshotReadPort,
  type BotTrialRecord,
  type ConditionalRoleUpdateResult,
  type CreateBotTrialInput,
  type CreateBotTrialViewResult,
  type GetBotRoleInput,
  type GetBotRoleViewResult,
  type PatchBotRoleInput,
  type PatchBotRoleViewResult,
  type RoleRevisionHistoryEntry,
  type RoleStorePort,
  type SeedBotRoleInput,
} from './types.ts';

export { InMemoryRoleStore } from './store.ts';

export {
  createRoleService,
  type RoleService,
  type RoleServicePorts,
} from './service.ts';

export { WB30_ROLE_ROUTES, registerRoleRoutes } from './routes.ts';
