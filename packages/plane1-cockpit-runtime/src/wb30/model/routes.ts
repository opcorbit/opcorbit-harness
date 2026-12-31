/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B3 Model Route Registration on the frozen `Wb30RouterRegistry`.
 * Registers exclusively B3 Model & Usage routes without touching `server.ts`.
 */

import {
  WB30_ROUTE_PREFIX,
  wb30Err,
  type PatchBotModelCmd,
} from '../core/contracts.ts';
import type { Wb30RouterRegistry } from '../core/ports.ts';
import { assertNoForbiddenKeys, isValidWb30Identifier } from '../core/schema.ts';
import type { ModelService } from './service.ts';
import { isPlainRecord, parseSpaceFromQuery } from './validation.ts';

export const WB30_MODEL_ROUTES = Object.freeze({
  getBotModel: `${WB30_ROUTE_PREFIX}/bots/:id/model`,
  patchBotModel: `${WB30_ROUTE_PREFIX}/bots/:id/model`,
  getBotUsage: `${WB30_ROUTE_PREFIX}/bots/:id/usage`,
} as const);

/**
 * Registers all Wave B-3 Model & Usage Ledger routes on `router`.
 */
export function registerModelRoutes(
  router: Wb30RouterRegistry,
  service: ModelService,
): void {
  router.register({
    slice: 'model',
    method: 'GET',
    pattern: WB30_MODEL_ROUTES.getBotModel,
    requiresWriteAccess: false,
    summary: 'Read partitioned bot model configuration and authoritative connectionStatus',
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
      return service.getBotModel(req.actor, {
        botId,
        space: spaceRes.data,
      });
    },
  });

  router.register({
    slice: 'model',
    method: 'PATCH',
    pattern: WB30_MODEL_ROUTES.patchBotModel,
    requiresWriteAccess: true,
    summary:
      'Conditionally update bot modelRevision for future runs; blocks offline/unavailable connections with zero silent fallback',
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
        return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
      }
      if (Object.hasOwn(req.body, 'botId') && req.body.botId !== botId) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Body botId must match route parameter :id.',
        );
      }
      const merged: Record<string, unknown> = { ...req.body, botId };
      return service.patchBotModel(
        req.actor,
        merged as unknown as PatchBotModelCmd,
      );
    },
  });

  router.register({
    slice: 'model',
    method: 'GET',
    pattern: WB30_MODEL_ROUTES.getBotUsage,
    requiresWriteAccess: false,
    summary:
      'Read unique-requestId usage ledger by currency with unknownCostRequestIds and zero side effects',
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

      const from = Object.hasOwn(req.query, 'from') ? req.query.from : undefined;
      const to = Object.hasOwn(req.query, 'to') ? req.query.to : undefined;
      if (typeof from !== 'string' || typeof to !== 'string') {
        return wb30Err(
          'VALIDATION_ERROR',
          'Query parameters "from" and "to" are required.',
        );
      }

      return service.getBotUsage(req.actor, {
        botId,
        from,
        to,
        space: spaceRes.data,
      });
    },
  });
}
