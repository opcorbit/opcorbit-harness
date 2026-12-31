/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Wave A2 (HOME) Service Implementation:
 * - GET /home?day=YYYY-MM-DD&tz=Asia%2FShanghai (independent counts, real brief updatedAt, fail-closed)
 * - POST /tasks/:id/completion (idempotent OCC, undo advances revision on same taskId)
 * - GET /decisions/:id/source (server-verified Wb30Ref bound to decisionVersion; closes F2)
 * - POST /decisions/:id/deferral (personal-scoped projection preserving original server decision state)
 * - Decision operation terminal reconciliation (GET /operations/:id + original decision; bare 409/unknown stays locked)
 */

import {
  executeIdempotentCommand,
  isValidWb30Identifier,
  lookupOperation,
  parseRef,
  sha256Hex,
  wb30Err,
  wb30Ok,
  type DecisionReconcileResult,
  type GetDecisionSourceResult,
  type GetHomeQuery,
  type GetHomeResult,
  type SetDecisionDeferralCmd,
  type SetDecisionDeferralResult,
  type SetTaskCompletionCmd,
  type SetTaskCompletionResult,
  type Wb30ActorContext,
  type Wb30ErrorCode,
  type Wb30HomeBrief,
  type Wb30HomeDecisionItem,
  type Wb30HomeDecisionState,
  type Wb30HomeTaskItem,
  type Wb30Receipt,
  type Wb30Ref,
  type Wb30Result,
  type Wb30Space,
} from '../core/index.ts';
import type {
  HomeService,
  HomeServicePorts,
  ReconcileDecisionOperationInput,
  RecordDecisionSubmissionCmd,
  RecordDecisionSubmissionResult,
  StoredDecisionRecord,
} from './types.ts';
import {
  parseHomeQuery,
  parseReconcileDecisionOperationInput,
  parseRecordDecisionSubmissionInput,
  parseSetDecisionDeferralInput,
  parseSetTaskCompletionInput,
} from './validation.ts';

function spacesEqual(a: Wb30Space, b: Wb30Space): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === 'project' && b.kind === 'project') {
    return a.projectId === b.projectId;
  }
  return true;
}

function refsEqual(a: Wb30Ref, b: Wb30Ref): boolean {
  return (
    spacesEqual(a.space, b.space) &&
    a.botId === b.botId &&
    a.conversationId === b.conversationId &&
    a.messageId === b.messageId &&
    a.revision === b.revision
  );
}

function normalizeOptionSet(ids: readonly string[]): string {
  return [...new Set(ids)].sort().join('\u0000');
}

function isNonTerminalUnverifiedErrorCode(code: Wb30ErrorCode): boolean {
  return (
    code === 'DECISION_RECEIPT_UNVERIFIED' || code === 'OPERATION_PENDING'
  );
}

async function checkVisibility(
  ports: HomeServicePorts,
  actor: Wb30ActorContext,
  space: Wb30Space,
  ownerActorId: string,
): Promise<Wb30Result<boolean>> {
  if (space.kind === 'personal') {
    if (ownerActorId !== actor.actorId) {
      return wb30Ok(false);
    }
    const auth = await ports.authorize(actor, space);
    if (!auth.ok) {
      if (
        auth.error.code === 'ACTOR_REVOKED' ||
        auth.error.code === 'UNAUTHENTICATED'
      ) {
        return auth;
      }
      return wb30Ok(false);
    }
    return wb30Ok(true);
  }

  const auth = await ports.authorize(actor, space);
  if (!auth.ok) {
    if (
      auth.error.code === 'ACTOR_REVOKED' ||
      auth.error.code === 'UNAUTHENTICATED'
    ) {
      return auth;
    }
    return wb30Ok(false);
  }
  return wb30Ok(true);
}

