/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B4 Route Registration on the frozen `Wb30RouterRegistry`.
 * Registers exclusively B4 Knowledge endpoints without touching `server.ts`.
 */

import {
  WB30_ROUTE_PREFIX,
  wb30Err,
  type ConfirmBotPreferenceCmd,
  type CreateBotPreferenceCmd,
  type PatchBotKnowledgeCmd,
  type RevokeBotPreferenceCmd,
  type Wb30Result,
  type Wb30Space,
} from '../core/contracts.ts';
import type { Wb30RouterRegistry } from '../core/ports.ts';
import {
  isValidWb30Identifier,
  parseSpace,
} from '../core/schema.ts';
import type { KnowledgeService } from './service.ts';
import { assertSafeKnowledgeInput } from './store.ts';

export const WB30_KNOWLEDGE_ROUTES = Object.freeze({
  getKnowledge: `${WB30_ROUTE_PREFIX}/bots/:id/knowledge`,
  getKnowledgeAudit: `${WB30_ROUTE_PREFIX}/bots/:id/knowledge/audit`,
  patchKnowledge: `${WB30_ROUTE_PREFIX}/bots/:id/knowledge`,
  createPreference: `${WB30_ROUTE_PREFIX}/bots/:id/preferences`,
  confirmPreference: `${WB30_ROUTE_PREFIX}/bots/:id/preferences/:pid/confirm`,
  revokePreference: `${WB30_ROUTE_PREFIX}/bots/:id/preferences/:pid/revoke`,
} as const);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseOptionalSpaceFromQuery(
  query: Readonly<Record<string, string>>,
): Wb30Result<Wb30Space | null> {
  const spaceKind = Object.hasOwn(query, 'space') ? query.space : undefined;
  const projectId = Object.hasOwn(query, 'projectId')
    ? query.projectId
    : undefined;

  if (spaceKind === undefined) {
    if (projectId !== undefined) {
      return wb30Err(
        'VALIDATION_ERROR',
        'projectId cannot be specified without space="project".',
      );
    }
    return { ok: true, httpStatus: 200, data: null };
  }

  if (spaceKind === 'personal') {
    if (projectId !== undefined) {
      return wb30Err(
        'VALIDATION_ERROR',
        'space="personal" must not specify projectId.',
      );
    }
    return parseSpace({ kind: 'personal' });
  }

  if (spaceKind === 'project') {
    return parseSpace({ kind: 'project', projectId });
  }

  return wb30Err(
    'VALIDATION_ERROR',
    'Query parameter "space" must be either "personal" or "project".',
  );
}

/**
 * Registers all Wave B-4 Knowledge routes on `router`.
 */
