/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Wave A1 (THREAD) Route Registration for `Wb30RouterRegistry`.
 * Registers all six THREAD endpoints under `/api/plane1/ip01/wb30/**`
 * without mutating `server.ts` or `ip01-preview.ts`.
 */

import {
  WB30_ROUTE_PREFIX,
  wb30Err,
  type Wb30RouterRegistry,
} from '../core/index.ts';
import type { Wb30ThreadService } from './service.ts';

export const WB30_THREAD_ROUTES = Object.freeze({
  createConversation: `${WB30_ROUTE_PREFIX}/conversations`,
  createTurn: `${WB30_ROUTE_PREFIX}/conversations/:cid/turns`,
  getConversation: `${WB30_ROUTE_PREFIX}/conversations/:cid`,
  createBranch: `${WB30_ROUTE_PREFIX}/conversations/:cid/branches`,
  getRun: `${WB30_ROUTE_PREFIX}/runs/:runId`,
  stopRun: `${WB30_ROUTE_PREFIX}/runs/:runId/stop`,
} as const);

export function registerThreadRoutes(
  router: Wb30RouterRegistry,
  service: Wb30ThreadService,
): void {
  router.register({
    slice: 'thread',
    method: 'POST',
    pattern: WB30_THREAD_ROUTES.createConversation,
    requiresWriteAccess: true,
    summary: 'Create isolated new conversation B != A with first user message and async run',
    handler: async (req) => service.createConversation(req.actor, req.body),
  });

  router.register({
    slice: 'thread',
    method: 'POST',
    pattern: WB30_THREAD_ROUTES.createTurn,
    requiresWriteAccess: true,
    summary: 'Append an idempotent turn to an explicit conversation with optimistic revision check',
    handler: async (req) => {
      const cid = req.params.cid;
      if (!cid) {
        return wb30Err('VALIDATION_ERROR', 'Missing required route parameter :cid.');
      }
      return service.createTurn(req.actor, req.body, cid);
    },
  });

  router.register({
    slice: 'thread',
    method: 'GET',
    pattern: WB30_THREAD_ROUTES.getConversation,
    requiresWriteAccess: false,
    summary: 'Read conversation scope, revision, messages, sourceLinks, branches, and artifactRefs',
    handler: async (req) => {
      const cid = req.params.cid;
      if (!cid) {
        return wb30Err('VALIDATION_ERROR', 'Missing required route parameter :cid.');
      }
      return service.getConversation(req.actor, cid, {
        ...(req.query.spaceKind !== undefined ? { spaceKind: req.query.spaceKind } : {}),
        ...(req.query.projectId !== undefined ? { projectId: req.query.projectId } : {}),
        ...(req.query.botId !== undefined ? { botId: req.query.botId } : {}),
      });
    },
  });

  router.register({
    slice: 'thread',
    method: 'POST',
    pattern: WB30_THREAD_ROUTES.createBranch,
    requiresWriteAccess: true,
    summary: 'Create an independent branch from authorized Ref, sourceVersion, and explicit selection',
    handler: async (req) => {
      const cid = req.params.cid;
      if (!cid) {
        return wb30Err('VALIDATION_ERROR', 'Missing required route parameter :cid.');
      }
      return service.createBranch(req.actor, req.body, cid);
    },
  });

  router.register({
    slice: 'thread',
    method: 'GET',
    pattern: WB30_THREAD_ROUTES.getRun,
    requiresWriteAccess: false,
    summary: 'Read observable async run state, steps, stopReceiptId, and per-requestId usage',
    handler: async (req) => {
      const runId = req.params.runId;
      if (!runId) {
        return wb30Err('VALIDATION_ERROR', 'Missing required route parameter :runId.');
      }
      return service.getRun(req.actor, runId);
    },
  });

  router.register({
    slice: 'thread',
    method: 'POST',
    pattern: WB30_THREAD_ROUTES.stopRun,
    requiresWriteAccess: true,
    summary: 'Submit stop intent for an observable async run and return stopping/terminal receipt',
    handler: async (req) => {
      const runId = req.params.runId;
      if (!runId) {
        return wb30Err('VALIDATION_ERROR', 'Missing required route parameter :runId.');
      }
      return service.stopRun(req.actor, req.body, runId);
    },
  });
}