async function verifyDecisionOriginalSource(
  ports: HomeServicePorts,
  actor: Wb30ActorContext,
  decision: StoredDecisionRecord,
): Promise<Wb30Result<GetDecisionSourceResult>> {
  const candidate = await ports.store.getDecisionSource(
    actor.tenantId,
    decision.decisionId,
    decision.decisionVersion,
  );

  if (!candidate) {
    return wb30Ok(
      Object.freeze({
        status: 'unavailable',
        decisionId: decision.decisionId,
        reason: 'verified_original_source_missing_for_version',
      }),
    );
  }

  // Strictly forbid summaries or isolated sessionIds from masquerading as original requests (closes F2).
  if (
    candidate.verified !== true ||
    !candidate.verifiedAt ||
    candidate.isSummaryFallback === true ||
    candidate.originalSource === null ||
    candidate.decisionVersion !== decision.decisionVersion
  ) {
    return wb30Ok(
      Object.freeze({
        status: 'unavailable',
        decisionId: decision.decisionId,
        reason:
          candidate.verificationReason ??
          (candidate.isSummaryFallback
            ? 'summary_cannot_masquerade_as_original_request'
            : candidate.isolatedSessionIdOnly
              ? 'isolated_session_id_is_not_verified_source'
              : 'original_source_not_server_verified'),
      }),
    );
  }

  const parsedRef = parseRef(candidate.originalSource);
  if (!parsedRef.ok) {
    return wb30Ok(
      Object.freeze({
        status: 'unavailable',
        decisionId: decision.decisionId,
        reason: 'original_source_ref_incomplete',
      }),
    );
  }
  const verifiedRef = parsedRef.data;

  // Source space MUST also be authorized for this actor (prevent cross-project source exfiltration).
  const sourceSpaceAuth = await ports.authorize(actor, verifiedRef.space);
  if (!sourceSpaceAuth.ok) {
    if (
      sourceSpaceAuth.error.code === 'ACTOR_REVOKED' ||
      sourceSpaceAuth.error.code === 'UNAUTHENTICATED'
    ) {
      return sourceSpaceAuth;
    }
    return wb30Ok(
      Object.freeze({
        status: 'unavailable',
        decisionId: decision.decisionId,
        reason: 'original_source_space_unauthorized',
      }),
    );
  }

  // If A1 ThreadReadPort is wired, re-read the exact message by explicit Wb30Ref (never fallback to latest).
  if (ports.threadReadPort) {
    const liveMsgRes = await ports.threadReadPort.getMessageByRef(
      actor,
      verifiedRef,
    );
    if (!liveMsgRes.ok) {
      if (
        liveMsgRes.error.code === 'ACTOR_REVOKED' ||
        liveMsgRes.error.code === 'UNAUTHENTICATED'
      ) {
        return liveMsgRes;
      }
      return wb30Ok(
        Object.freeze({
          status: 'unavailable',
          decisionId: decision.decisionId,
          reason:
            liveMsgRes.error.code === 'FORBIDDEN'
              ? 'original_source_access_denied'
              : 'original_source_message_not_found',
        }),
      );
    }

    const liveMsg = liveMsgRes.data;
    if (
      !refsEqual(liveMsg.ref, verifiedRef) ||
      liveMsg.text.trim().length === 0 ||
      liveMsg.authorId.trim().length === 0
    ) {
      return wb30Ok(
        Object.freeze({
          status: 'unavailable',
          decisionId: decision.decisionId,
          reason: 'original_source_message_ref_mismatch',
        }),
      );
    }

    return wb30Ok(
      Object.freeze({
        status: 'verified',
        decisionId: decision.decisionId,
        decisionVersion: decision.decisionVersion,
        originalSource: liveMsg.ref,
        authorId: liveMsg.authorId,
        createdAt: liveMsg.createdAt,
        text: liveMsg.text,
      }),
    );
  }

  if (
    candidate.authorId.trim().length === 0 ||
    candidate.text.trim().length === 0 ||
    Number.isNaN(Date.parse(candidate.createdAt))
  ) {
    return wb30Ok(
      Object.freeze({
        status: 'unavailable',
        decisionId: decision.decisionId,
        reason: 'original_source_metadata_incomplete',
      }),
    );
  }

  return wb30Ok(
    Object.freeze({
      status: 'verified',
      decisionId: decision.decisionId,
      decisionVersion: decision.decisionVersion,
      originalSource: verifiedRef,
      authorId: candidate.authorId,
      createdAt: candidate.createdAt,
      text: candidate.text,
    }),
  );
}

