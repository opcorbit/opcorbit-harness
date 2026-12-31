/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B1 Route Registration on the frozen `Wb30RouterRegistry`.
 * Registers exclusively B1 Role endpoints without touching `server.ts`.
 */

import {
  WB30_ROUTE_PREFIX,
  assertNoForbiddenKeys,
  isValidWb30Identifier,
  parseSpace,
  wb30Err,
  type Wb30Result,
  type Wb30RouterRegistry,
  type Wb30Space,
} from '../core/index.ts';
import type { RoleService } from './service.ts';
import type { CreateBotTrialInput, PatchBotRoleInput } from './types.ts';

export const WB30_ROLE_ROUTES = Object.freeze({
  getRole: `${WB30_ROUTE_PREFIX}/bots/:id/role`,
  patchRole: `${WB30_ROUTE_PREFIX}/bots/:id/role`,
  createTrial: `${WB30_ROUTE_PREFIX}/bots/:id/trials`,
} as const);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseSpaceFromQuery(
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
 * Registers all Wave B-1 Role routes on `router`.
 */
export function registerRoleRoutes(
  router: Wb30RouterRegistry,
  service: RoleService,
): void {
  router.register({
    slice: 'role',
    method: 'GET',
    pattern: WB30_ROLE_ROUTES.getRole,
    requiresWriteAccess: false,
    summary: 'Read bot role partition (botRevision, name, description, instruction, roleLabel, trialAvailable, history)',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const spaceRes = parseSpaceFromQuery(req.query);
      if (!spaceRes.ok) return spaceRes;
      return service.getBotRole(req.actor, {
        botId,
        space: spaceRes.data,
      });
    },
  });

  router.register({
    slice: 'role',
    method: 'PATCH',
    pattern: WB30_ROLE_ROUTES.patchRole,
    requiresWriteAccess: true,
    summary: 'Conditionally update bot role partition with optimistic botRevision lock and revision history',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const guard = assertNoForbiddenKeys(req.body, 'body');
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
      return service.patchBotRole(
        req.actor,
        merged as unknown as PatchBotRoleInput,
      );
    },
  });

  router.register({
    slice: 'role',
    method: 'POST',
    pattern: WB30_ROLE_ROUTES.createTrial,
    requiresWriteAccess: true,
    summary: 'Execute profile-trial-only isolated role draft trial via OfflineExecutorPort without mutating formal history or botRevision',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const guard = assertNoForbiddenKeys(req.body, 'body');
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
      return service.createBotTrial(
        req.actor,
        merged as unknown as CreateBotTrialInput,
      );
    },
  });
}
