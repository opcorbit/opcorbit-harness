/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Wave A2 (HOME) collision-safe WB30 route registration.
 * Zero mutations to `server.ts` or `ip01-preview.ts` — composes solely via `Wb30RouterRegistry`.
 */

import {
  assertNoForbiddenKeys,
  wb30Err,
  type Wb30RouterRegistry,
} from '../core/index.ts';
import {
  HOME_ROUTE_PATTERNS,
  HOME_SLICE_NAME,
  type HomeService,
} from './types.ts';
import {
  parseReconcileDecisionOperationInput,
  parseSetDecisionDeferralInput,
  parseSetTaskCompletionInput,
} from './validation.ts';

function parseSelectedOptionIdsQuery(raw: string | undefined): readonly string[] | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : null;
}

export function registerHomeRoutes(
  router: Wb30RouterRegistry,
  service: HomeService,
): void {
  router.register({
    slice: HOME_SLICE_NAME,
    method: 'GET',
    pattern: HOME_ROUTE_PATTERNS.getHome,
    requiresWriteAccess: false,
    summary:
      'Get real HOME projection (independent unread/pending/todayDue counts, real brief updatedAt, tasks & decisions)',
    handler: async (req) => {
      const queryGuard = assertNoForbiddenKeys(req.query, 'query');
      if (!queryGuard.ok) {
        return queryGuard;
      }
      const query: { day?: string; tz?: string } = {};
      if (Object.hasOwn(req.query, 'day') && req.query.day !== undefined) {
        query.day = req.query.day;
      }
      if (Object.hasOwn(req.query, 'tz') && req.query.tz !== undefined) {
        query.tz = req.query.tz;
      }
      return service.getHome(req.actor, query);
    },
  });

  router.register({
    slice: HOME_SLICE_NAME,
    method: 'POST',
    pattern: HOME_ROUTE_PATTERNS.setTaskCompletion,
    requiresWriteAccess: true,
    summary:
      'Toggle task completion with Wb30Cmd optimistic concurrency (undo advances revision on same taskId)',
    handler: async (req) => {
      const parsed = parseSetTaskCompletionInput(req.body, req.params.id);
      if (!parsed.ok) {
        return parsed;
      }
      return service.setTaskCompletion(req.actor, parsed.data);
    },
  });

  router.register({
    slice: HOME_SLICE_NAME,
    method: 'GET',
    pattern: HOME_ROUTE_PATTERNS.getDecisionSource,
    requiresWriteAccess: false,
    summary:
      'Get server-verified original source message bound to decisionVersion (never returns summary or isolated sessionId)',
    handler: async (req) => {
      const decisionId = req.params.id ?? '';
      return service.getDecisionSource(req.actor, decisionId);
    },
  });

  router.register({
    slice: HOME_SLICE_NAME,
    method: 'POST',
    pattern: HOME_ROUTE_PATTERNS.setDecisionDeferral,
    requiresWriteAccess: true,
    summary:
      'Persist personal-scoped decision deferral while preserving original server decision state',
    handler: async (req) => {
      const parsed = parseSetDecisionDeferralInput(req.body, req.params.id);
      if (!parsed.ok) {
        return parsed;
      }
      return service.setDecisionDeferral(req.actor, parsed.data);
    },
  });

  router.register({
    slice: HOME_SLICE_NAME,
    method: 'GET',
    pattern: HOME_ROUTE_PATTERNS.reconcileDecisionOperation,
    requiresWriteAccess: false,
    summary:
      'Reconcile decision submission operation terminal state via GET /operations/:id + original decision',
    handler: async (req) => {
      const queryGuard = assertNoForbiddenKeys(req.query, 'query');
      if (!queryGuard.ok) {
        return queryGuard;
      }
      const rawVersion = Object.hasOwn(req.query, 'expectedVersion')
        ? req.query.expectedVersion
        : undefined;
      if (rawVersion === undefined || !/^\d+$/.test(rawVersion)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'expectedVersion query parameter must be a positive integer.',
        );
      }
      const expectedDecisionVersion = Number(rawVersion);
      const selectedOptionIds = parseSelectedOptionIdsQuery(
        Object.hasOwn(req.query, 'selectedOptionIds')
          ? req.query.selectedOptionIds
          : undefined,
      );
      if (!selectedOptionIds) {
        return wb30Err(
          'VALIDATION_ERROR',
          'selectedOptionIds query parameter must be a non-empty comma-separated list.',
        );
      }

      const parsed = parseReconcileDecisionOperationInput({
        decisionId: req.params.id ?? '',
        operationId: req.params.operationId ?? '',
        expectedDecisionVersion,
        expectedSelectedOptionIds: selectedOptionIds,
      });
      if (!parsed.ok) {
        return parsed;
      }
      return service.reconcileDecisionOperation(req.actor, parsed.data);
    },
  });
}