export function createHomeService(ports: HomeServicePorts): HomeService {
  return {
    async getHome(
      actor: Wb30ActorContext,
      query?: Partial<GetHomeQuery>,
    ): Promise<Wb30Result<GetHomeResult>> {
      // Strictly verify base actor identity & revocation first (zero side effects).
      const baseAuth = await ports.authorize(actor, null);
      if (!baseAuth.ok) {
        return baseAuth;
      }

      const parsedQuery = parseHomeQuery(query, (tz) =>
        ports.clock.todayDateString(tz),
      );
      if (!parsedQuery.ok) {
        return parsedQuery;
      }
      const { day, tz } = parsedQuery.data;

      // Read authoritative projections without swallowing failures (NEVER fabricate 0 on failure).
      const [rawBriefs, rawTasks, rawDecisions, rawDeferrals, rawUnreadUpdates] =
        await Promise.all([
          ports.store.getBriefForDay(actor.tenantId, day, tz),
          ports.store.listTasksByTenant(actor.tenantId),
          ports.store.listDecisionsByTenant(actor.tenantId),
          ports.store.listDeferralsForActor(actor.tenantId, actor.actorId),
          ports.store.listUnreadUpdatesByTenant(actor.tenantId),
        ]);

      // Resolve brief with real authoritative updatedAt.
      const visibleBriefs = [];
      for (const brief of rawBriefs) {
        const vis = await checkVisibility(
          ports,
          actor,
          brief.space,
          brief.ownerActorId,
        );
        if (!vis.ok) {
          return vis;
        }
        if (vis.data) {
          visibleBriefs.push(brief);
        }
      }
      visibleBriefs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const latestBrief = visibleBriefs[0];
      const brief: Wb30HomeBrief | null = latestBrief
        ? Object.freeze({
            reportId: latestBrief.reportId,
            revision: latestBrief.revision,
            updatedAt: latestBrief.updatedAt,
            authorId: latestBrief.authorId,
            ...(latestBrief.title !== undefined
              ? { title: latestBrief.title }
              : {}),
          })
        : null;

      // Resolve visible tasks & independent todayDue count.
      const visibleTasks: Wb30HomeTaskItem[] = [];
      for (const task of rawTasks) {
        const vis = await checkVisibility(
          ports,
          actor,
          task.space,
          task.ownerActorId,
        );
        if (!vis.ok) {
          return vis;
        }
        if (!vis.data) {
          continue;
        }
        visibleTasks.push(
          Object.freeze({
            taskId: task.taskId,
            revision: task.revision,
            space: task.space,
            title: task.title,
            dueDay: task.dueDay,
            ...(task.dueTime !== undefined ? { dueTime: task.dueTime } : {}),
            done: task.done,
            ...(task.sourceRef !== undefined
              ? { sourceRef: task.sourceRef }
              : {}),
            updatedAt: task.updatedAt,
          }),
        );
      }
      visibleTasks.sort((a, b) => {
        const dayCmp = (a.dueDay ?? '9999-99-99').localeCompare(
          b.dueDay ?? '9999-99-99',
        );
        if (dayCmp !== 0) return dayCmp;
        const timeCmp = (a.dueTime ?? '24:00').localeCompare(
          b.dueTime ?? '24:00',
        );
        if (timeCmp !== 0) return timeCmp;
        return a.taskId.localeCompare(b.taskId);
      });

      // Map actor's personal deferral projections.
      const deferralByDecisionId = new Map(
        rawDeferrals.map((d) => [d.decisionId, d]),
      );

      // Resolve visible decisions with personal deferral overlay & real source verification flag.
      const projectedDecisions: Wb30HomeDecisionItem[] = [];
      let unreadDecisionCount = 0;

      for (const decision of rawDecisions) {
        const vis = await checkVisibility(
          ports,
          actor,
          decision.space,
          decision.ownerActorId,
        );
        if (!vis.ok) {
          return vis;
        }
        if (!vis.data) {
          continue;
        }
        if (decision.serverState === 'revoked') {
          continue;
        }

        const sourceCheck = await verifyDecisionOriginalSource(
          ports,
          actor,
          decision,
        );
        if (!sourceCheck.ok) {
          return sourceCheck;
        }

        const deferral = deferralByDecisionId.get(decision.decisionId);
        const canApplyPersonalDeferral =
          decision.serverState === 'pending' ||
          decision.serverState === 'needs_evidence';
        const isDeferred = Boolean(
          canApplyPersonalDeferral &&
            deferral &&
            deferral.deferred &&
            deferral.clearedByResolutionAt === null,
        );
        const projectedState: Wb30HomeDecisionState = isDeferred
          ? 'deferred'
          : decision.serverState;

        const unread = decision.unreadByActorIds.includes(actor.actorId);
        if (unread) {
          unreadDecisionCount += 1;
        }

        projectedDecisions.push(
          Object.freeze({
            decisionId: decision.decisionId,
            botId: decision.botId,
            space: decision.space,
            decisionVersion: decision.decisionVersion,
            revision: decision.revision,
            policyEpoch: decision.policyEpoch,
            title: decision.title,
            summary: decision.summary,
            state: projectedState,
            unread,
            deferred: isDeferred,
            deferredUntil: isDeferred ? (deferral?.until ?? null) : null,
            ...(decision.dueDay !== undefined
              ? { dueDay: decision.dueDay }
              : {}),
            hasVerifiedOriginalSource: sourceCheck.data.status === 'verified',
            updatedAt: decision.updatedAt,
          }),
        );
      }

      projectedDecisions.sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.decisionId.localeCompare(b.decisionId),
      );

      // Count independent non-decision unread updates so unreadCount stays accurate even when pendingDecisions === 0.
      let unreadUpdateCount = 0;
      for (const update of rawUnreadUpdates) {
        const vis = await checkVisibility(
          ports,
          actor,
          update.space,
          update.ownerActorId,
        );
        if (!vis.ok) {
          return vis;
        }
        if (vis.data && update.unreadByActorIds.includes(actor.actorId)) {
          unreadUpdateCount += 1;
        }
      }

      const unreadCount = unreadDecisionCount + unreadUpdateCount;
      const pendingDecisions = projectedDecisions.filter(
        (d) => d.state === 'pending' || d.state === 'needs_evidence',
      ).length;
      const todayDue = visibleTasks.filter(
        (t) => t.dueDay === day && !t.done,
      ).length;

      return wb30Ok(
        Object.freeze({
          asOf: ports.clock.nowIso(),
          day,
          tz,
          brief,
          unreadCount,
          pendingDecisions,
          todayDue,
          tasks: Object.freeze(visibleTasks),
          decisions: Object.freeze(projectedDecisions),
        }),
        200,
      );
    },

    async setTaskCompletion(
      actor: Wb30ActorContext,
      cmd: SetTaskCompletionCmd,
    ): Promise<Wb30Result<SetTaskCompletionResult>> {
      const parsed = parseSetTaskCompletionInput(cmd);
      if (!parsed.ok) {
        return parsed;
      }
      const input = parsed.data;

      return executeIdempotentCommand({
        actor,
        action: 'wb30.home.task.completion',
        cmd: {
          operationId: input.operationId,
          space: input.space,
          expectedRevision: input.expectedRevision,
          expectedPolicyEpoch: input.expectedPolicyEpoch,
        },
        payload: {
          taskId: input.taskId,
          done: input.done,
        },
        authorize: ports.authorize,
        operationStore: ports.operationStore,
        auditStore: ports.auditStore,
        outboxStore: ports.outboxStore,
        clock: ports.clock,
        transactionRunner: ports.transactionRunner,
        auditMetadata: {
          taskId: input.taskId,
          done: input.done,
        },
        execute: async (tx, parsedCmd) => {
          if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Expected policyEpoch ${parsedCmd.expectedPolicyEpoch} does not match current ${actor.policyEpoch}.`,
                retryable: false,
              },
              resourceId: input.taskId,
            };
          }

          const task = await ports.store.getTask(
            actor.tenantId,
            input.taskId,
            tx,
          );
          if (
            !task ||
            !spacesEqual(task.space, parsedCmd.space) ||
            (task.space.kind === 'personal' &&
              task.ownerActorId !== actor.actorId)
          ) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Task "${input.taskId}" was not found in the specified space.`,
                retryable: false,
              },
              resourceId: input.taskId,
            };
          }

          if (
            parsedCmd.expectedRevision === null ||
            parsedCmd.expectedRevision !== task.revision
          ) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Task "${task.taskId}" revision mismatch: expected "${String(parsedCmd.expectedRevision)}", current "${task.revision}".`,
                retryable: false,
                currentRevision: task.revision,
              },
              resourceId: task.taskId,
              revision: task.revision,
            };
          }

          const nextVersion = task.version + 1;
          const nextRevision = `rev-${nextVersion}`;
          const updatedAt = ports.clock.nowIso();

          await ports.store.saveTask(
            {
              ...task,
              done: input.done,
              version: nextVersion,
              revision: nextRevision,
              lastOperationId: parsedCmd.operationId,
              updatedAt,
            },
            tx,
          );

          return {
            ok: true,
            resourceId: task.taskId,
            revision: nextRevision,
            httpStatus: 200,
            buildData: (receipt) =>
              Object.freeze({
                receipt,
                taskId: task.taskId,
                done: input.done,
                revision: nextRevision,
              }),
            auditMetadata: {
              taskId: task.taskId,
              done: input.done,
              previousRevision: task.revision,
              nextRevision,
            },
            outboxEvents: [
              {
                eventType: 'wb30.home.task.completion.updated',
                payload: {
                  taskId: task.taskId,
                  done: input.done,
                  revision: nextRevision,
                },
              },
            ],
          };
        },
      });
    },

    async getDecisionSource(
      actor: Wb30ActorContext,
      decisionId: string,
    ): Promise<Wb30Result<GetDecisionSourceResult>> {
      const baseAuth = await ports.authorize(actor, null);
      if (!baseAuth.ok) {
        return baseAuth;
      }

      if (!isValidWb30Identifier(decisionId)) {
        return wb30Err(
          'VALIDATION_ERROR',
          'decisionId must be a valid identifier.',
        );
      }

      const decision = await ports.store.getDecision(actor.tenantId, decisionId);
      if (
        !decision ||
        (decision.space.kind === 'personal' &&
          decision.ownerActorId !== actor.actorId)
      ) {
        return wb30Err('NOT_FOUND', `Decision "${decisionId}" was not found.`);
      }

      const spaceAuth = await ports.authorize(actor, decision.space);
      if (!spaceAuth.ok) {
        return spaceAuth;
      }

      return verifyDecisionOriginalSource(ports, actor, decision);
    },

    async setDecisionDeferral(
      actor: Wb30ActorContext,
      cmd: SetDecisionDeferralCmd,
    ): Promise<Wb30Result<SetDecisionDeferralResult>> {
      const parsed = parseSetDecisionDeferralInput(cmd);
      if (!parsed.ok) {
        return parsed;
      }
      const input = parsed.data;

      return executeIdempotentCommand({
        actor,
        action: 'wb30.home.decision.deferral',
        cmd: {
          operationId: input.operationId,
          space: input.space,
          expectedRevision: input.expectedRevision,
          expectedPolicyEpoch: input.expectedPolicyEpoch,
        },
        payload: {
          decisionId: input.decisionId,
          deferred: input.deferred,
          until: input.until,
        },
        authorize: ports.authorize,
        operationStore: ports.operationStore,
        auditStore: ports.auditStore,
        outboxStore: ports.outboxStore,
        clock: ports.clock,
        transactionRunner: ports.transactionRunner,
        auditMetadata: {
          decisionId: input.decisionId,
          deferred: input.deferred,
        },
        execute: async (tx, parsedCmd) => {
          if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Expected policyEpoch ${parsedCmd.expectedPolicyEpoch} does not match current ${actor.policyEpoch}.`,
                retryable: false,
              },
              resourceId: input.decisionId,
            };
          }

          const decision = await ports.store.getDecision(
            actor.tenantId,
            input.decisionId,
            tx,
          );
          if (
            !decision ||
            (decision.space.kind === 'personal' &&
              decision.ownerActorId !== actor.actorId)
          ) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Decision "${input.decisionId}" was not found.`,
                retryable: false,
              },
              resourceId: input.decisionId,
            };
          }

          // Re-verify authorization on the decision's authoritative space even when cmd.space is personal.
          const decisionSpaceAuth = await ports.authorize(actor, decision.space);
          if (!decisionSpaceAuth.ok) {
            return {
              ok: false,
              error: decisionSpaceAuth.error,
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          if (
            parsedCmd.space.kind === 'project' &&
            !spacesEqual(parsedCmd.space, decision.space)
          ) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Decision "${input.decisionId}" does not belong to the requested project space.`,
                retryable: false,
              },
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          if (
            decision.serverState === 'revoked' ||
            decision.executionPermission === 'revoked'
          ) {
            return {
              ok: false,
              error: {
                code: 'ACTOR_REVOKED',
                httpStatus: 403,
                message: 'Decision authority has been revoked.',
                retryable: false,
              },
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          if (decision.serverState === 'resolved') {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: 'Cannot defer a decision that is already resolved.',
                retryable: false,
                currentRevision: decision.revision,
              },
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          const existing = await ports.store.getDeferral(
            actor.tenantId,
            actor.actorId,
            decision.decisionId,
            tx,
          );

          if (existing) {
            if (
              parsedCmd.expectedRevision === null ||
              parsedCmd.expectedRevision !== existing.revision
            ) {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message: `Deferral revision mismatch: expected "${String(parsedCmd.expectedRevision)}", current "${existing.revision}".`,
                  retryable: false,
                  currentRevision: existing.revision,
                },
                resourceId: decision.decisionId,
                revision: existing.revision,
              };
            }
          } else if (
            parsedCmd.expectedRevision !== null &&
            parsedCmd.expectedRevision !== decision.revision
          ) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Expected revision "${parsedCmd.expectedRevision}" does not match current decision revision "${decision.revision}".`,
                retryable: false,
                currentRevision: decision.revision,
              },
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          const nextVersion = (existing?.version ?? 0) + 1;
          const nextRevision = `def-rev-${nextVersion}`;
          const nowIso = ports.clock.nowIso();

          // Personal-scoped deferral projection: original decision serverState & decisionVersion stay untouched!
          await ports.store.saveDeferral(
            {
              tenantId: actor.tenantId,
              actorId: actor.actorId,
              decisionId: decision.decisionId,
              space: decision.space,
              decisionVersion: decision.decisionVersion,
              version: nextVersion,
              revision: nextRevision,
              deferred: input.deferred,
              until: input.deferred ? input.until : null,
              clearedByResolutionAt: null,
              lastOperationId: parsedCmd.operationId,
              createdAt: existing?.createdAt ?? nowIso,
              updatedAt: nowIso,
            },
            tx,
          );

          return {
            ok: true,
            resourceId: decision.decisionId,
            revision: nextRevision,
            httpStatus: 200,
            buildData: (receipt) =>
              Object.freeze({
                receipt,
                decisionId: decision.decisionId,
                deferred: input.deferred,
                until: input.deferred ? input.until : null,
                decisionStatePreserved: true as const,
              }),
            auditMetadata: {
              decisionId: decision.decisionId,
              decisionVersion: decision.decisionVersion,
              deferred: input.deferred,
              nextRevision,
            },
            outboxEvents: [
              {
                eventType: 'wb30.home.decision.deferral.updated',
                payload: {
                  decisionId: decision.decisionId,
                  actorId: actor.actorId,
                  deferred: input.deferred,
                  revision: nextRevision,
                },
              },
            ],
          };
        },
      });
    },

    async recordDecisionSubmission(
      actor: Wb30ActorContext,
      cmd: RecordDecisionSubmissionCmd,
    ): Promise<Wb30Result<RecordDecisionSubmissionResult>> {
      const parsed = parseRecordDecisionSubmissionInput(cmd);
      if (!parsed.ok) {
        return parsed;
      }
      const input = parsed.data;

      return executeIdempotentCommand({
        actor,
        action: 'wb30.home.decision.submit',
        cmd: {
          operationId: input.operationId,
          space: input.space,
          expectedRevision: input.expectedRevision,
          expectedPolicyEpoch: input.expectedPolicyEpoch,
        },
        payload: {
          decisionId: input.decisionId,
          expectedDecisionVersion: input.expectedDecisionVersion,
          selectedOptionIds: input.selectedOptionIds,
          ...(input.rejectWithError !== undefined
            ? { rejectWithError: input.rejectWithError }
            : {}),
        },
        authorize: ports.authorize,
        operationStore: ports.operationStore,
        auditStore: ports.auditStore,
        outboxStore: ports.outboxStore,
        clock: ports.clock,
        transactionRunner: ports.transactionRunner,
        auditMetadata: {
          decisionId: input.decisionId,
          expectedDecisionVersion: input.expectedDecisionVersion,
          selectedOptionIds: input.selectedOptionIds,
        },
        execute: async (tx, parsedCmd) => {
          const nowIso = ports.clock.nowIso();

          // Always persist the exact (tenant, actor, operationId) -> (decisionId, version, options) binding
          // inside the transaction so terminal rejections and commits can both be strictly reconciled.
          await ports.store.saveDecisionOperationBinding(
            {
              tenantId: actor.tenantId,
              actorId: actor.actorId,
              operationId: parsedCmd.operationId,
              decisionId: input.decisionId,
              submittedDecisionVersion: input.expectedDecisionVersion,
              selectedOptionIds: input.selectedOptionIds,
              committedDecisionVersion: null,
              createdAt: nowIso,
            },
            tx,
          );

          const decision = await ports.store.getDecision(
            actor.tenantId,
            input.decisionId,
            tx,
          );
          if (
            !decision ||
            !spacesEqual(decision.space, parsedCmd.space) ||
            (decision.space.kind === 'personal' &&
              decision.ownerActorId !== actor.actorId)
          ) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Decision "${input.decisionId}" was not found.`,
                retryable: false,
              },
              resourceId: input.decisionId,
            };
          }

          if (input.rejectWithError) {
            const code = input.rejectWithError.code;
            const httpStatus =
              code === 'REVISION_CONFLICT'
                ? 409
                : code === 'FORBIDDEN'
                  ? 403
                  : 400;
            return {
              ok: false,
              error: {
                code,
                httpStatus,
                message: input.rejectWithError.message,
                retryable: input.rejectWithError.retryable ?? false,
                currentRevision: decision.revision,
              },
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          if (
            decision.serverState === 'revoked' ||
            decision.executionPermission === 'revoked'
          ) {
            return {
              ok: false,
              error: {
                code: 'ACTOR_REVOKED',
                httpStatus: 403,
                message: 'Decision execution permission has been revoked.',
                retryable: false,
              },
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          if (
            parsedCmd.expectedPolicyEpoch !== actor.policyEpoch ||
            parsedCmd.expectedPolicyEpoch !== decision.policyEpoch
          ) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Decision policyEpoch mismatch: expected ${parsedCmd.expectedPolicyEpoch}, current ${decision.policyEpoch}.`,
                retryable: false,
                currentRevision: decision.revision,
              },
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          if (
            decision.decisionVersion !== input.expectedDecisionVersion ||
            parsedCmd.expectedRevision === null ||
            parsedCmd.expectedRevision !== decision.revision ||
            (decision.serverState !== 'pending' &&
              decision.serverState !== 'needs_evidence')
          ) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Decision "${decision.decisionId}" is no longer at version ${input.expectedDecisionVersion} / revision "${String(parsedCmd.expectedRevision)}".`,
                retryable: false,
                currentRevision: decision.revision,
              },
              resourceId: decision.decisionId,
              revision: decision.revision,
            };
          }

          const nextVersion = decision.decisionVersion + 1;
          const nextRevision = `dec-rev-${nextVersion}`;
          const receiptId = `rcpt_${sha256Hex(
            `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${decision.decisionId}:${nextRevision}`,
          ).slice(0, 24)}`;
          const persistedReceipt: Wb30Receipt = Object.freeze({
            operationId: parsedCmd.operationId,
            resourceId: decision.decisionId,
            revision: nextRevision,
            receiptId,
            persistedAt: nowIso,
            serverVerified: true,
          });

          // Automatic cleanup of all personal deferral projections when decision is confirmed/resolved.
          const clearedDeferralCount =
            await ports.store.clearDeferralsForDecision(
              actor.tenantId,
              decision.decisionId,
              nowIso,
              tx,
            );

          await ports.store.saveDecisionOperationBinding(
            {
              tenantId: actor.tenantId,
              actorId: actor.actorId,
              operationId: parsedCmd.operationId,
              decisionId: decision.decisionId,
              submittedDecisionVersion: input.expectedDecisionVersion,
              selectedOptionIds: input.selectedOptionIds,
              committedDecisionVersion: nextVersion,
              createdAt: nowIso,
            },
            tx,
          );

          await ports.store.saveDecision(
            {
              ...decision,
              decisionVersion: nextVersion,
              revision: nextRevision,
              serverState: 'resolved',
              recordedOperationId: parsedCmd.operationId,
              recordedActorId: actor.actorId,
              recordedSelectedOptionIds: input.selectedOptionIds,
              recordedReceipt: persistedReceipt,
              updatedAt: nowIso,
            },
            tx,
          );

          return {
            ok: true,
            resourceId: decision.decisionId,
            revision: nextRevision,
            receiptId,
            httpStatus: 200,
            buildData: (receipt) =>
              Object.freeze({
                receipt,
                decisionId: decision.decisionId,
                decisionVersion: nextVersion,
                revision: nextRevision,
                selectedOptionIds: input.selectedOptionIds,
                clearedDeferralCount,
              }),
            auditMetadata: {
              decisionId: decision.decisionId,
              previousVersion: decision.decisionVersion,
              decisionVersion: nextVersion,
              clearedDeferralCount,
            },
            outboxEvents: [
              {
                eventType: 'wb30.home.decision.committed',
                payload: {
                  decisionId: decision.decisionId,
                  decisionVersion: nextVersion,
                  revision: nextRevision,
                  clearedDeferralCount,
                },
              },
            ],
          };
        },
      });
    },

    async reconcileDecisionOperation(
      actor: Wb30ActorContext,
      rawInput: ReconcileDecisionOperationInput,
    ): Promise<Wb30Result<DecisionReconcileResult>> {
      const baseAuth = await ports.authorize(actor, null);
      if (!baseAuth.ok) {
        return baseAuth;
      }

      const parsed = parseReconcileDecisionOperationInput(rawInput);
      if (!parsed.ok) {
        return parsed;
      }
      const input = parsed.data;

      // 1. Read and authorize the original decision.
      const decision = await ports.store.getDecision(
        actor.tenantId,
        input.decisionId,
      );
      if (
        !decision ||
        (decision.space.kind === 'personal' &&
          decision.ownerActorId !== actor.actorId)
      ) {
        return wb30Err(
          'NOT_FOUND',
          `Decision "${input.decisionId}" was not found.`,
        );
      }

      const spaceAuth = await ports.authorize(actor, decision.space);
      if (!spaceAuth.ok) {
        return spaceAuth;
      }

      const currentDecisionVersion = decision.decisionVersion;
      const versionChanged =
        currentDecisionVersion !== input.expectedDecisionVersion;
      const decisionStillAnswerable =
        (decision.serverState === 'pending' ||
          decision.serverState === 'needs_evidence') &&
        decision.executionPermission !== 'revoked';

      // 2. Query GET /operations/:id scoped strictly to (tenantId, actorId, operationId).
      const opLookup = await lookupOperation({
        actor,
        operationId: input.operationId,
        authorize: ports.authorize,
        operationStore: ports.operationStore,
        clock: ports.clock,
      });
      if (!opLookup.ok) {
        return opLookup;
      }
      const op = opLookup.data;

      // 3. Unknown or bare 409 without an authoritative operation record MUST keep answer_pending locked!
      if (op.state === 'unknown') {
        return wb30Ok(
          Object.freeze({
            status: 'unknown',
            operationId: input.operationId,
            decisionId: decision.decisionId,
            currentDecisionVersion,
            versionChanged,
            keepLocked: true as const,
            reason: 'decision_receipt_unverified_operation_unknown',
          }),
          200,
        );
      }

      if (op.state === 'pending') {
        return wb30Ok(
          Object.freeze({
            status: 'pending',
            operationId: input.operationId,
            decisionId: decision.decisionId,
            currentDecisionVersion,
            versionChanged,
            keepLocked: true as const,
            reason: 'operation_still_pending',
          }),
          200,
        );
      }

      // 4. Verify binding: same actor (enforced by lookupOperation) + same decisionId + same version + same selectedOptionIds.
      const binding = await ports.store.getDecisionOperationBinding(
        actor.tenantId,
        actor.actorId,
        input.operationId,
      );

      const expectedOptKey = normalizeOptionSet(input.expectedSelectedOptionIds);
      const bindingMatches =
        binding !== null &&
        binding.decisionId === decision.decisionId &&
        binding.submittedDecisionVersion === input.expectedDecisionVersion &&
        normalizeOptionSet(binding.selectedOptionIds) === expectedOptKey;

      if (!bindingMatches) {
        return wb30Ok(
          Object.freeze({
            status: 'unknown',
            operationId: input.operationId,
            decisionId: decision.decisionId,
            currentDecisionVersion,
            versionChanged,
            keepLocked: true as const,
            reason: 'operation_binding_mismatch',
          }),
          200,
        );
      }

      // 5. Committed terminal check: BOTH operation receipt AND original decision must verify consistency.
      if (op.state === 'committed') {
        const receiptVerified =
          op.receipt.serverVerified === true &&
          op.resourceId === decision.decisionId &&
          decision.serverState === 'resolved' &&
          decision.recordedActorId === actor.actorId &&
          decision.recordedOperationId === input.operationId &&
          decision.recordedReceipt !== null &&
          decision.recordedReceipt !== undefined &&
          decision.recordedReceipt.receiptId === op.receipt.receiptId &&
          decision.recordedSelectedOptionIds !== null &&
          decision.recordedSelectedOptionIds !== undefined &&
          normalizeOptionSet(decision.recordedSelectedOptionIds) ===
            expectedOptKey;

        if (!receiptVerified) {
          return wb30Ok(
            Object.freeze({
              status: 'unknown',
              operationId: input.operationId,
              decisionId: decision.decisionId,
              currentDecisionVersion,
              versionChanged,
              keepLocked: true as const,
              reason: 'committed_operation_not_verified_against_original_decision',
            }),
            200,
          );
        }

        return wb30Ok(
          Object.freeze({
            status: 'committed',
            operationId: input.operationId,
            decisionId: decision.decisionId,
            decisionVersion:
              binding.committedDecisionVersion ?? decision.decisionVersion,
            selectedOptionIds: Object.freeze([
              ...(decision.recordedSelectedOptionIds ?? binding.selectedOptionIds),
            ]),
            receipt: op.receipt,
          }),
          200,
        );
      }

      // 6. Rejected terminal check:
      // Bare 409 DECISION_RECEIPT_UNVERIFIED or OPERATION_PENDING NEVER counts as terminal rejection!
      if (isNonTerminalUnverifiedErrorCode(op.errorCode)) {
        return wb30Ok(
          Object.freeze({
            status: 'unknown',
            operationId: input.operationId,
            decisionId: decision.decisionId,
            currentDecisionVersion,
            versionChanged,
            keepLocked: true as const,
            reason: `non_terminal_error_${op.errorCode.toLowerCase()}`,
          }),
          200,
        );
      }

      // Guard against split-brain: if original decision actually committed THIS operation, NEVER unlock as rejected.
      if (
        decision.serverState === 'resolved' &&
        decision.recordedOperationId === input.operationId
      ) {
        return wb30Ok(
          Object.freeze({
            status: 'unknown',
            operationId: input.operationId,
            decisionId: decision.decisionId,
            currentDecisionVersion,
            versionChanged,
            keepLocked: true as const,
            reason: 'operation_rejected_conflicts_with_resolved_decision',
          }),
          200,
        );
      }

      // Only explicit terminal rejected + original card still answerable + same version allows resetting challenge back to read!
      const canResetChallengeAndReconfirm =
        decisionStillAnswerable && !versionChanged;

      return wb30Ok(
        Object.freeze({
          status: 'rejected',
          operationId: input.operationId,
          decisionId: decision.decisionId,
          decisionVersion: input.expectedDecisionVersion,
          currentDecisionVersion,
          decisionStillAnswerable,
          versionChanged,
          canResetChallengeAndReconfirm,
          reason: op.reason,
          retryable: op.retryable,
        }),
        200,
      );
    },
  };
}
