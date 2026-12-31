/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B2 Route Registration on the frozen `Wb30RouterRegistry`.
 * Registers exclusively B2 Access & Audit endpoints without touching `server.ts`.
 */

import { WB30_ROUTE_PREFIX, wb30Err } from '../core/contracts.ts';
import type { Wb30RouterRegistry } from '../core/ports.ts';
import { isValidWb30Identifier } from '../core/schema.ts';
import type { AccessService } from './service.ts';
import {
  assertAccessPayloadSafe,
  parseAccessSpaceFromQuery,
} from './validation.ts';

export const WB30_ACCESS_ROUTES = Object.freeze({
  getBotAccess: `${WB30_ROUTE_PREFIX}/bots/:id/access`,
  patchBotAccess: `${WB30_ROUTE_PREFIX}/bots/:id/access`,
  getBotAccessAudit: `${WB30_ROUTE_PREFIX}/bots/:id/access/audit`,
} as const);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Registers all Wave B-2 ACCESS routes on `router`.
 */
export function registerAccessRoutes(
  router: Wb30RouterRegistry,
  service: AccessService,
): void {
  router.register({
    slice: 'access',
    method: 'GET',
    pattern: WB30_ACCESS_ROUTES.getBotAccess,
    requiresWriteAccess: false,
    summary:
      'Read bot tri-state tool permissions, skill switches, authorized locations, and effectiveGrantIds',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const spaceRes = parseAccessSpaceFromQuery(req.query);
      if (!spaceRes.ok) return spaceRes;
      return service.getBotAccess(req.actor, {
        botId,
        space: spaceRes.data,
      });
    },
  });

  router.register({
    slice: 'access',
    method: 'PATCH',
    pattern: WB30_ACCESS_ROUTES.patchBotAccess,
    requiresWriteAccess: true,
    summary:
      'Conditionally update bot tri-state permissions, skill switches, and authorized locations with immutable audit',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const guard = assertAccessPayloadSafe(req.body, 'body');
      if (!guard.ok) return guard;
      if (!isPlainRecord(req.body)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Request body must be a plain object.',
        );
      }
      return service.patchBotAccess(req.actor, req.body, botId);
    },
  });

  router.register({
    slice: 'access',
    method: 'GET',
    pattern: WB30_ACCESS_ROUTES.getBotAccessAudit,
    requiresWriteAccess: false,
    summary:
      'Read immutable permission mutation and access-denial audit entries for a bot',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Route param :id must be a valid botId.',
        );
      }
      const spaceRes = parseAccessSpaceFromQuery(req.query);
      if (!spaceRes.ok) return spaceRes;
      return service.getBotAccessAudit(req.actor, {
        botId,
        space: spaceRes.data,
      });
    },
  });
}
