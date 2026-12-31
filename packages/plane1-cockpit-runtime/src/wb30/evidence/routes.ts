/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Collision-safe WB30 route registration for Wave A3 (EVIDENCE).
 * Registers strictly under `/api/plane1/ip01/wb30/**` via `Wb30RouterRegistry`.
 */

import {
  WB30_ROUTE_PREFIX,
  isValidWb30Identifier,
  wb30Err,
  type Wb30RouterRegistry,
} from '../core/index.ts';
import type { EvidenceService } from './service.ts';
import {
  assertSafeEvidenceInput,
  parseRangeFromQuery,
  parseSpaceFromQuery,
} from './validation.ts';

function readQueryParam(
  query: Readonly<Record<string, string>>,
  key: string,
): string | undefined {
  return Object.hasOwn(query, key) ? query[key] : undefined;
}

export function registerEvidenceRoutes(
  router: Wb30RouterRegistry,
  service: EvidenceService,
): void {
  // 1. POST /attachments
  router.register({
    slice: 'evidence',
    method: 'POST',
    pattern: `${WB30_ROUTE_PREFIX}/attachments`,
    requiresWriteAccess: true,
    summary: 'Register synthetic attachment and return available selection bounds',
    handler: async (req) => service.createAttachment(req.actor, req.body),
  });

  // 2. GET /messages/:mid/evidence
  router.register({
    slice: 'evidence',
    method: 'GET',
    pattern: `${WB30_ROUTE_PREFIX}/messages/:mid/evidence`,
    requiresWriteAccess: false,
    summary: 'Read evidence citations strictly for explicit target message :mid (F3)',
    handler: async (req) => {
      const qGuard = assertSafeEvidenceInput(req.query, 'query');
      if (!qGuard.ok) return qGuard;

      const mid = req.params.mid;
      if (!isValidWb30Identifier(mid)) {
        return wb30Err('VALIDATION_ERROR', 'Path parameter :mid must be a valid identifier.');
      }

      const explicitTargetParam = readQueryParam(req.query, 'targetMessageId');
      if (explicitTargetParam !== undefined && explicitTargetParam !== mid) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Query parameter targetMessageId must match path parameter :mid.',
        );
      }

      const conversationId = readQueryParam(req.query, 'conversationId');
      const botId = readQueryParam(req.query, 'botId');
      if (!isValidWb30Identifier(conversationId) || !isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Query parameters conversationId and botId are required valid identifiers.',
        );
      }

      const spaceRes = parseSpaceFromQuery(req.query);
      if (!spaceRes.ok) return spaceRes;

      const revision = readQueryParam(req.query, 'revision');
      const sourceLinkKey = readQueryParam(req.query, 'sourceLinkKey');

      return service.getMessageEvidence(req.actor, {
        space: spaceRes.data,
        botId,
        conversationId,
        targetMessageId: mid,
        ...(revision !== undefined ? { revision } : {}),
        ...(sourceLinkKey !== undefined ? { sourceLinkKey } : {}),
      });
    },
  });

  // 3. GET /attachments/:id/selection
  router.register({
    slice: 'evidence',
    method: 'GET',
    pattern: `${WB30_ROUTE_PREFIX}/attachments/:id/selection`,
    requiresWriteAccess: false,
    summary: 'Read exact attachment slice bound to attachmentId + fileRevision + sheet + range',
    handler: async (req) => {
      const qGuard = assertSafeEvidenceInput(req.query, 'query');
      if (!qGuard.ok) return qGuard;

      const attachmentId = req.params.id;
      if (!isValidWb30Identifier(attachmentId)) {
        return wb30Err('VALIDATION_ERROR', 'Path parameter :id must be a valid identifier.');
      }

      const fileRevision = readQueryParam(req.query, 'fileRevision');
      const sheet = readQueryParam(req.query, 'sheet');
      if (!isValidWb30Identifier(fileRevision)) {
        return wb30Err('VALIDATION_ERROR', 'Query parameter fileRevision is required.');
      }
      if (!sheet || sheet.trim().length === 0) {
        return wb30Err('VALIDATION_ERROR', 'Query parameter sheet is required.');
      }

      const rangeRes = parseRangeFromQuery(req.query);
      if (!rangeRes.ok) return rangeRes;

      const hasSpaceFilter =
        Object.hasOwn(req.query, 'spaceKind') || Object.hasOwn(req.query, 'projectId');
      let spaceFilter: ReturnType<typeof parseSpaceFromQuery> | undefined;
      if (hasSpaceFilter) {
        spaceFilter = parseSpaceFromQuery(req.query);
        if (!spaceFilter.ok) return spaceFilter;
      }

      return service.getAttachmentSelection(req.actor, {
        attachmentId,
        fileRevision,
        sheet: sheet.trim(),
        range: rangeRes.data,
        ...(spaceFilter?.ok ? { space: spaceFilter.data } : {}),
      });
    },
  });

  // 4. POST /contexts
  router.register({
    slice: 'evidence',
    method: 'POST',
    pattern: `${WB30_ROUTE_PREFIX}/contexts`,
    requiresWriteAccess: true,
    summary: 'Persist next-turn context manifest and return contextRevision',
    handler: async (req) => service.stageContext(req.actor, req.body),
  });

  // 5. POST /bookmarks
  router.register({
    slice: 'evidence',
    method: 'POST',
    pattern: `${WB30_ROUTE_PREFIX}/bookmarks`,
    requiresWriteAccess: true,
    summary: 'Create strictly private personal message bookmark (F3)',
    handler: async (req) => service.createBookmark(req.actor, req.body),
  });

  // 6. GET /bookmarks
  router.register({
    slice: 'evidence',
    method: 'GET',
    pattern: `${WB30_ROUTE_PREFIX}/bookmarks`,
    requiresWriteAccess: false,
    summary: 'List actor-private personal bookmarks with live F3 validity checks',
    handler: async (req) => service.listBookmarks(req.actor),
  });

  // 7. GET /bookmarks/:id
  router.register({
    slice: 'evidence',
    method: 'GET',
    pattern: `${WB30_ROUTE_PREFIX}/bookmarks/:id`,
    requiresWriteAccess: false,
    summary: 'Read a single actor-private bookmark; returns 404/403 on stale or missing target (F3)',
    handler: async (req) => {
      const id = req.params.id;
      if (!isValidWb30Identifier(id)) {
        return wb30Err('VALIDATION_ERROR', 'Path parameter :id must be a valid identifier.');
      }
      return service.getBookmark(req.actor, id);
    },
  });

  // 8. POST /artifacts
  router.register({
    slice: 'evidence',
    method: 'POST',
    pattern: `${WB30_ROUTE_PREFIX}/artifacts`,
    requiresWriteAccess: true,
    summary: 'Promote verified selected excerpt into a project artifact with denied audit',
    handler: async (req) => service.createArtifact(req.actor, req.body),
  });

  // 9. GET /artifacts/:id
  router.register({
    slice: 'evidence',
    method: 'GET',
    pattern: `${WB30_ROUTE_PREFIX}/artifacts/:id`,
    requiresWriteAccess: false,
    summary: 'Read artifact version, source provenance, and visibility',
    handler: async (req) => {
      const qGuard = assertSafeEvidenceInput(req.query, 'query');
      if (!qGuard.ok) return qGuard;

      const artifactId = req.params.id;
      if (!isValidWb30Identifier(artifactId)) {
        return wb30Err('VALIDATION_ERROR', 'Path parameter :id must be a valid identifier.');
      }
      const revision = readQueryParam(req.query, 'revision');
      return service.getArtifact(req.actor, {
        artifactId,
        ...(revision !== undefined ? { revision } : {}),
      });
    },
  });

  // 10. GET /artifacts/:id/plan
  router.register({
    slice: 'evidence',
    method: 'GET',
    pattern: `${WB30_ROUTE_PREFIX}/artifacts/:id/plan`,
    requiresWriteAccess: false,
    summary: 'Read task decomposition plan bound to an artifact and explicit source message',
    handler: async (req) => {
      const qGuard = assertSafeEvidenceInput(req.query, 'query');
      if (!qGuard.ok) return qGuard;

      const artifactId = req.params.id;
      if (!isValidWb30Identifier(artifactId)) {
        return wb30Err('VALIDATION_ERROR', 'Path parameter :id must be a valid identifier.');
      }
      const revision = readQueryParam(req.query, 'revision');
      return service.getArtifactPlan(req.actor, {
        artifactId,
        ...(revision !== undefined ? { revision } : {}),
      });
    },
  });

  // 11. POST /plans/:id/tasks
  router.register({
    slice: 'evidence',
    method: 'POST',
    pattern: `${WB30_ROUTE_PREFIX}/plans/:id/tasks`,
    requiresWriteAccess: true,
    summary: 'Submit per-task idempotent batch creation; retries only failed rows without starting execution',
    handler: async (req) => {
      const planIdParam = req.params.id;
      if (!isValidWb30Identifier(planIdParam)) {
        return wb30Err('VALIDATION_ERROR', 'Path parameter :id must be a valid identifier.');
      }
      const bodyGuard = assertSafeEvidenceInput(req.body, 'body');
      if (!bodyGuard.ok) return bodyGuard;
      if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
        return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
      }
      const rawBody = req.body as Record<string, unknown>;
      if (Object.hasOwn(rawBody, 'planId') && rawBody.planId !== planIdParam) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Request body planId must strictly match path parameter :id.',
        );
      }
      const merged = Object.hasOwn(rawBody, 'planId')
        ? rawBody
        : { ...rawBody, planId: planIdParam };
      return service.createPlanTasks(req.actor, merged);
    },
  });

  // 12. GET /plans/:id
  router.register({
    slice: 'evidence',
    method: 'GET',
    pattern: `${WB30_ROUTE_PREFIX}/plans/:id`,
    requiresWriteAccess: false,
    summary: 'Read back created task work items, per-item attempts, and retained drafts',
    handler: async (req) => {
      const planId = req.params.id;
      if (!isValidWb30Identifier(planId)) {
        return wb30Err('VALIDATION_ERROR', 'Path parameter :id must be a valid identifier.');
      }
      return service.getPlan(req.actor, planId);
    },
  });
}
