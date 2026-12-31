/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified barrel export for OOH-WB1230-BE-B2 ACCESS Slice.
 */

export {
  WB30_TOOL_ACCESS_MODES,
  WB30_TOOL_MODE_LABELS,
  allowedModesForCeiling,
  computeAddedGrantIds,
  computeEffectiveGrantIds,
  computeEffectiveIntersection,
  deduplicateWb30Spaces,
  defaultSpaceGrantId,
  defaultToolGrantId,
  formatAccessAuditSummary,
  intersectToolAccessModes,
  isValidToolAccessMode,
  isWriterRole,
  modeExceedsCeiling,
  normalizeToolAccessMode,
  sameWb30Space,
  wb30SpaceKey,
  type AccessAuditSummaryInput,
  type AccessDeniedLayer,
  type EffectiveGrantInput,
  type IntersectionEvaluation,
  type IntersectionPolicyInput,
} from './policy.ts';

export {
  InMemoryAccessStore,
  type AccessAuditEventKind,
  type AccessAuditFilter,
  type AccessSkillRecord,
  type AccessStorePort,
  type AccessToolRecord,
  type BotAccessRecord,
  type ConsumedConfirmationRecord,
  type ProjectPolicyRecord,
  type SeedBotAccessInput,
  type SeedBotAccessSkillInput,
  type SeedBotAccessToolInput,
  type SeedProjectPolicyInput,
  type SeedSubjectPolicyInput,
  type StoredAccessAuditEntry,
  type SubjectPolicyRecord,
} from './store.ts';

export {
  parseAccessSpaceFromQuery,
  parseActionConfirmation,
  parsePatchBotAccessInput,
  type NormalizedPatchBotAccessInput,
  type NormalizedSkillChange,
  type NormalizedToolChange,
  type Wb30ActionConfirmation,
} from './validation.ts';

export {
  createAccessService,
  evaluateEffectiveToolAccess,
  type AccessAuditEntryView,
  type AccessAuditResult,
  type AccessEvaluationCallContext,
  type AccessPatchResult,
  type AccessService,
  type AccessServicePorts,
  type AccessSkillView,
  type AccessToolView,
  type AccessViewResult,
  type CopyBotAccessResult,
  type EffectiveToolAccessDecision,
  type StandaloneToolAccessEvaluationContext,
} from './service.ts';

export { WB30_ACCESS_ROUTES, registerAccessRoutes } from './routes.ts';
