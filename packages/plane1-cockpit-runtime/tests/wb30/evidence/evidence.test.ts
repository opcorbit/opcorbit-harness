/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A3 · EVIDENCE Verification Suite:
 * 1. F3 · P1 Closure: two turns with distinct IDs, separated sourceLinkKey vs targetMessageId,
 *    missing target, stale/invalidated bookmark, and adversarial fallback-prone ThreadReadPort
 *    (NEVER falls back to latest message).
 * 2. Attachments & selection bounds (attachmentId + fileRevision + sheet + range): rows & A1 cells,
 *    unavailable/missing/revision-mismatched -> available:false with ZERO stale facts or judgments.
 * 3. C13 next-turn context cropping (2:21 -> 2:4): actual OfflineExecutor payload contains ONLY
 *    rows 2/3/4 markers & 4 explicit message IDs, original evidence 2:21 stays untouched,
 *    unconfirmed/revoked knowledge blocked, cancel leaves history unchanged.
 * 4. noTransfer mode: plain text allowed with attachmentReads === 0; attachment selections rejected
 *    with 422 CAPABILITY_UNSUPPORTED and attachmentReads === 0.
 * 5. C02 private bookmarks vs verified project artifacts + 403/404 denied/rejected audit
 *    (zero full private chat, zero unselected attachments, visibility enforcement).
 * 6. C05 artifact plan & partial-failure batch retry: 3 tasks select 2 -> 2 distinct workItemIds
 *    + 3rd retained as draft; item #2 fails -> retry ONLY failed row -> attemptCounts [1, 2],
 *    item #1 workItemId stable, zero execution started, zero model calls.
 * 7. Reusable 7-check security/concurrency/isolation/revocation/restart suite run directly against
 *    real EvidenceService mutations (`stageContext` & `createPlanTasks`), plus tx rollback atomicity.
 * 8. Route registration (12 collision-free routes), prototype-pollution rejection, append-only
 *    evidence/schema.sql static DDL audit, and commercial build isolation audit.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  WB30_ROUTE_PREFIX,
  Wb30RouterRegistry,
  createInMemoryWb30CoreHost,
  runWb30CoreSecurityAndConcurrencySuite,
  sha256Hex,
  wb30Err,
  wb30Ok,
  type ConfirmedKnowledgeItem,
  type KnowledgeRefPort,
  type ThreadMessageSnapshot,
  type ThreadReadPort,
  type Wb30ActorContext,
  type Wb30Ref,
  type Wb30Space,
  type Wb30SecuritySuiteScenario,
} from '../../../src/wb30/core/index.ts';
import {
  createContextManifestPort,
  createEvidenceService,
  registerEvidenceRoutes,
  type EvidenceService,
  type ProjectAccessPort,
  type WorkItemCreatorPort,
} from '../../../src/wb30/evidence/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/evidence');

const PERSONAL_SPACE: Wb30Space = Object.freeze({ kind: 'personal' });
const PROJECT_BUYCN: Wb30Space = Object.freeze({ kind: 'project', projectId: 'proj-buycn' });
const PROJECT_FORBIDDEN: Wb30Space = Object.freeze({ kind: 'project', projectId: 'proj-forbidden' });

function makeActor(overrides?: Partial<Wb30ActorContext>): Wb30ActorContext {
  return Object.freeze({
    tenantId: 'tenant-main',
    actorId: 'actor-owner',
    role: 'owner',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
    ...overrides,
  });
}

function makeFakeThreadStore(initialMessages: readonly ThreadMessageSnapshot[] = []) {
  const byKey = new Map<string, ThreadMessageSnapshot>();
  const deletedKeys = new Set<string>();
  const keyOf = (ref: Wb30Ref) =>
    `${ref.space.kind === 'personal' ? 'personal' : ref.space.projectId}\0${ref.botId}\0${ref.conversationId}\0${ref.messageId}\0${ref.revision}`;

  for (const m of initialMessages) {
    byKey.set(keyOf(m.ref), Object.freeze(structuredClone(m)));
  }

  let forceBuggyFallbackToLatest = false;

  const port: ThreadReadPort = {
    async getMessageByRef(_actor, ref) {
      const k = keyOf(ref);
      const found = byKey.get(k);
      if (found && !deletedKeys.has(k)) {
        return wb30Ok(found, 200);
      }
      if (forceBuggyFallbackToLatest) {
        // Deliberately buggy ThreadReadPort trying to fall back to the last message in the conversation.
        const candidates = Array.from(byKey.entries())
          .filter(([ek, m]) => !deletedKeys.has(ek) && m.ref.conversationId === ref.conversationId)
          .map(([, m]) => m);
        const last = candidates[candidates.length - 1];
        if (last) {
          return wb30Ok(last, 200);
        }
      }
      return wb30Err('NOT_FOUND', `Message "${ref.messageId}@${ref.revision}" not found.`);
    },
    async getMessagesByIds(_actor, input) {
      const matches: ThreadMessageSnapshot[] = [];
      for (const [ek, m] of byKey.entries()) {
        if (deletedKeys.has(ek)) continue;
        const sameSpace =
          m.ref.space.kind === input.space.kind &&
          (m.ref.space.kind === 'personal' ||
            (input.space.kind === 'project' && m.ref.space.projectId === input.space.projectId));
        if (
          sameSpace &&
          m.ref.botId === input.botId &&
          m.ref.conversationId === input.conversationId &&
          input.messageIds.includes(m.ref.messageId)
        ) {
          matches.push(m);
        }
      }
      if (forceBuggyFallbackToLatest && matches.length === 0) {
        const fallback = Array.from(byKey.entries())
          .filter(([ek, m]) => !deletedKeys.has(ek) && m.ref.conversationId === input.conversationId)
          .map(([, m]) => m)
          .at(-1);
        if (fallback) {
          return wb30Ok(Object.freeze([fallback]), 200);
        }
      }
      return wb30Ok(Object.freeze(matches), 200);
    },
  };

  return {
    port,
    addMessage(m: ThreadMessageSnapshot) {
      const k = keyOf(m.ref);
      deletedKeys.delete(k);
      byKey.set(k, Object.freeze(structuredClone(m)));
    },
    deleteMessage(ref: Wb30Ref) {
      deletedKeys.add(keyOf(ref));
    },
    setForceBuggyFallbackToLatest(flag: boolean) {
      forceBuggyFallbackToLatest = flag;
    },
  };
}

function makeFakeKnowledgePort(initial: readonly ConfirmedKnowledgeItem[] = []) {
  const items = new Map<string, ConfirmedKnowledgeItem>();
  const keyOf = (id: string, rev: string) => `${id}\0${rev}`;
  for (const item of initial) {
    items.set(keyOf(item.knowledgeId, item.revision), Object.freeze(structuredClone(item)));
  }
  const port: KnowledgeRefPort = {
    async listConfirmedKnowledge(_actor, input) {
      const out: ConfirmedKnowledgeItem[] = [];
      for (const item of items.values()) {
        const sameSpace =
          item.scope.kind === input.space.kind &&
          (item.scope.kind === 'personal' ||
            (input.space.kind === 'project' && item.scope.projectId === input.space.projectId));
        if (sameSpace) {
          out.push(item);
        }
      }
      return wb30Ok(Object.freeze(out), 200);
    },
  };
  return {
    port,
    confirm(item: ConfirmedKnowledgeItem) {
      items.set(keyOf(item.knowledgeId, item.revision), Object.freeze(structuredClone(item)));
    },
    revoke(knowledgeId: string, revision: string) {
      items.delete(keyOf(knowledgeId, revision));
    },
  };
}

function buildRegistrationRows(totalRows = 21) {
  const rows: { rowNumber: number; values: readonly string[] }[] = [];
  for (let r = 1; r <= totalRows; r += 1) {
    const pad = String(r).padStart(2, '0');
    rows.push({
      rowNumber: r,
      values: [`ROW_MARKER_${pad}`, `客户-${pad}`, r <= 14 ? '老客户' : '新客户'],
    });
  }
  return rows;
}