export function registerKnowledgeRoutes(
  router: Wb30RouterRegistry,
  service: KnowledgeService,
): void {
  router.register({
    slice: 'knowledge',
    method: 'GET',
    pattern: WB30_KNOWLEDGE_ROUTES.getKnowledge,
    requiresWriteAccess: false,
    summary:
      'Read bot knowledge links (live ACL-filtered) and preferences with effectivePreferenceIds',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const spaceRes = parseOptionalSpaceFromQuery(req.query);
      if (!spaceRes.ok) return spaceRes;
      return service.getBotKnowledge(req.actor, {
        botId,
        space: spaceRes.data,
      });
    },
  });

  router.register({
    slice: 'knowledge',
    method: 'GET',
    pattern: WB30_KNOWLEDGE_ROUTES.getKnowledgeAudit,
    requiresWriteAccess: false,
    summary:
      'Read immutable preference provenance audit trail preserving sourceRef and sourceVersion',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const spaceRes = parseOptionalSpaceFromQuery(req.query);
      if (!spaceRes.ok) return spaceRes;
      const preferenceId = Object.hasOwn(req.query, 'preferenceId')
        ? req.query.preferenceId
        : undefined;
      if (preferenceId !== undefined && !isValidWb30Identifier(preferenceId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Query parameter "preferenceId" must be a valid identifier.',
        );
      }
      return service.listPreferenceAudit(req.actor, {
        botId,
        space: spaceRes.data,
        ...(preferenceId !== undefined ? { preferenceId } : {}),
      });
    },
  });

  router.register({
    slice: 'knowledge',
    method: 'PATCH',
    pattern: WB30_KNOWLEDGE_ROUTES.patchKnowledge,
    requiresWriteAccess: true,
    summary:
      'Update bot library links with optimistic knowledgeRevision lock and live library ACL verification',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const guard = assertSafeKnowledgeInput(req.body, 'body');
      if (!guard.ok) return guard;
      if (!isPlainRecord(req.body)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Request body must be a plain object.',
        );
      }
      if (Object.hasOwn(req.body, 'botId') && req.body.botId !== botId) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Body botId must match route parameter :id.',
        );
      }
      const merged: Record<string, unknown> = { ...req.body, botId };
      return service.patchBotKnowledge(
        req.actor,
        merged as unknown as PatchBotKnowledgeCmd,
      );
    },
  });

  router.register({
    slice: 'knowledge',
    method: 'POST',
    pattern: WB30_KNOWLEDGE_ROUTES.createPreference,
    requiresWriteAccess: true,
    summary:
      'Create pending preference candidate from verified readable source (never auto-effective)',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const guard = assertSafeKnowledgeInput(req.body, 'body');
      if (!guard.ok) return guard;
      if (!isPlainRecord(req.body)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Request body must be a plain object.',
        );
      }
      if (Object.hasOwn(req.body, 'botId') && req.body.botId !== botId) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Body botId must match route parameter :id.',
        );
      }
      const merged: Record<string, unknown> = { ...req.body, botId };
      return service.createPreference(
        req.actor,
        merged as unknown as CreateBotPreferenceCmd,
      );
    },
  });

  router.register({
    slice: 'knowledge',
    method: 'POST',
    pattern: WB30_KNOWLEDGE_ROUTES.confirmPreference,
    requiresWriteAccess: true,
    summary:
      'Explicitly confirm preference candidate within exact (botId, scope) boundary',
    handler: async (req) => {
      const botId = req.params.id;
      const preferenceId = req.params.pid;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      if (!isValidWb30Identifier(preferenceId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :pid must be a valid preferenceId.',
        );
      }
      const guard = assertSafeKnowledgeInput(req.body, 'body');
      if (!guard.ok) return guard;
      if (!isPlainRecord(req.body)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Request body must be a plain object.',
        );
      }
      if (Object.hasOwn(req.body, 'botId') && req.body.botId !== botId) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Body botId must match route parameter :id.',
        );
      }
      if (
        Object.hasOwn(req.body, 'preferenceId') &&
        req.body.preferenceId !== preferenceId
      ) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Body preferenceId must match route parameter :pid.',
        );
      }
      const merged: Record<string, unknown> = {
        ...req.body,
        botId,
        preferenceId,
      };
      return service.confirmPreference(
        req.actor,
        merged as unknown as ConfirmBotPreferenceCmd,
      );
    },
  });

  router.register({
    slice: 'knowledge',
    method: 'POST',
    pattern: WB30_KNOWLEDGE_ROUTES.revokePreference,
    requiresWriteAccess: true,
    summary:
      'Revoke preference immediately, invalidate retrieval caches, and preserve sourceRef/sourceVersion audit',
    handler: async (req) => {
      const botId = req.params.id;
      const preferenceId = req.params.pid;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      if (!isValidWb30Identifier(preferenceId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :pid must be a valid preferenceId.',
        );
      }
      const guard = assertSafeKnowledgeInput(req.body, 'body');
      if (!guard.ok) return guard;
      if (!isPlainRecord(req.body)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Request body must be a plain object.',
        );
      }
      if (Object.hasOwn(req.body, 'botId') && req.body.botId !== botId) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Body botId must match route parameter :id.',
        );
      }
      if (
        Object.hasOwn(req.body, 'preferenceId') &&
        req.body.preferenceId !== preferenceId
      ) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Body preferenceId must match route parameter :pid.',
        );
      }
      const merged: Record<string, unknown> = {
        ...req.body,
        botId,
        preferenceId,
        ...(Object.hasOwn(req.body, 'scope')
          ? {}
          : { scope: req.body.space }),
      };
      return service.revokePreference(
        req.actor,
        merged as unknown as RevokeBotPreferenceCmd,
      );
    },
  });
}
