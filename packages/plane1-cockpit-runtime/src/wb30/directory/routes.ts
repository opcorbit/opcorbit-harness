/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A4 Route Registration on the frozen `Wb30RouterRegistry`.
 * Registers exclusively A4 Directory endpoints without touching `server.ts`.
 */

import {
  WB30_ROUTE_PREFIX,
  wb30Err,
  type CopyBotCmd,
  type CreateBotCmd,
  type CreateBotPreviewCmd,
  type PauseBotCmd,
  type ResumeBotCmd,
  type Wb30Result,
  type Wb30Space,
} from '../core/contracts.ts';
import type { Wb30RouterRegistry } from '../core/ports.ts';
import {
  assertNoForbiddenKeys,
  isValidWb30Identifier,
  parseSpace,
} from '../core/schema.ts';
import type { DirectoryService } from './service.ts';

export const WB30_DIRECTORY_ROUTES = Object.freeze({
  listBots: `${WB30_ROUTE_PREFIX}/bots`,
  listTemplates: `${WB30_ROUTE_PREFIX}/bot-templates`,
  getOverview: `${WB30_ROUTE_PREFIX}/bots/:id/overview`,
  createPreview: `${WB30_ROUTE_PREFIX}/bot-previews`,
  createBot: `${WB30_ROUTE_PREFIX}/bots`,
  pauseBot: `${WB30_ROUTE_PREFIX}/bots/:id/pause`,
  resumeBot: `${WB30_ROUTE_PREFIX}/bots/:id/resume`,
  copyBot: `${WB30_ROUTE_PREFIX}/bots/:id/copy`,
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
  required: boolean,
): Wb30Result<Wb30Space | null> {
  const spaceKind = Object.hasOwn(query, 'space') ? query.space : undefined;
  const projectId = Object.hasOwn(query, 'projectId') ? query.projectId : undefined;

  if (spaceKind === undefined) {
    if (projectId !== undefined) {
      return wb30Err(
        'VALIDATION_ERROR',
        'projectId cannot be specified without space="project".',
      );
    }
    if (required) {
      return wb30Err(
        'VALIDATION_ERROR',
        'Query parameter "space" ("personal" or "project") is required.',
      );
    }
    return { ok: true, httpStatus: 200, data: null };
  }

  if (spaceKind === 'personal') {
    if (projectId !== undefined && projectId !== '') {
      return wb30Err(
        'VALIDATION_ERROR',
        'space="personal" must not specify projectId.',
      );
    }
    if (projectId === '') {
      return wb30Err(
        'VALIDATION_ERROR',
        'space="personal" must not include an empty projectId.',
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
 * Registers all Wave A-4 Directory routes on `router`.
 */
export function registerDirectoryRoutes(
  router: Wb30RouterRegistry,
  service: DirectoryService,
): void {
  router.register({
    slice: 'directory',
    method: 'GET',
    pattern: WB30_DIRECTORY_ROUTES.listBots,
    requiresWriteAccess: false,
    summary: 'List authorized bots in personal or project space with F4 state separation',
    handler: async (req) => {
      const spaceRes = parseSpaceFromQuery(req.query, true);
      if (!spaceRes.ok) return spaceRes;
      if (spaceRes.data === null) {
        return wb30Err('VALIDATION_ERROR', 'Query parameter "space" is required.');
      }
      const searchQuery = Object.hasOwn(req.query, 'query')
        ? req.query.query
        : undefined;
      return service.listBots(req.actor, {
        space: spaceRes.data,
        ...(searchQuery !== undefined ? { query: searchQuery } : {}),
      });
    },
  });

  router.register({
    slice: 'directory',
    method: 'GET',
    pattern: WB30_DIRECTORY_ROUTES.listTemplates,
    requiresWriteAccess: false,
    summary: 'List available bot templates without side effects',
    handler: async (req) => {
      const searchQuery = Object.hasOwn(req.query, 'query')
        ? req.query.query
        : undefined;
      return service.listTemplates(
        req.actor,
        searchQuery !== undefined ? { query: searchQuery } : undefined,
      );
    },
  });

  router.register({
    slice: 'directory',
    method: 'GET',
    pattern: WB30_DIRECTORY_ROUTES.getOverview,
    requiresWriteAccess: false,
    summary: 'Read bot overview with conversations and work strictly partitioned by Space',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err('VALIDATION_ERROR', 'Route param :id must be a valid botId.');
      }
      const spaceRes = parseSpaceFromQuery(req.query, false);
      if (!spaceRes.ok) return spaceRes;
      return service.getBotOverview(req.actor, {
        botId,
        space: spaceRes.data,
      });
    },
  });

  router.register({
    slice: 'directory',
    method: 'POST',
    pattern: WB30_DIRECTORY_ROUTES.createPreview,
    requiresWriteAccess: true,
    summary: 'Create bot preview (description | template | blank) without persisting a bot',
    handler: async (req) => {
      const guard = assertNoForbiddenKeys(req.body, 'body');
      if (!guard.ok) return guard;
      return service.createBotPreview(req.actor, req.body as CreateBotPreviewCmd);
    },
  });

  router.register({
    slice: 'directory',
    method: 'POST',
    pattern: WB30_DIRECTORY_ROUTES.createBot,
    requiresWriteAccess: true,
    summary: 'Persist a new draft bot from preview/template/blank with authoritative readback',
    handler: async (req) => {
      const guard = assertNoForbiddenKeys(req.body, 'body');
      if (!guard.ok) return guard;
      return service.createBot(req.actor, req.body as CreateBotCmd);
    },
  });

  router.register({
    slice: 'directory',
    method: 'POST',
    pattern: WB30_DIRECTORY_ROUTES.pauseBot,
    requiresWriteAccess: true,
    summary: 'Pause active bot, revoke delegations, and block new runs across all entry points',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err('VALIDATION_ERROR', 'Route param :id must be a valid botId.');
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
      return service.pauseBot(req.actor, merged as unknown as PauseBotCmd);
    },
  });

  router.register({
    slice: 'directory',
    method: 'POST',
    pattern: WB30_DIRECTORY_ROUTES.resumeBot,
    requiresWriteAccess: true,
    summary: 'Resume paused bot with explicit authorization confirmation and re-verification',
    handler: async (req) => {
      const botId = req.params.id;
      if (!isValidWb30Identifier(botId)) {
        return wb30Err('VALIDATION_ERROR', 'Route param :id must be a valid botId.');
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
      return service.resumeBot(req.actor, merged as unknown as ResumeBotCmd);
    },
  });

  router.register({
    slice: 'directory',
    method: 'POST',
    pattern: WB30_DIRECTORY_ROUTES.copyBot,
    requiresWriteAccess: true,
    summary: 'Copy bot structure only into an independent draft bot (0 credentials/delegations/history/grants)',
    handler: async (req) => {
      const sourceBotId = req.params.id;
      if (!isValidWb30Identifier(sourceBotId)) {
        return wb30Err('VALIDATION_ERROR', 'Route param :id must be a valid botId.');
      }
      const guard = assertNoForbiddenKeys(req.body, 'body');
      if (!guard.ok) return guard;
      if (!isPlainRecord(req.body)) {
        return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
      }
      if (
        Object.hasOwn(req.body, 'sourceBotId') &&
        req.body.sourceBotId !== sourceBotId
      ) {
        return wb30Err(
          'VALIDATION_ERROR',
          'Body sourceBotId must match route parameter :id.',
        );
      }
      const merged: Record<string, unknown> = { ...req.body, sourceBotId };
      return service.copyBot(req.actor, merged as unknown as CopyBotCmd);
    },
  });
}