describe('OOH-WB1230-BE-A3 · EVIDENCE, Context Selection, Artifacts, Plan Batch & F3 Closure', () => {
  it('closes F3 P1: separates sourceLinkKey vs targetMessageId across two turns, rejects missing target & stale bookmark without ever falling back to latest message', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor();
    const otherMember = makeActor({ actorId: 'actor-member-2', role: 'member' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(otherMember, { allowedProjectIds: ['proj-buycn'] });

    const refTurn1: Wb30Ref = {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-f3',
      messageId: 'msg-reply-1',
      revision: 'rev-1',
    };
    const refTurn2: Wb30Ref = {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-f3',
      messageId: 'msg-reply-2',
      revision: 'rev-2',
    };

    const threads = makeFakeThreadStore([
      {
        ref: refTurn1,
        role: 'assistant',
        authorId: 'bot-research',
        text: '第一轮分析结果',
        createdAt: '2026-12-31T01:01:00.000Z',
        runId: 'run-1',
        requestId: 'req-1',
        attachmentIds: ['att-turn1'],
        sourceLinkKey: 'link:msg-reply-1:msg-user-1',
      },
      {
        ref: refTurn2,
        role: 'assistant',
        authorId: 'bot-research',
        text: '第二轮最新回复',
        createdAt: '2026-12-31T01:02:00.000Z',
        runId: 'run-2',
        requestId: 'req-2',
        attachmentIds: ['att-turn2'],
        sourceLinkKey: 'link:msg-reply-2:msg-user-2',
      },
    ]);
    const knowledge = makeFakeKnowledgePort();

    const service = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: knowledge.port,
      registerTransactionalSlice: host.registerTransactionalSlice,
    });

    service.seedAttachment({
      tenantId: owner.tenantId,
      attachmentId: 'att-turn1',
      space: PROJECT_BUYCN,
      conversationId: 'conv-f3',
      name: '试用报名表.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 2048,
      contentSha256: sha256Hex('turn1-file'),
      fileRevision: 'frev-1',
      status: 'ready',
      sheets: [{ sheet: '报名汇总', totalRows: 21 }],
      rowsBySheet: { 报名汇总: buildRegistrationRows(21) },
      createdBy: owner.actorId,
    });
    service.seedAttachment({
      tenantId: owner.tenantId,
      attachmentId: 'att-turn2',
      space: PROJECT_BUYCN,
      conversationId: 'conv-f3',
      name: '支持排班.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 1024,
      contentSha256: sha256Hex('turn2-file'),
      fileRevision: 'frev-1',
      status: 'ready',
      sheets: [{ sheet: '本周排班', totalRows: 10 }],
      createdBy: owner.actorId,
    });

    service.seedEvidence({
      tenantId: owner.tenantId,
      ref: refTurn1,
      targetMessageId: 'msg-reply-1',
      sourceLinkKey: 'link:msg-reply-1:msg-user-1',
      sourceMessageId: 'msg-user-1',
      replyMessageId: 'msg-reply-1',
      facts: ['第一轮事实：20 家客户报名'],
      judgments: ['第一轮建议：4 老 2 新'],
      gaps: ['缺可参加日期'],
      citations: [
        {
          id: 'cit-turn1',
          ordinal: 1,
          linkKey: 'link:msg-reply-1:msg-user-1',
          targetMessageId: 'msg-reply-1',
          attachmentId: 'att-turn1',
          fileRevision: 'frev-1',
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 21 },
          available: true,
          fact: '20 家客户报名',
          locationLabel: '报名汇总 · 第 2–21 行',
        },
      ],
      answerComplete: true,
    });
    service.seedEvidence({
      tenantId: owner.tenantId,
      ref: refTurn2,
      targetMessageId: 'msg-reply-2',
      sourceLinkKey: 'link:msg-reply-2:msg-user-2',
      sourceMessageId: 'msg-user-2',
      replyMessageId: 'msg-reply-2',
      facts: ['第二轮事实：2 位支持人员'],
      judgments: ['第二轮建议：本周最多 6 家'],
      gaps: [],
      citations: [
        {
          id: 'cit-turn2',
          ordinal: 1,
          linkKey: 'link:msg-reply-2:msg-user-2',
          targetMessageId: 'msg-reply-2',
          attachmentId: 'att-turn2',
          fileRevision: 'frev-1',
          sheet: '本周排班',
          range: { kind: 'cells', a1: 'B2:C3' },
          available: true,
          fact: '每人 3 个名额',
          locationLabel: '本周排班 · B2:C3',
        },
      ],
      answerComplete: true,
    });

    // 1. Two turns resolve strictly to their own evidence even though replyMessageId !== sourceMessageId
    const ev1 = await service.getMessageEvidence(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-f3',
      targetMessageId: 'msg-reply-1',
      revision: 'rev-1',
      sourceLinkKey: 'link:msg-reply-1:msg-user-1',
    });
    expect(ev1.ok).toBe(true);
    if (ev1.ok) {
      expect(ev1.data.targetMessageId).toBe('msg-reply-1');
      expect(ev1.data.sourceLinkKey).toBe('link:msg-reply-1:msg-user-1');
      expect(ev1.data.citations.map((c) => c.attachmentId)).toEqual(['att-turn1']);
    }

    const ev2 = await service.getMessageEvidence(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-f3',
      targetMessageId: 'msg-reply-2',
      revision: 'rev-2',
    });
    expect(ev2.ok).toBe(true);
    if (ev2.ok) {
      expect(ev2.data.targetMessageId).toBe('msg-reply-2');
      expect(ev2.data.sourceLinkKey).toBe('link:msg-reply-2:msg-user-2');
      expect(ev2.data.citations.map((c) => c.attachmentId)).toEqual(['att-turn2']);
    }

    // 2. Mismatched sourceLinkKey does NOT silently substitute Turn 2
    const mismatchedLink = await service.getMessageEvidence(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-f3',
      targetMessageId: 'msg-reply-1',
      revision: 'rev-1',
      sourceLinkKey: 'link:msg-reply-2:msg-user-2',
    });
    expect(mismatchedLink.ok).toBe(false);
    if (!mismatchedLink.ok) {
      expect(mismatchedLink.httpStatus).toBe(404);
    }

    // 3. Missing explicit target message returns exact 404 — NEVER falls back to msg-reply-2
    const missingEv = await service.getMessageEvidence(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-f3',
      targetMessageId: 'msg-nonexistent-99',
    });
    expect(missingEv.ok).toBe(false);
    if (!missingEv.ok) {
      expect(missingEv.httpStatus).toBe(404);
    }

    // 4. Even if ThreadReadPort tries to fall back to the latest message, A3 still rejects with 404!
    threads.setForceBuggyFallbackToLatest(true);
    const defenseEv = await service.getMessageEvidence(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-f3',
      targetMessageId: 'msg-nonexistent-99',
      revision: 'rev-99',
    });
    expect(defenseEv.ok).toBe(false);
    if (!defenseEv.ok) {
      expect(defenseEv.httpStatus).toBe(404);
    }
    threads.setForceBuggyFallbackToLatest(false);

    // 5. Private bookmark on Turn 1 + mismatched targetMessageId rejection + stale bookmark after Turn 1 deletion
    const badBookmark = await service.createBookmark(owner, {
      operationId: 'op-bmk-bad',
      space: PERSONAL_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: refTurn1,
      targetMessageId: 'msg-reply-2', // mismatches source.messageId!
    });
    expect(badBookmark.ok).toBe(false);
    if (!badBookmark.ok) {
      expect(badBookmark.httpStatus).toBe(400);
    }

    const okBookmark = await service.createBookmark(owner, {
      operationId: 'op-bmk-turn1',
      space: PERSONAL_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: refTurn1,
      targetMessageId: 'msg-reply-1',
      sourceLinkKey: 'link:msg-reply-1:msg-user-1',
    });
    expect(okBookmark.ok).toBe(true);
    if (!okBookmark.ok) return;
    expect(okBookmark.data.visibility).toBe('private_personal');
    const bookmarkId = okBookmark.data.bookmarkId;

    // Another member in the same project/tenant MUST see zero of owner's private bookmarks
    const otherList = await service.listBookmarks(otherMember);
    expect(otherList.ok).toBe(true);
    if (otherList.ok) {
      expect(otherList.data.items).toEqual([]);
      expect(otherList.data.validMessageIds).toEqual([]);
    }
    const otherDirect = await service.getBookmark(otherMember, bookmarkId);
    expect(otherDirect.ok).toBe(false);
    if (!otherDirect.ok) {
      expect(otherDirect.httpStatus).toBe(404);
    }

    // Create artifact & plan tied to Turn 1, then invalidate Turn 1 (Turn 2 remains latest!)
    const artRes = await service.createArtifact(owner, {
      operationId: 'op-art-turn1',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: refTurn1,
      sourceVersion: 'rev-1',
      targetProjectId: 'proj-buycn',
      visibility: 'project_members',
      title: '第一轮成果',
      selectedExcerpt: '4 家老客户和 2 家新客户',
    });
    expect(artRes.ok).toBe(true);
    if (!artRes.ok) return;

    service.seedArtifactPlan({
      tenantId: owner.tenantId,
      planId: 'plan-turn1',
      artifactId: artRes.data.artifactId,
      artifactRevision: artRes.data.revision,
      sourceRef: refTurn1,
      initialProjectId: 'proj-buycn',
      tasks: [{ taskId: 't1', title: '核实日期', ownerId: null, dueDate: null, scope: '核实' }],
      initiallySelectedIds: ['t1'],
      carryIds: ['carry-1'],
      createdBy: owner.actorId,
    });

    // Delete Turn 1 so the bookmark and plan target become stale while Turn 2 is still latest!
    threads.deleteMessage(refTurn1);

    const staleBookmarkDirect = await service.getBookmark(owner, bookmarkId);
    expect(staleBookmarkDirect.ok).toBe(false);
    if (!staleBookmarkDirect.ok) {
      expect(staleBookmarkDirect.httpStatus).toBe(404);
    }

    const staleBookmarkList = await service.listBookmarks(owner);
    expect(staleBookmarkList.ok).toBe(true);
    if (staleBookmarkList.ok) {
      expect(staleBookmarkList.data.validMessageIds).toEqual([]);
      expect(staleBookmarkList.data.items).toHaveLength(1);
      expect(staleBookmarkList.data.items[0]?.targetMessageId).toBe('msg-reply-1');
      expect(staleBookmarkList.data.items[0]?.status).toBe('missing');
    }

    const stalePlanRead = await service.getArtifactPlan(owner, {
      artifactId: artRes.data.artifactId,
    });
    expect(stalePlanRead.ok).toBe(false);
    if (!stalePlanRead.ok) {
      expect(stalePlanRead.httpStatus).toBe(404);
    }

    const stalePlanDirect = await service.getPlan(owner, 'plan-turn1');
    expect(stalePlanDirect.ok).toBe(false);
    if (!stalePlanDirect.ok) {
      expect(stalePlanDirect.httpStatus).toBe(404);
    }
  });

  it('binds attachment selection to attachmentId+fileRevision+sheet+range and withholds old facts/judgments when unavailable', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    const msgRef: Wb30Ref = {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-att',
      messageId: 'msg-ev-1',
      revision: 'rev-1',
    };
    const threads = makeFakeThreadStore([
      {
        ref: msgRef,
        role: 'assistant',
        authorId: 'bot-research',
        text: '核对报名和排班',
        createdAt: '2026-12-31T01:00:00.000Z',
        runId: 'run-att-1',
        requestId: 'req-att-1',
        attachmentIds: [],
        sourceLinkKey: 'link:msg-ev-1:msg-u-1',
      },
    ]);
    const service = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: makeFakeKnowledgePort().port,
      registerTransactionalSlice: host.registerTransactionalSlice,
    });

    // POST /attachments creates a new synthetic attachment
    const created = await service.createAttachment(owner, {
      operationId: 'op-att-create-1',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      conversationId: 'conv-att',
      name: '试用报名表.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 4096,
      contentSha256: sha256Hex('synthetic-xlsx'),
      sheets: [
        { sheet: '报名汇总', totalRows: 21 },
        { sheet: '本周排班', totalRows: 5 },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { attachmentId, fileRevision } = created.data;
    expect(created.data.status).toBe('ready');
    expect(created.data.availableSelections).toHaveLength(2);

    // Exact rows slice 2:4
    const rowsSlice = await service.getAttachmentSelection(owner, {
      attachmentId,
      fileRevision,
      sheet: '报名汇总',
      range: { kind: 'rows', from: 2, to: 4 },
    });
    expect(rowsSlice.ok).toBe(true);
    if (rowsSlice.ok && rowsSlice.data.available) {
      expect(rowsSlice.data.rows.map((r) => r.rowNumber)).toEqual([2, 3, 4]);
    } else {
      expect.unreachable('Expected available selection for rows 2:4');
    }

    // Exact A1 cells slice B2:C3
    const cellsSlice = await service.getAttachmentSelection(owner, {
      attachmentId,
      fileRevision,
      sheet: '本周排班',
      range: { kind: 'cells', a1: 'B2:C3' },
    });
    expect(cellsSlice.ok).toBe(true);
    if (cellsSlice.ok && cellsSlice.data.available) {
      expect(cellsSlice.data.rows.map((r) => r.rowNumber)).toEqual([2, 3]);
      expect(cellsSlice.data.rows[0]?.values).toHaveLength(2);
    } else {
      expect.unreachable('Expected available selection for cells B2:C3');
    }

    // Mismatched fileRevision -> available: false, zero rows
    const wrongRev = await service.getAttachmentSelection(owner, {
      attachmentId,
      fileRevision: 'frev-999',
      sheet: '报名汇总',
      range: { kind: 'rows', from: 2, to: 4 },
    });
    expect(wrongRev.ok).toBe(true);
    if (wrongRev.ok) {
      expect(wrongRev.data.available).toBe(false);
      if (!wrongRev.data.available) {
        expect(wrongRev.data.reason).toBe('file_revision_mismatch');
        expect('rows' in wrongRev.data).toBe(false);
      }
    }

    // Out-of-bounds range -> available: false
    const oob = await service.getAttachmentSelection(owner, {
      attachmentId,
      fileRevision,
      sheet: '报名汇总',
      range: { kind: 'rows', from: 2, to: 50 },
    });
    expect(oob.ok).toBe(true);
    if (oob.ok) {
      expect(oob.data.available).toBe(false);
    }

    // Seed evidence citing the attachment, then mark attachment unavailable
    service.seedEvidence({
      tenantId: owner.tenantId,
      ref: msgRef,
      targetMessageId: 'msg-ev-1',
      sourceLinkKey: 'link:msg-ev-1:msg-u-1',
      facts: ['机密旧事实：20 家报名'],
      judgments: ['机密旧建议：按 4:2 分配'],
      gaps: ['缺日期'],
      citations: [
        {
          id: 'cit-1',
          ordinal: 1,
          linkKey: 'link:msg-ev-1:msg-u-1',
          targetMessageId: 'msg-ev-1',
          attachmentId,
          fileRevision,
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 21 },
          available: true,
          fact: '机密旧事实：20 家报名',
          locationLabel: '报名汇总 · 第 2–21 行',
        },
      ],
      answerComplete: true,
    });

    service.setAttachmentStatus(owner.tenantId, attachmentId, 'unavailable', 'source_file_missing');

    const unavailableSlice = await service.getAttachmentSelection(owner, {
      attachmentId,
      fileRevision,
      sheet: '报名汇总',
      range: { kind: 'rows', from: 2, to: 4 },
    });
    expect(unavailableSlice.ok).toBe(true);
    if (unavailableSlice.ok) {
      expect(unavailableSlice.data.available).toBe(false);
    }

    const evAfterMissing = await service.getMessageEvidence(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-att',
      targetMessageId: 'msg-ev-1',
      revision: 'rev-1',
    });
    expect(evAfterMissing.ok).toBe(true);
    if (evAfterMissing.ok) {
      expect(evAfterMissing.data.citations).toHaveLength(1);
      expect(evAfterMissing.data.citations[0]?.available).toBe(false);
      // Old fact and cached judgments MUST NOT leak when attachment is unavailable!
      expect(evAfterMissing.data.citations[0]?.fact).toBeUndefined();
      expect(evAfterMissing.data.facts).toEqual([]);
      expect(evAfterMissing.data.judgments).toEqual([]);
    }
  });

  it('trims C13 next-turn context from 2:21 to 2:4 so OfflineExecutor payload contains ONLY rows 2/3/4 and 4 selected messages while preserving original 2:21 selection', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    const msgs: ThreadMessageSnapshot[] = [1, 2, 3, 4, 5, 6].map((n) => ({
      ref: {
        space: PROJECT_BUYCN,
        botId: 'bot-research',
        conversationId: 'conv-c13',
        messageId: `msg-${n}`,
        revision: `rev-${n}`,
      },
      role: n % 2 === 1 ? 'user' : 'assistant',
      authorId: n % 2 === 1 ? owner.actorId : 'bot-research',
      text: `MSG_TEXT_${n}`,
      createdAt: `2026-12-31T01:0${n}:00.000Z`,
      runId: n % 2 === 0 ? `run-${n}` : null,
      requestId: n % 2 === 0 ? `req-${n}` : null,
      attachmentIds: n === 2 ? ['att-reg'] : [],
      sourceLinkKey: n % 2 === 0 ? `link:msg-${n}:msg-${n - 1}` : null,
    }));
    const threads = makeFakeThreadStore(msgs);

    const confirmedKnowledgeItem: ConfirmedKnowledgeItem = {
      knowledgeId: 'know-buycn-1',
      kind: 'preference',
      revision: 'krev-1',
      scope: PROJECT_BUYCN,
      label: 'BuyCN 客户分层规则',
      excerpt: '老客户优先分配',
      sourceRef: msgs[1]!.ref,
    };
    const knowledge = makeFakeKnowledgePort([confirmedKnowledgeItem]);

    const service = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: knowledge.port,
      registerTransactionalSlice: host.registerTransactionalSlice,
    });
    const manifestPort = createContextManifestPort(service);

    service.seedAttachment({
      tenantId: owner.tenantId,
      attachmentId: 'att-reg',
      space: PROJECT_BUYCN,
      conversationId: 'conv-c13',
      name: '试用报名表.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 3072,
      contentSha256: sha256Hex('c13-reg'),
      fileRevision: 'frev-1',
      status: 'ready',
      sheets: [{ sheet: '报名汇总', totalRows: 21 }],
      rowsBySheet: { 报名汇总: buildRegistrationRows(21) },
      createdBy: owner.actorId,
    });

    // Original message evidence cites full 2:21
    service.seedEvidence({
      tenantId: owner.tenantId,
      ref: msgs[1]!.ref,
      targetMessageId: 'msg-2',
      sourceLinkKey: 'link:msg-2:msg-1',
      facts: ['20 家客户报名'],
      judgments: ['按比例分配'],
      gaps: [],
      citations: [
        {
          id: 'cit-reg-2-21',
          ordinal: 1,
          linkKey: 'link:msg-2:msg-1',
          targetMessageId: 'msg-2',
          attachmentId: 'att-reg',
          fileRevision: 'frev-1',
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 21 },
          available: true,
          fact: '20 家客户报名',
          locationLabel: '报名汇总 · 第 2–21 行',
        },
      ],
      answerComplete: true,
    });

    // Reject unconfirmed knowledge reference
    const unconfirmedReject = await service.stageContext(owner, {
      operationId: 'op-ctx-unconfirmed',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      conversationId: 'conv-c13',
      botId: 'bot-research',
      messageIds: ['msg-1', 'msg-2'],
      selections: [],
      knowledgeRefs: [
        { knowledgeId: 'know-unconfirmed-99', revision: 'krev-1', scope: PROJECT_BUYCN },
      ],
    });
    expect(unconfirmedReject.ok).toBe(false);
    if (!unconfirmedReject.ok) {
      expect(unconfirmedReject.httpStatus).toBe(403);
    }

    // Stage next-turn context: 4 explicit messages + trimmed rows 2:4 + confirmed knowledge
    const staged = await service.stageContext(owner, {
      operationId: 'op-ctx-trim-2-4',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      conversationId: 'conv-c13',
      botId: 'bot-research',
      messageIds: ['msg-1', 'msg-2', 'msg-4', 'msg-5'],
      selections: [
        {
          attachmentId: 'att-reg',
          fileRevision: 'frev-1',
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 4 },
        },
      ],
      knowledgeRefs: [
        { knowledgeId: 'know-buycn-1', revision: 'krev-1', scope: PROJECT_BUYCN },
      ],
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    const { contextRevision } = staged.data;

    // Resolve via ContextManifestPort
    const resolved = await manifestPort.resolveContextManifest(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-c13',
      contextRevision,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.data.messageIds).toEqual(['msg-1', 'msg-2', 'msg-4', 'msg-5']);
    expect(resolved.data.selections).toEqual([
      {
        attachmentId: 'att-reg',
        fileRevision: 'frev-1',
        sheet: '报名汇总',
        range: { kind: 'rows', from: 2, to: 4 },
      },
    ]);

    // Materialize and send into OfflineExecutor, then inspect observed request body
    const materialized = await service.materializeContextForExecution(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-c13',
      contextRevision,
    });
    expect(materialized.ok).toBe(true);
    if (!materialized.ok) return;

    const promptBody = [
      ...materialized.data.messages.map((m) => m.text),
      ...materialized.data.selectedRowMarkers,
      ...materialized.data.knowledgeItems.map((k) => k.excerpt),
    ].join('\n');

    await host.executor.startRun({
      runId: 'run-c13-next',
      requestId: 'req-c13-next',
      tenantId: owner.tenantId,
      actorId: owner.actorId,
      ref: msgs[5]!.ref,
      configuredModelId: 'gemini-4-neon',
      promptText: promptBody,
      contextMessageIds: materialized.data.manifest.messageIds,
      contextSelections: materialized.data.manifest.selections,
      knowledgeRefs: materialized.data.manifest.knowledgeRefs,
      noTransfer: materialized.data.manifest.noTransfer,
    });

    const observed = host.executor.listObservedRequests();
    expect(observed).toHaveLength(1);
    expect(host.executor.realModelCalls).toBe(0);
    const req = observed[0]!;
    expect(req.contextMessageIds).toEqual(['msg-1', 'msg-2', 'msg-4', 'msg-5']);
    expect(req.contextSelections).toHaveLength(1);
    expect(req.contextSelections[0]?.range).toEqual({ kind: 'rows', from: 2, to: 4 });
    // Exact rows 2, 3, 4 present; rows 1 and 5..21 strictly absent; unselected messages 3 & 6 absent!
    expect(req.promptText).toContain('ROW_MARKER_02');
    expect(req.promptText).toContain('ROW_MARKER_03');
    expect(req.promptText).toContain('ROW_MARKER_04');
    expect(req.promptText).not.toContain('ROW_MARKER_01');
    for (let excluded = 5; excluded <= 21; excluded += 1) {
      const pad = String(excluded).padStart(2, '0');
      expect(req.promptText).not.toContain(`ROW_MARKER_${pad}`);
    }
    expect(req.promptText).not.toContain('MSG_TEXT_3');
    expect(req.promptText).not.toContain('MSG_TEXT_6');

    // Original historical message citation MUST remain 2:21 unchanged!
    const origEv = await service.getMessageEvidence(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-c13',
      targetMessageId: 'msg-2',
      revision: 'rev-2',
    });
    expect(origEv.ok).toBe(true);
    if (origEv.ok) {
      expect(origEv.data.citations[0]?.range).toEqual({ kind: 'rows', from: 2, to: 21 });
    }

    // Revoking B4 knowledge invalidates subsequent manifest resolution (fail-closed)
    knowledge.revoke('know-buycn-1', 'krev-1');
    const afterRevoke = await manifestPort.resolveContextManifest(owner, {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-c13',
      contextRevision,
    });
    expect(afterRevoke.ok).toBe(false);
    if (!afterRevoke.ok) {
      expect(afterRevoke.httpStatus).toBe(403);
    }
  });

  it('enforces noTransfer mode: allows plain-text contexts with attachmentReads === 0 and rejects attachment selections with 422', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    const msg1: ThreadMessageSnapshot = {
      ref: {
        space: PERSONAL_SPACE,
        botId: 'bot-research',
        conversationId: 'conv-nt',
        messageId: 'msg-nt-1',
        revision: 'rev-1',
      },
      role: 'user',
      authorId: owner.actorId,
      text: '只带纯文本继续分析',
      createdAt: '2026-12-31T01:00:00.000Z',
      runId: null,
      requestId: null,
      attachmentIds: ['att-nt'],
      sourceLinkKey: null,
    };
    const threads = makeFakeThreadStore([msg1]);

    const service = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: makeFakeKnowledgePort().port,
      registerTransactionalSlice: host.registerTransactionalSlice,
    });

    service.seedAttachment({
      tenantId: owner.tenantId,
      attachmentId: 'att-nt',
      space: PERSONAL_SPACE,
      conversationId: 'conv-nt',
      name: 'secret.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 512,
      contentSha256: sha256Hex('nt-secret'),
      fileRevision: 'frev-1',
      status: 'ready',
      sheets: [{ sheet: 'Sheet1', totalRows: 5 }],
      createdBy: owner.actorId,
    });

    // Rejects attachment selection under noTransfer: true with 422 and attachmentReads === 0
    const rejected = await service.stageContext(owner, {
      operationId: 'op-nt-reject',
      space: PERSONAL_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      conversationId: 'conv-nt',
      botId: 'bot-research',
      messageIds: ['msg-nt-1'],
      selections: [
        {
          attachmentId: 'att-nt',
          fileRevision: 'frev-1',
          sheet: 'Sheet1',
          range: { kind: 'rows', from: 1, to: 3 },
        },
      ],
      knowledgeRefs: [],
      noTransfer: true,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.httpStatus).toBe(422);
      expect(rejected.error.code).toBe('CAPABILITY_UNSUPPORTED');
    }
    expect(service.getTelemetry().attachmentReads).toBe(0);

    // Succeeds with plain-text only under noTransfer: true and attachmentReads === 0
    const plain = await service.stageContext(owner, {
      operationId: 'op-nt-ok',
      space: PERSONAL_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      conversationId: 'conv-nt',
      botId: 'bot-research',
      messageIds: ['msg-nt-1'],
      selections: [],
      knowledgeRefs: [],
      noTransfer: true,
    });
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    expect(plain.data.noTransfer).toBe(true);
    expect(plain.data.selections).toEqual([]);

    const mat = await service.materializeContextForExecution(owner, {
      space: PERSONAL_SPACE,
      botId: 'bot-research',
      conversationId: 'conv-nt',
      contextRevision: plain.data.contextRevision,
    });
    expect(mat.ok).toBe(true);
    if (mat.ok) {
      expect(mat.data.attachmentSlices).toEqual([]);
      expect(mat.data.selectedRowMarkers).toEqual([]);
      expect(mat.data.attachmentReadsDelta).toBe(0);
      expect(mat.data.messages.map((m) => m.ref.messageId)).toEqual(['msg-nt-1']);
    }
    expect(service.getTelemetry().attachmentReads).toBe(0);

    // Server-enforced attachmentTransferAllowed: false also guarantees attachmentReads === 0
    const lockedService = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: makeFakeKnowledgePort().port,
      attachmentTransferAllowed: false,
    });
    const serverBlocked = await lockedService.stageContext(owner, {
      operationId: 'op-nt-server-blocked',
      space: PERSONAL_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      conversationId: 'conv-nt',
      botId: 'bot-research',
      messageIds: ['msg-nt-1'],
      selections: [
        {
          attachmentId: 'att-nt',
          fileRevision: 'frev-1',
          sheet: 'Sheet1',
          range: { kind: 'rows', from: 1, to: 2 },
        },
      ],
      knowledgeRefs: [],
    });
    expect(serverBlocked.ok).toBe(false);
    if (!serverBlocked.ok) {
      expect(serverBlocked.httpStatus).toBe(422);
    }
    expect(lockedService.getTelemetry().attachmentReads).toBe(0);
  });

  it('enforces artifact source-read + target-write checks, visibility, sanitized 403/404 denied audit, and zero private chat leakage', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor();
    const member = makeActor({ actorId: 'actor-member', role: 'member' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(member, { allowedProjectIds: ['proj-buycn'] });

    const personalSourceRef: Wb30Ref = {
      space: PERSONAL_SPACE,
      botId: 'bot-research',
      conversationId: 'conv-private',
      messageId: 'msg-priv-1',
      revision: 'rev-1',
    };
    const threads = makeFakeThreadStore([
      {
        ref: personalSourceRef,
        role: 'assistant',
        authorId: 'bot-research',
        text: 'ENTIRE_PRIVATE_CHAT_BODY_SECRET_DO_NOT_CARRY',
        createdAt: '2026-12-31T01:00:00.000Z',
        runId: 'run-priv-1',
        requestId: 'req-priv-1',
        attachmentIds: ['att-unselected-private'],
        sourceLinkKey: 'link:msg-priv-1:msg-priv-0',
      },
    ]);

    let denyMode: 'none' | '403' | '404' = '403';
    const projectAccessPort: ProjectAccessPort = {
      async canWriteProject(_actor, input) {
        if (denyMode === '403') {
          return wb30Err('FORBIDDEN', `Bot "${input.botId}" is denied write access to "${input.projectId}".`);
        }
        if (denyMode === '404') {
          return wb30Err('NOT_FOUND', `Project "${input.projectId}" is not visible for writes.`);
        }
        return wb30Ok(undefined);
      },
    };

    const service = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: makeFakeKnowledgePort().port,
      projectAccessPort,
      registerTransactionalSlice: host.registerTransactionalSlice,
    });

    // 1. Unauthorized target project (not in actor's allowedProjectIds) -> 403 + denied audit
    const deniedProj = await service.createArtifact(owner, {
      operationId: 'op-art-denied-proj',
      space: PROJECT_FORBIDDEN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: personalSourceRef,
      sourceVersion: 'rev-1',
      targetProjectId: 'proj-forbidden',
      visibility: 'project_members',
      title: '越权成果',
      selectedExcerpt: 'SELECTED_EXCERPT_ONLY',
    });
    expect(deniedProj.ok).toBe(false);
    if (!deniedProj.ok) {
      expect(deniedProj.httpStatus).toBe(403);
    }
    const deniedAudits1 = await host.auditStore.listByTenant(owner.tenantId, {
      operationId: 'op-art-denied-proj',
    });
    expect(deniedAudits1).toHaveLength(1);
    expect(deniedAudits1[0]?.outcome).toBe('denied');
    expect(deniedAudits1[0]?.errorCode).toBe('FORBIDDEN');
    expect(JSON.stringify(deniedAudits1[0])).not.toContain('ENTIRE_PRIVATE_CHAT_BODY');
    expect(JSON.stringify(deniedAudits1[0])).not.toContain('SELECTED_EXCERPT_ONLY');

    // 2. B10-denied via ProjectAccessPort (403) -> 403 + rejected audit + terminal rejected op
    const deniedPolicy403 = await service.createArtifact(owner, {
      operationId: 'op-art-b10-403',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: personalSourceRef,
      sourceVersion: 'rev-1',
      targetProjectId: 'proj-buycn',
      visibility: 'project_members',
      title: '策略拒绝成果',
      selectedExcerpt: 'SELECTED_EXCERPT_ONLY',
    });
    expect(deniedPolicy403.ok).toBe(false);
    if (!deniedPolicy403.ok) {
      expect(deniedPolicy403.httpStatus).toBe(403);
    }
    const audits403 = await host.auditStore.listByTenant(owner.tenantId, {
      operationId: 'op-art-b10-403',
    });
    expect(audits403).toHaveLength(1);
    expect(audits403[0]?.outcome).toBe('rejected');
    expect(audits403[0]?.errorCode).toBe('FORBIDDEN');

    // 3. B10-denied via ProjectAccessPort (404) -> 404 + rejected audit
    denyMode = '404';
    const deniedPolicy404 = await service.createArtifact(owner, {
      operationId: 'op-art-b10-404',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: personalSourceRef,
      sourceVersion: 'rev-1',
      targetProjectId: 'proj-buycn',
      visibility: 'project_members',
      title: '不可见目标成果',
      selectedExcerpt: 'SELECTED_EXCERPT_ONLY',
    });
    expect(deniedPolicy404.ok).toBe(false);
    if (!deniedPolicy404.ok) {
      expect(deniedPolicy404.httpStatus).toBe(404);
    }
    const audits404 = await host.auditStore.listByTenant(owner.tenantId, {
      operationId: 'op-art-b10-404',
    });
    expect(audits404).toHaveLength(1);
    expect(audits404[0]?.errorCode).toBe('NOT_FOUND');

    // 4. Stale sourceVersion -> 409 REVISION_CONFLICT
    denyMode = 'none';
    const staleVer = await service.createArtifact(owner, {
      operationId: 'op-art-stale-ver',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: personalSourceRef,
      sourceVersion: 'rev-999',
      targetProjectId: 'proj-buycn',
      visibility: 'project_admins',
      title: '版本不匹配',
      selectedExcerpt: 'SELECTED_EXCERPT_ONLY',
    });
    expect(staleVer.ok).toBe(false);
    if (!staleVer.ok) {
      expect(staleVer.httpStatus).toBe(409);
      expect(staleVer.error.code).toBe('REVISION_CONFLICT');
    }

    // 5. Valid creation with project_admins visibility: stores ONLY selectedExcerpt, zero private chat/attachments
    const okArt = await service.createArtifact(owner, {
      operationId: 'op-art-ok-1',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: personalSourceRef,
      sourceVersion: 'rev-1',
      targetProjectId: 'proj-buycn',
      visibility: 'project_admins',
      title: '首批试用建议',
      selectedExcerpt: 'SELECTED_EXCERPT_ONLY',
    });
    expect(okArt.ok).toBe(true);
    if (!okArt.ok) return;

    const readOwner = await service.getArtifact(owner, {
      artifactId: okArt.data.artifactId,
      revision: okArt.data.revision,
    });
    expect(readOwner.ok).toBe(true);
    if (readOwner.ok) {
      expect(readOwner.data.selectedExcerpt).toBe('SELECTED_EXCERPT_ONLY');
      expect(JSON.stringify(readOwner.data)).not.toContain('ENTIRE_PRIVATE_CHAT_BODY');
      expect(JSON.stringify(readOwner.data)).not.toContain('att-unselected-private');
    }

    // Non-admin member cannot read project_admins artifact
    const readMember = await service.getArtifact(member, {
      artifactId: okArt.data.artifactId,
    });
    expect(readMember.ok).toBe(false);
    if (!readMember.ok) {
      expect(readMember.httpStatus).toBe(403);
    }
  });

  it('handles C05 plan batch: select 2 of 3 -> 2 distinct workItemIds & 3rd draft retained; 2nd fails then retry submits ONLY failed row -> attempts [1, 2], 1st ID stable, zero execution started', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    const sourceRef: Wb30Ref = {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-c05',
      messageId: 'msg-suggestion',
      revision: 'rev-1',
    };
    const threads = makeFakeThreadStore([
      {
        ref: sourceRef,
        role: 'assistant',
        authorId: 'bot-research',
        text: '首批试用建议草稿',
        createdAt: '2026-12-31T01:00:00.000Z',
        runId: 'run-c05',
        requestId: 'req-c05',
        attachmentIds: [],
        sourceLinkKey: 'link:msg-suggestion:msg-prompt',
      },
    ]);

    const creatorCalls: { taskId: string; attemptNumber: number; idempotencyKey: string }[] = [];
    const flakyCreator: WorkItemCreatorPort = {
      async createWorkItem(input) {
        creatorCalls.push({
          taskId: input.task.taskId,
          attemptNumber: input.attemptNumber,
          idempotencyKey: input.task.idempotencyKey,
        });
        if (input.task.taskId === 'task-list' && input.attemptNumber === 1) {
          return { ok: false, reason: '合成冲突', retryable: true };
        }
        return {
          ok: true,
          workItemId: `wi-${input.task.taskId}-stable`,
          receiptId: `rcpt-${input.task.taskId}-${input.attemptNumber}`,
          executionStarted: false,
        };
      },
    };

    const service = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: makeFakeKnowledgePort().port,
      workItemCreator: flakyCreator,
      registerTransactionalSlice: host.registerTransactionalSlice,
    });

    const art = await service.createArtifact(owner, {
      operationId: 'op-c05-art',
      space: PROJECT_BUYCN,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      source: sourceRef,
      sourceVersion: 'rev-1',
      targetProjectId: 'proj-buycn',
      visibility: 'project_members',
      title: '首批试用建议',
      selectedExcerpt: '4 家老客户和 2 家新客户',
    });
    expect(art.ok).toBe(true);
    if (!art.ok) return;

    service.seedArtifactPlan({
      tenantId: owner.tenantId,
      planId: 'plan-c05',
      artifactId: art.data.artifactId,
      artifactRevision: art.data.revision,
      sourceRef,
      initialProjectId: 'proj-buycn',
      tasks: [
        {
          taskId: 'task-dates',
          title: '核实客户可参加的日期',
          ownerId: 'assignee-ops',
          dueDate: '2026-12-31',
          scope: '汇总每家可参加的日期',
        },
        {
          taskId: 'task-list',
          title: '准备首批候选名单',
          ownerId: 'assignee-research',
          dueDate: null,
          scope: '整理候选名单',
        },
        {
          taskId: 'task-mail',
          title: '撰写客户邀请邮件',
          ownerId: null,
          dueDate: null,
          scope: '只写草稿',
        },
      ],
      initiallySelectedIds: ['task-dates', 'task-list'],
      carryIds: ['carry-summary'],
      createdBy: owner.actorId,
    });

    const fetchedPlan = await service.getArtifactPlan(owner, { artifactId: art.data.artifactId });
    expect(fetchedPlan.ok).toBe(true);
    if (!fetchedPlan.ok) return;
    expect(fetchedPlan.data.tasks).toHaveLength(3);

    // Reject undeclared carryIds (blocks smuggling private chat / unselected attachments)
    const badCarry = await service.createPlanTasks(owner, {
      operationId: 'op-c05-bad-carry',
      space: PROJECT_BUYCN,
      expectedRevision: fetchedPlan.data.planRevision,
      expectedPolicyEpoch: owner.policyEpoch,
      planId: 'plan-c05',
      planRevision: fetchedPlan.data.planRevision,
      sourceRef,
      targetProjectId: 'proj-buycn',
      carryIds: ['carry-smuggled-private-chat'],
      tasks: [
        {
          taskId: 'task-dates',
          title: '核实客户可参加的日期',
          ownerId: 'assignee-ops',
          dueDate: '2026-12-31',
          scope: '只检查工作日',
          idempotencyKey: 'idem-task-dates',
        },
      ],
    });
    expect(badCarry.ok).toBe(false);
    if (!badCarry.ok) {
      expect(badCarry.httpStatus).toBe(400);
    }

    // Batch 1: select 2 of 3 (task-dates succeeds, task-list fails on attempt 1, task-mail stays draft)
    const batch1 = await service.createPlanTasks(owner, {
      operationId: 'op-c05-batch-1',
      space: PROJECT_BUYCN,
      expectedRevision: fetchedPlan.data.planRevision,
      expectedPolicyEpoch: owner.policyEpoch,
      planId: 'plan-c05',
      planRevision: fetchedPlan.data.planRevision,
      sourceRef,
      targetProjectId: 'proj-buycn',
      carryIds: ['carry-summary'],
      tasks: [
        {
          taskId: 'task-dates',
          title: '核实客户可参加的日期',
          ownerId: 'assignee-research',
          dueDate: '2027-01-02',
          scope: '只检查工作日',
          idempotencyKey: 'idem-task-dates',
        },
        {
          taskId: 'task-list',
          title: '准备首批候选名单',
          ownerId: 'assignee-research',
          dueDate: null,
          scope: '整理候选名单',
          idempotencyKey: 'idem-task-list',
        },
      ],
    });
    expect(batch1.ok).toBe(true);
    if (!batch1.ok) return;
    expect(batch1.data.items).toHaveLength(2);
    expect(batch1.data.items[0]).toMatchObject({
      taskId: 'task-dates',
      status: 'created',
      workItemId: 'wi-task-dates-stable',
      attemptCount: 1,
    });
    expect(batch1.data.items[1]).toMatchObject({
      taskId: 'task-list',
      status: 'failed',
      workItemId: null,
      attemptCount: 1,
      reason: '合成冲突',
    });
    expect(batch1.data.retainedDraftTaskIds).toEqual(['task-mail']);

    // Batch 2 (Retry): submit ONLY the failed row with the SAME idempotencyKey
    const batch2 = await service.createPlanTasks(owner, {
      operationId: 'op-c05-batch-2',
      space: PROJECT_BUYCN,
      expectedRevision: batch1.data.planRevision,
      expectedPolicyEpoch: owner.policyEpoch,
      planId: 'plan-c05',
      planRevision: batch1.data.planRevision,
      sourceRef,
      targetProjectId: 'proj-buycn',
      carryIds: ['carry-summary'],
      tasks: [
        {
          taskId: 'task-list',
          title: '准备首批候选名单',
          ownerId: 'assignee-research',
          dueDate: null,
          scope: '整理候选名单',
          idempotencyKey: 'idem-task-list',
        },
      ],
    });
    expect(batch2.ok).toBe(true);
    if (!batch2.ok) return;
    expect(batch2.data.items).toHaveLength(1);
    expect(batch2.data.items[0]).toMatchObject({
      taskId: 'task-list',
      status: 'created',
      workItemId: 'wi-task-list-stable',
      attemptCount: 2,
    });
    expect(batch2.data.retainedDraftTaskIds).toEqual(['task-mail']);

    // Verify GET /plans/:id readback: 2 distinct IDs, attempts [1, 2], 1st ID stable, 3rd draft retained
    const planReadback = await service.getPlan(owner, 'plan-c05');
    expect(planReadback.ok).toBe(true);
    if (!planReadback.ok) return;

    const createdItems = planReadback.data.items.filter((i) => i.status === 'created');
    expect(createdItems.map((i) => i.workItemId)).toEqual([
      'wi-task-dates-stable',
      'wi-task-list-stable',
    ]);
    expect(new Set(createdItems.map((i) => i.workItemId)).size).toBe(2);
    expect(createdItems.map((i) => i.attemptCount)).toEqual([1, 2]);
    expect(planReadback.data.retainedDrafts.map((d) => d.taskId)).toEqual(['task-mail']);
    expect(planReadback.data.retainedDrafts.map((d) => d.title)).toEqual(['撰写客户邀请邮件']);

    // Creator was invoked ONLY [task-dates(1), task-list(1), task-list(2)] — task-dates never recreated!
    expect(creatorCalls).toEqual([
      { taskId: 'task-dates', attemptNumber: 1, idempotencyKey: 'idem-task-dates' },
      { taskId: 'task-list', attemptNumber: 1, idempotencyKey: 'idem-task-list' },
      { taskId: 'task-list', attemptNumber: 2, idempotencyKey: 'idem-task-list' },
    ]);
    // Zero bot execution started, zero model calls!
    expect(service.getTelemetry().executionStarts).toBe(0);
    expect(host.executor.realModelCalls).toBe(0);
    expect(host.executor.listObservedRequests()).toHaveLength(0);

    // Defensive retry re-sending already-created task keeps workItemId & attemptCount [1, 2] unchanged
    const defensiveReplay = await service.createPlanTasks(owner, {
      operationId: 'op-c05-defensive-replay',
      space: PROJECT_BUYCN,
      expectedRevision: batch2.data.planRevision,
      expectedPolicyEpoch: owner.policyEpoch,
      planId: 'plan-c05',
      planRevision: batch2.data.planRevision,
      sourceRef,
      targetProjectId: 'proj-buycn',
      carryIds: ['carry-summary'],
      tasks: [
        {
          taskId: 'task-dates',
          title: '核实客户可参加的日期',
          ownerId: 'assignee-research',
          dueDate: '2027-01-02',
          scope: '只检查工作日',
          idempotencyKey: 'idem-task-dates',
        },
      ],
    });
    expect(defensiveReplay.ok).toBe(true);
    if (defensiveReplay.ok) {
      expect(defensiveReplay.data.items[0]).toMatchObject({
        taskId: 'task-dates',
        status: 'created',
        workItemId: 'wi-task-dates-stable',
        attemptCount: 1,
      });
    }
    expect(creatorCalls).toHaveLength(3);

    // Tampered idempotencyKey on already-created task -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    const tamperedKey = await service.createPlanTasks(owner, {
      operationId: 'op-c05-tampered-key',
      space: PROJECT_BUYCN,
      expectedRevision: defensiveReplay.ok ? defensiveReplay.data.planRevision : batch2.data.planRevision,
      expectedPolicyEpoch: owner.policyEpoch,
      planId: 'plan-c05',
      planRevision: defensiveReplay.ok ? defensiveReplay.data.planRevision : batch2.data.planRevision,
      sourceRef,
      targetProjectId: 'proj-buycn',
      carryIds: ['carry-summary'],
      tasks: [
        {
          taskId: 'task-dates',
          title: '核实客户可参加的日期',
          ownerId: 'assignee-research',
          dueDate: '2027-01-02',
          scope: '只检查工作日',
          idempotencyKey: 'idem-tampered-key',
        },
      ],
    });
    expect(tamperedKey.ok).toBe(false);
    if (!tamperedKey.ok) {
      expect(tamperedKey.httpStatus).toBe(409);
      expect(tamperedKey.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }
  });

  it('rolls back domain state atomically on transaction crash and isolates personal-space attachments & contexts per actor', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor({ actorId: 'actor-owner' });
    const other = makeActor({ actorId: 'actor-other', role: 'member' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(other, { allowedProjectIds: ['proj-buycn'] });

    const personalRef: Wb30Ref = {
      space: PERSONAL_SPACE,
      botId: 'bot-research',
      conversationId: 'conv-personal',
      messageId: 'msg-p-1',
      revision: 'rev-1',
    };
    const projectRef: Wb30Ref = {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-crash',
      messageId: 'msg-c-1',
      revision: 'rev-1',
    };
    const threads = makeFakeThreadStore([
      {
        ref: personalRef,
        role: 'assistant',
        authorId: 'bot-research',
        text: 'Owner private note',
        createdAt: '2026-12-31T01:00:00.000Z',
        runId: 'run-p-1',
        requestId: 'req-p-1',
        attachmentIds: [],
        sourceLinkKey: null,
      },
      {
        ref: projectRef,
        role: 'assistant',
        authorId: 'bot-research',
        text: 'Crash test plan source',
        createdAt: '2026-12-31T01:00:00.000Z',
        runId: 'run-c-1',
        requestId: 'req-c-1',
        attachmentIds: [],
        sourceLinkKey: null,
      },
    ]);

    let crashOnSecond = true;
    const crashingCreator: WorkItemCreatorPort = {
      async createWorkItem(input) {
        if (crashOnSecond && input.task.taskId === 'task-2') {
          throw new Error('simulated_mid_batch_db_crash');
        }
        return {
          ok: true,
          workItemId: `wi-crash-${input.task.taskId}`,
          receiptId: `rcpt-crash-${input.task.taskId}`,
          executionStarted: false,
        };
      },
    };

    const service = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: makeFakeKnowledgePort().port,
      workItemCreator: crashingCreator,
      registerTransactionalSlice: host.registerTransactionalSlice,
    });

    // Personal attachment & personal context isolation across actors in the same tenant
    const pAtt = await service.createAttachment(owner, {
      operationId: 'op-p-att',
      space: PERSONAL_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      name: 'private.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 256,
      contentSha256: sha256Hex('private-file'),
      sheets: [{ sheet: 'Sheet1', totalRows: 4 }],
    });
    expect(pAtt.ok).toBe(true);
    if (!pAtt.ok) return;

    const otherReadAtt = await service.getAttachmentSelection(other, {
      attachmentId: pAtt.data.attachmentId,
      fileRevision: pAtt.data.fileRevision,
      sheet: 'Sheet1',
      range: { kind: 'rows', from: 1, to: 2 },
    });
    expect(otherReadAtt.ok).toBe(false);
    if (!otherReadAtt.ok) {
      expect(otherReadAtt.httpStatus).toBe(403);
    }

    const pCtx = await service.stageContext(owner, {
      operationId: 'op-p-ctx',
      space: PERSONAL_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      conversationId: 'conv-personal',
      botId: 'bot-research',
      messageIds: ['msg-p-1'],
      selections: [],
      knowledgeRefs: [],
    });
    expect(pCtx.ok).toBe(true);
    if (!pCtx.ok) return;

    const otherResolveCtx = await service.resolveContextManifest(other, {
      space: PERSONAL_SPACE,
      botId: 'bot-research',
      conversationId: 'conv-personal',
      contextRevision: pCtx.data.contextRevision,
    });
    expect(otherResolveCtx.ok).toBe(false);
    if (!otherResolveCtx.ok) {
      expect(otherResolveCtx.httpStatus).toBe(403);
    }

    // Mid-batch transaction crash rolls back task-1, planRevision, operation, audit, and outbox atomically
    service.seedArtifactPlan({
      tenantId: owner.tenantId,
      planId: 'plan-crash',
      planRevision: 'plan-rev-1',
      artifactId: 'art-crash',
      artifactRevision: 'art-rev-1',
      sourceRef: projectRef,
      initialProjectId: 'proj-buycn',
      tasks: [
        { taskId: 'task-1', title: 'Task 1', ownerId: null, dueDate: null, scope: 's1' },
        { taskId: 'task-2', title: 'Task 2', ownerId: null, dueDate: null, scope: 's2' },
      ],
      initiallySelectedIds: ['task-1', 'task-2'],
      carryIds: [],
      createdBy: owner.actorId,
    });

    await expect(
      service.createPlanTasks(owner, {
        operationId: 'op-plan-crash',
        space: PROJECT_BUYCN,
        expectedRevision: 'plan-rev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        planId: 'plan-crash',
        planRevision: 'plan-rev-1',
        sourceRef: projectRef,
        targetProjectId: 'proj-buycn',
        carryIds: [],
        tasks: [
          {
            taskId: 'task-1',
            title: 'Task 1',
            ownerId: null,
            dueDate: null,
            scope: 's1',
            idempotencyKey: 'idem-crash-1',
          },
          {
            taskId: 'task-2',
            title: 'Task 2',
            ownerId: null,
            dueDate: null,
            scope: 's2',
            idempotencyKey: 'idem-crash-2',
          },
        ],
      }),
    ).rejects.toThrow('simulated_mid_batch_db_crash');

    const afterCrash = await service.getPlan(owner, 'plan-crash');
    expect(afterCrash.ok).toBe(true);
    if (afterCrash.ok) {
      expect(afterCrash.data.planRevision).toBe('plan-rev-1');
      expect(afterCrash.data.items.every((i) => i.status === 'draft' && i.attemptCount === 0)).toBe(true);
    }
    const crashOp = await host.lookupOperation(owner, 'op-plan-crash');
    expect(crashOp.ok && crashOp.data.state).toBe('unknown');
    expect(await host.auditStore.listByTenant(owner.tenantId, { operationId: 'op-plan-crash' })).toHaveLength(0);
    expect(await host.outboxStore.listByOperation(owner.tenantId, 'op-plan-crash')).toHaveLength(0);
    crashOnSecond = false;
  });

  it('passes all 7 mandatory security, concurrency, isolation, revocation & restart checks on real EvidenceService stageContext & createPlanTasks', async () => {
    // 7-check matrix #1: EvidenceService.stageContext
    function createStageContextScenario(existingSnapshot?: string): Wb30SecuritySuiteScenario {
      const host = createInMemoryWb30CoreHost({ snapshot: existingSnapshot });
      const authorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-alpha',
      });
      const unauthorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-forbidden',
      });

      const ownerActor = makeActor({ tenantId: 'tenant-1', actorId: 'actor-owner', role: 'owner' });
      const secondWriterActor = makeActor({
        tenantId: 'tenant-1',
        actorId: 'actor-member',
        role: 'member',
      });
      const readOnlyActor = makeActor({
        tenantId: 'tenant-1',
        actorId: 'actor-readonly',
        role: 'readonly',
      });
      const reviewerActor = makeActor({
        tenantId: 'tenant-1',
        actorId: 'actor-reviewer',
        role: 'reviewer',
      });
      const foreignTenantActor = makeActor({
        tenantId: 'tenant-2',
        actorId: 'actor-foreign',
        role: 'owner',
      });

      if (!existingSnapshot) {
        host.grantActor(ownerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(reviewerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-alpha'] });
      }

      const threads = makeFakeThreadStore([
        {
          ref: {
            space: authorizedProjectSpace,
            botId: 'bot-1',
            conversationId: 'conv-suite',
            messageId: 'msg-initial',
            revision: 'rev-1',
          },
          role: 'user',
          authorId: ownerActor.actorId,
          text: 'initial',
          createdAt: '2026-12-31T01:00:00.000Z',
          runId: null,
          requestId: null,
          attachmentIds: [],
          sourceLinkKey: null,
        },
      ]);

      const knownMessages = new Set<string>(['msg-initial']);
      const ensureMsg = (msgId: string) => {
        if (!knownMessages.has(msgId)) {
          knownMessages.add(msgId);
          threads.addMessage({
            ref: {
              space: authorizedProjectSpace,
              botId: 'bot-1',
              conversationId: 'conv-suite',
              messageId: msgId,
              revision: 'rev-1',
            },
            role: 'user',
            authorId: ownerActor.actorId,
            text: msgId,
            createdAt: '2026-12-31T01:00:00.000Z',
            runId: null,
            requestId: null,
            attachmentIds: [],
            sourceLinkKey: null,
          });
        }
      };

      const service = createEvidenceService({
        authorize: host.authorizeActor,
        operationStore: host.operationStore,
        auditStore: host.auditStore,
        outboxStore: host.outboxStore,
        clock: host.clock,
        transactionRunner: host.transactionRunner,
        threadReadPort: {
          async getMessageByRef(actor, ref) {
            if (actor.tenantId !== ownerActor.tenantId) {
              return wb30Err('NOT_FOUND', 'Foreign tenant cannot read conversation.');
            }
            return threads.port.getMessageByRef(actor, ref);
          },
          async getMessagesByIds(actor, input) {
            if (actor.tenantId !== ownerActor.tenantId) {
              return wb30Err('NOT_FOUND', 'Foreign tenant cannot read conversation.');
            }
            return threads.port.getMessagesByIds(actor, input);
          },
        },
        knowledgeRefPort: makeFakeKnowledgePort().port,
        registerTransactionalSlice: host.registerTransactionalSlice,
      });

      let latestValue = 'initial';
      let baselineMutations = service.getTelemetry().contextMutations;

      const initDone = existingSnapshot
        ? Promise.resolve()
        : service
            .stageContext(ownerActor, {
              operationId: 'seed-initial-ctx',
              space: authorizedProjectSpace,
              expectedRevision: null,
              expectedPolicyEpoch: ownerActor.policyEpoch,
              conversationId: 'conv-suite',
              botId: 'bot-1',
              messageIds: ['msg-initial'],
              selections: [],
              knowledgeRefs: [],
            })
            .then(() => {
              baselineMutations = service.getTelemetry().contextMutations;
            });

      return {
        ownerActor,
        secondWriterActor,
        readOnlyActor,
        reviewerActor,
        foreignTenantActor,
        unauthorizedProjectSpace,
        authorizedProjectSpace,

        async write({ actor, cmd, value }) {
          await initDone;
          const msgId = `msg-${value}`;
          ensureMsg(msgId);
          const res = await service.stageContext(actor, {
            ...cmd,
            conversationId: 'conv-suite',
            botId: 'bot-1',
            messageIds: [msgId],
            selections: [],
            knowledgeRefs: [],
          });
          if (!res.ok) return res;
          if (!res.replayed) {
            latestValue = value;
          }
          return wb30Ok(
            Object.freeze({ receipt: res.data.receipt, value: latestValue }),
            res.httpStatus,
            res.replayed,
          );
        },

        async readCurrentState() {
          await initDone;
          const rev =
            service.getLatestContextRevision(
              ownerActor.tenantId,
              authorizedProjectSpace,
              'bot-1',
              'conv-suite',
            ) ?? 'none';
          return Object.freeze({ revision: rev, value: latestValue });
        },

        getMutationCount() {
          return service.getTelemetry().contextMutations - baselineMutations;
        },

        lookupOperation(actor, operationId) {
          return host.lookupOperation(actor, operationId);
        },

        revokeActor(tenantId, actorId) {
          host.revokeActor(tenantId, actorId);
        },

        async restartFromSnapshot() {
          return createStageContextScenario(host.serializeSnapshot());
        },
      };
    }

    const ctxReport = await runWb30CoreSecurityAndConcurrencySuite(
      () => createStageContextScenario(),
      { throwOnFailure: true },
    );
    expect(ctxReport.allPassed).toBe(true);
    expect(ctxReport.checks).toHaveLength(7);

    // 7-check matrix #2: EvidenceService.createPlanTasks
    function createPlanTasksScenario(existingSnapshot?: string): Wb30SecuritySuiteScenario {
      const host = createInMemoryWb30CoreHost({ snapshot: existingSnapshot });
      const authorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-alpha',
      });
      const unauthorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-forbidden',
      });

      const ownerActor = makeActor({ tenantId: 'tenant-1', actorId: 'actor-owner', role: 'owner' });
      const secondWriterActor = makeActor({
        tenantId: 'tenant-1',
        actorId: 'actor-member',
        role: 'member',
      });
      const readOnlyActor = makeActor({
        tenantId: 'tenant-1',
        actorId: 'actor-readonly',
        role: 'readonly',
      });
      const reviewerActor = makeActor({
        tenantId: 'tenant-1',
        actorId: 'actor-reviewer',
        role: 'reviewer',
      });
      const foreignTenantActor = makeActor({
        tenantId: 'tenant-2',
        actorId: 'actor-foreign',
        role: 'owner',
      });

      if (!existingSnapshot) {
        host.grantActor(ownerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(reviewerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-alpha'] });
      }

      const sourceRef: Wb30Ref = {
        space: authorizedProjectSpace,
        botId: 'bot-1',
        conversationId: 'conv-plan-suite',
        messageId: 'msg-plan-src',
        revision: 'rev-1',
      };
      const threads = makeFakeThreadStore([
        {
          ref: sourceRef,
          role: 'assistant',
          authorId: 'bot-1',
          text: 'plan source',
          createdAt: '2026-12-31T01:00:00.000Z',
          runId: 'run-1',
          requestId: 'req-1',
          attachmentIds: [],
          sourceLinkKey: null,
        },
      ]);

      const service = createEvidenceService({
        authorize: host.authorizeActor,
        operationStore: host.operationStore,
        auditStore: host.auditStore,
        outboxStore: host.outboxStore,
        clock: host.clock,
        transactionRunner: host.transactionRunner,
        threadReadPort: threads.port,
        knowledgeRefPort: makeFakeKnowledgePort().port,
        registerTransactionalSlice: host.registerTransactionalSlice,
      });

      if (!existingSnapshot) {
        service.seedArtifactPlan({
          tenantId: ownerActor.tenantId,
          planId: 'plan-suite',
          planRevision: 'plan-rev-1',
          artifactId: 'art-suite',
          artifactRevision: 'art-rev-1',
          sourceRef,
          initialProjectId: 'proj-alpha',
          tasks: [
            {
              taskId: 'task-suite-1',
              title: 'initial',
              ownerId: null,
              dueDate: null,
              scope: 'suite',
            },
          ],
          initiallySelectedIds: ['task-suite-1'],
          carryIds: ['carry-suite'],
          createdBy: ownerActor.actorId,
        });
      }

      let latestValue = 'initial';

      return {
        ownerActor,
        secondWriterActor,
        readOnlyActor,
        reviewerActor,
        foreignTenantActor,
        unauthorizedProjectSpace,
        authorizedProjectSpace,

        async write({ actor, cmd, value }) {
          const targetProjectId =
            cmd.space.kind === 'project' ? cmd.space.projectId : 'proj-alpha';
          const res = await service.createPlanTasks(actor, {
            ...cmd,
            planId: 'plan-suite',
            planRevision: cmd.expectedRevision ?? 'plan-rev-1',
            sourceRef,
            targetProjectId,
            carryIds: ['carry-suite'],
            tasks: [
              {
                taskId: 'task-suite-1',
                title: value,
                ownerId: null,
                dueDate: null,
                scope: value,
                idempotencyKey: `idem-${value}`,
              },
            ],
          });
          if (!res.ok) return res;
          if (!res.replayed) {
            latestValue = value;
          }
          return wb30Ok(
            Object.freeze({ receipt: res.data.receipt, value: latestValue }),
            res.httpStatus,
            res.replayed,
          );
        },

        async readCurrentState() {
          const plan = await service.getPlan(ownerActor, 'plan-suite');
          return Object.freeze({
            revision: plan.ok ? plan.data.planRevision : 'missing',
            value: latestValue,
          });
        },

        getMutationCount() {
          return service.getTelemetry().planMutations;
        },

        lookupOperation(actor, operationId) {
          return host.lookupOperation(actor, operationId);
        },

        revokeActor(tenantId, actorId) {
          host.revokeActor(tenantId, actorId);
        },

        async restartFromSnapshot() {
          return createPlanTasksScenario(host.serializeSnapshot());
        },
      };
    }

    const planReport = await runWb30CoreSecurityAndConcurrencySuite(
      () => createPlanTasksScenario(),
      { throwOnFailure: true },
    );
    expect(planReport.allPassed).toBe(true);
    expect(planReport.checks).toHaveLength(7);
  });

  it('registers all 12 collision-free routes, blocks prototype pollution, validates append-only schema.sql, and enforces commercial isolation', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    const ref: Wb30Ref = {
      space: PROJECT_BUYCN,
      botId: 'bot-research',
      conversationId: 'conv-http',
      messageId: 'msg-http-1',
      revision: 'rev-1',
    };
    const threads = makeFakeThreadStore([
      {
        ref,
        role: 'assistant',
        authorId: 'bot-research',
        text: 'HTTP route test message',
        createdAt: '2026-12-31T01:00:00.000Z',
        runId: 'run-http-1',
        requestId: 'req-http-1',
        attachmentIds: [],
        sourceLinkKey: 'link:msg-http-1:msg-http-0',
      },
    ]);

    const service: EvidenceService = createEvidenceService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      threadReadPort: threads.port,
      knowledgeRefPort: makeFakeKnowledgePort().port,
      registerTransactionalSlice: host.registerTransactionalSlice,
    });

    const router = new Wb30RouterRegistry();
    registerEvidenceRoutes(router, service);
    expect(router.list()).toHaveLength(12);
    for (const spec of router.list()) {
      expect(spec.slice).toBe('evidence');
      expect(spec.pattern.startsWith(`${WB30_ROUTE_PREFIX}/`)).toBe(true);
    }

    // Dispatch POST /attachments via router
    const postAttMatch = router.match('POST', `${WB30_ROUTE_PREFIX}/attachments`);
    expect(postAttMatch).not.toBeNull();
    const attRes = await postAttMatch!.spec.handler({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/attachments`,
      params: postAttMatch!.params,
      query: {},
      actor: owner,
      body: {
        operationId: 'op-route-att-1',
        space: PROJECT_BUYCN,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        conversationId: 'conv-http',
        name: 'route.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: 128,
        contentSha256: sha256Hex('route-file'),
        sheets: [{ sheet: '报名汇总', totalRows: 10 }],
      },
    });
    expect(attRes.ok).toBe(true);
    if (!attRes.ok) return;
    const attId = (attRes.data as { attachmentId: string }).attachmentId;

    // Dispatch GET /attachments/:id/selection via router
    const selPath = `${WB30_ROUTE_PREFIX}/attachments/${attId}/selection`;
    const selMatch = router.match('GET', selPath);
    expect(selMatch).not.toBeNull();
    const selRes = await selMatch!.spec.handler({
      method: 'GET',
      pathname: selPath,
      params: selMatch!.params,
      query: { fileRevision: 'frev-1', sheet: '报名汇总', range: '2:4' },
      actor: owner,
      body: undefined,
    });
    expect(selRes.ok).toBe(true);

    // Dispatch GET /messages/:mid/evidence via router
    const evPath = `${WB30_ROUTE_PREFIX}/messages/msg-http-1/evidence`;
    const evMatch = router.match('GET', evPath);
    expect(evMatch).not.toBeNull();
    const evRes = await evMatch!.spec.handler({
      method: 'GET',
      pathname: evPath,
      params: evMatch!.params,
      query: { spaceKind: 'project', projectId: 'proj-buycn', botId: 'bot-research', conversationId: 'conv-http' },
      actor: owner,
      body: undefined,
    });
    expect(evRes.ok).toBe(true);

    // Dispatch POST /contexts, POST/GET /bookmarks, POST/GET /artifacts, GET /artifacts/:id/plan, POST /plans/:id/tasks, GET /plans/:id
    const postCtx = router.match('POST', `${WB30_ROUTE_PREFIX}/contexts`)!;
    expect(
      (
        await postCtx.spec.handler({
          method: 'POST',
          pathname: `${WB30_ROUTE_PREFIX}/contexts`,
          params: {},
          query: {},
          actor: owner,
          body: {
            operationId: 'op-route-ctx-1',
            space: PROJECT_BUYCN,
            expectedRevision: null,
            expectedPolicyEpoch: owner.policyEpoch,
            conversationId: 'conv-http',
            botId: 'bot-research',
            messageIds: ['msg-http-1'],
            selections: [],
            knowledgeRefs: [],
            noTransfer: true,
          },
        })
      ).ok,
    ).toBe(true);

    const postBmk = router.match('POST', `${WB30_ROUTE_PREFIX}/bookmarks`)!;
    const bmkCreateRes = await postBmk.spec.handler({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bookmarks`,
      params: {},
      query: {},
      actor: owner,
      body: {
        operationId: 'op-route-bmk-1',
        space: PERSONAL_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        source: ref,
        targetMessageId: 'msg-http-1',
      },
    });
    expect(bmkCreateRes.ok).toBe(true);
    const createdBmkId = bmkCreateRes.ok ? (bmkCreateRes.data as { bookmarkId: string }).bookmarkId : '';

    const listBmk = router.match('GET', `${WB30_ROUTE_PREFIX}/bookmarks`)!;
    expect(
      (
        await listBmk.spec.handler({
          method: 'GET',
          pathname: `${WB30_ROUTE_PREFIX}/bookmarks`,
          params: {},
          query: {},
          actor: owner,
          body: undefined,
        })
      ).ok,
    ).toBe(true);

    const getBmk = router.match('GET', `${WB30_ROUTE_PREFIX}/bookmarks/${createdBmkId}`)!;
    expect(
      (
        await getBmk.spec.handler({
          method: 'GET',
          pathname: `${WB30_ROUTE_PREFIX}/bookmarks/${createdBmkId}`,
          params: getBmk.params,
          query: {},
          actor: owner,
          body: undefined,
        })
      ).ok,
    ).toBe(true);

    const postArt = router.match('POST', `${WB30_ROUTE_PREFIX}/artifacts`)!;
    const artCreateRes = await postArt.spec.handler({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/artifacts`,
      params: {},
      query: {},
      actor: owner,
      body: {
        operationId: 'op-route-art-1',
        space: PROJECT_BUYCN,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        source: ref,
        sourceVersion: 'rev-1',
        targetProjectId: 'proj-buycn',
        visibility: 'project_members',
        title: 'Route Artifact',
        selectedExcerpt: 'Verified excerpt',
      },
    });
    expect(artCreateRes.ok).toBe(true);
    const artId = artCreateRes.ok ? (artCreateRes.data as { artifactId: string }).artifactId : '';

    const getArt = router.match('GET', `${WB30_ROUTE_PREFIX}/artifacts/${artId}`)!;
    expect(
      (
        await getArt.spec.handler({
          method: 'GET',
          pathname: `${WB30_ROUTE_PREFIX}/artifacts/${artId}`,
          params: getArt.params,
          query: {},
          actor: owner,
          body: undefined,
        })
      ).ok,
    ).toBe(true);

    service.seedArtifactPlan({
      tenantId: owner.tenantId,
      planId: 'plan-route-1',
      artifactId: artId,
      artifactRevision: 'art-rev-1',
      sourceRef: ref,
      initialProjectId: 'proj-buycn',
      tasks: [{ taskId: 'rt-1', title: 'Route Task', ownerId: null, dueDate: null, scope: 's' }],
      initiallySelectedIds: ['rt-1'],
      carryIds: [],
      createdBy: owner.actorId,
    });

    const getArtPlan = router.match('GET', `${WB30_ROUTE_PREFIX}/artifacts/${artId}/plan`)!;
    expect(
      (
        await getArtPlan.spec.handler({
          method: 'GET',
          pathname: `${WB30_ROUTE_PREFIX}/artifacts/${artId}/plan`,
          params: getArtPlan.params,
          query: {},
          actor: owner,
          body: undefined,
        })
      ).ok,
    ).toBe(true);

    const postPlanTasks = router.match('POST', `${WB30_ROUTE_PREFIX}/plans/plan-route-1/tasks`)!;
    expect(
      (
        await postPlanTasks.spec.handler({
          method: 'POST',
          pathname: `${WB30_ROUTE_PREFIX}/plans/plan-route-1/tasks`,
          params: postPlanTasks.params,
          query: {},
          actor: owner,
          body: {
            operationId: 'op-route-plan-1',
            space: PROJECT_BUYCN,
            expectedRevision: 'plan-rev-1',
            expectedPolicyEpoch: owner.policyEpoch,
            planRevision: 'plan-rev-1',
            sourceRef: ref,
            targetProjectId: 'proj-buycn',
            carryIds: [],
            tasks: [
              {
                taskId: 'rt-1',
                title: 'Route Task',
                ownerId: null,
                dueDate: null,
                scope: 's',
                idempotencyKey: 'idem-rt-1',
              },
            ],
          },
        })
      ).ok,
    ).toBe(true);

    const getPlanRoute = router.match('GET', `${WB30_ROUTE_PREFIX}/plans/plan-route-1`)!;
    expect(
      (
        await getPlanRoute.spec.handler({
          method: 'GET',
          pathname: `${WB30_ROUTE_PREFIX}/plans/plan-route-1`,
          params: getPlanRoute.params,
          query: {},
          actor: owner,
          body: undefined,
        })
      ).ok,
    ).toBe(true);

    // Prototype pollution rejected via route handler
    const pollutedBody = JSON.parse(
      '{"operationId":"op-proto","space":{"kind":"personal"},"expectedRevision":null,"expectedPolicyEpoch":1,"__proto__":{"polluted":true}}',
    ) as unknown;
    const protoRes = await postAttMatch!.spec.handler({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/attachments`,
      params: {},
      query: {},
      actor: owner,
      body: pollutedBody,
    });
    expect(protoRes.ok).toBe(false);
    if (!protoRes.ok) {
      expect(protoRes.httpStatus).toBe(400);
      expect(protoRes.error.code).toBe('VALIDATION_ERROR');
    }

    // Static DDL audit: all 7 tables append-only IF NOT EXISTS, zero destructive DDL
    const sqlPath = path.join(EVIDENCE_SRC_DIR, 'schema.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    const strippedSql = rawSql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    for (const table of [
      'wb30_attachments',
      'wb30_evidence',
      'wb30_contexts',
      'wb30_bookmarks',
      'wb30_artifacts',
      'wb30_plans',
      'wb30_plan_tasks',
    ]) {
      expect(strippedSql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`, 'i'));
    }
    for (const forbidden of [
      /\bDROP\b/i,
      /\bTRUNCATE\b/i,
      /\bALTER\s+TABLE\b/i,
      /\bDELETE\s+FROM\b/i,
      /\bUPDATE\s+\w+\s+SET\b/i,
    ]) {
      expect(rawSql).not.toMatch(forbidden);
      expect(strippedSql).not.toMatch(forbidden);
    }

    // Commercial isolation & zero-circular-import static audit on src/wb30/evidence/**
    const tsFiles = fs
      .readdirSync(EVIDENCE_SRC_DIR)
      .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
    expect(tsFiles.length).toBeGreaterThanOrEqual(4);
    for (const file of tsFiles) {
      const content = fs.readFileSync(path.join(EVIDENCE_SRC_DIR, file), 'utf8');
      expect(content, `${file} must not import features/**`).not.toMatch(/from\s+['"][^'"]*features\//);
      expect(content, `${file} must not import app/**`).not.toMatch(/from\s+['"][^'"]*app\//);
      expect(content, `${file} must not import sibling slices directly`).not.toMatch(
        /from\s+['"]\.\.\/(thread|home|directory|role|access|model|knowledge)\//,
      );
    }
  });
});
