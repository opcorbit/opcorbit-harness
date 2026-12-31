/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified barrel export for OOH-WB1230-BE-A3 · EVIDENCE.
 */

export {
  createContextManifestPort,
  createEvidenceService,
  type CreateArtifactResult,
  type EvidenceService,
  type EvidenceServicePorts,
  type EvidenceTelemetry,
  type GetAttachmentSelectionQuery,
  type GetMessageEvidenceQuery,
  type ListBookmarksResult,
  type MaterializedAttachmentSlice,
  type MaterializedContextExecutionPayload,
  type ProjectAccessPort,
  type SeedArtifactPlanInput,
  type SeedAttachmentInput,
  type SeedEvidenceInput,
  type Wb30PrivateBookmarkView,
  type WorkItemCreationInput,
  type WorkItemCreationResult,
  type WorkItemCreatorPort,
} from './service.ts';

export { registerEvidenceRoutes } from './routes.ts';

export {
  parseA1Bounds,
  parseAttachmentRange,
  parseAttachmentSelectionSpec,
  parseCreateArtifactCmd,
  parseCreateAttachmentCmd,
  parseCreateBookmarkCmd,
  parseCreatePlanTasksCmd,
  parseKnowledgeContextRef,
  parseRangeFromQuery,
  parseSpaceFromQuery,
  parseStageContextCmd,
  refsEqual,
  spaceKey,
  spacesEqual,
  type ParsedA1Bounds,
} from './validation.ts';
