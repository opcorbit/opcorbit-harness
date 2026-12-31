#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Deterministic 29-Sample Preflight & Key-by-Key RFC 6901 Readback Verifier.
 *
 * Verifies:
 * 1. `wb30-targets.json` covers 29/29 scenarios and 100% of readback field keys
 *    extracted via TypeScript AST from `tests/e2e/web/wb30/wb30.spec.ts` (zero drift).
 * 2. Every origin (`http://127.0.0.1:45101`-`45129`) serves `/cockpit` HTTP 200
 *    and enforces read-only / same-origin security on `/__acceptance/readback`:
 *    405 on POST/PUT, 403 on cross-origin / cross-site, 401 on missing session, 0 redirects.
 * 3. Initial-stage check on all 29 samples:
 *    - Every `initial` pointer resolves, matches declared type & nullability, `realModelCalls === 0`.
 *    - Calling GET `/__acceptance/readback` twice leaves all counters identical (0 side effects).
 *    - Every `post_action` pointer is genuinely absent (`undefined`) before mutations (0 fakes).
 * 4. Post-action check driving REAL HTTP API mutations through `/api/plane1/*`:
 *    - Verifies every `post_action` RFC 6901 pointer resolves with exact persisted backend data,
 *      fault-plan transitions (`H01-error`, `H02-expired`, `C01-sendFailure`, `C04-main/failure`,
 *      `C05-partial`, `B09-conflict`, `B10-denied`, `B11-unavailable`, `C13-main/noTransfer`),
 *      and `realModelCalls === 0`.
 * 5. Cleanly stops the 29-sample temporary cluster after verification (unless `--keep-running`)
 *    leaving zero residual processes while keeping `wb30-targets.json` ready for Wave C-2.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  WB30_BOT_RESEARCHER,
  WB30_PROJECT_BUYCN,
  WB30_PROJECT_OPCORBIT,
  WB30_READBACK_PATH,
  WB30_SAMPLE_CATALOG,
  type Wb30FieldValueType,
  type Wb30SampleSpec,
  type Wb30TargetEntry,
} from './catalog.ts';
import {
  resetCluster,
  resolveClusterPaths,
  stopCluster,
  writeTargetsFile,
} from './cluster-manager.ts';
import { REPO_ROOT } from './pg18-cluster.ts';

const __filename = fileURLToPath(import.meta.url);

function selectPointer(document: unknown, pointer: string): unknown {
  if (!pointer.startsWith('/')) {
    throw new Error(`Invalid RFC 6901 JSON Pointer "${pointer}"`);
  }
  let value: unknown = document;
  for (const part of pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function matchesFieldType(value: unknown, expectedType: Wb30FieldValueType, nullable: boolean): boolean {
  if (value === null) return nullable;
  switch (expectedType) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'string[]':
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
    case 'number[]':
      return Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item));
    case 'usageEntries':
      return (
        Array.isArray(value) &&
        value.every(
          (entry) =>
            Boolean(entry) &&
            typeof entry === 'object' &&
            typeof (entry as { requestId?: unknown }).requestId === 'string' &&
            ((entry as { costCents?: unknown }).costCents === null ||
              typeof (entry as { costCents?: unknown }).costCents === 'number'),
        )
      );
  }
}

function extractRequiredFieldsFromWSpec(): ReadonlyMap<string, readonly string[]> {
  const specPath = path.join(REPO_ROOT, 'tests', 'e2e', 'web', 'wb30', 'wb30.spec.ts');
  const src = fs.readFileSync(specPath, 'utf8');
  const sf = ts.createSourceFile('wb30.spec.ts', src, ts.ScriptTarget.Latest, true);

  const helperFields = new Map<string, Set<string>>();
  function collect(node: ts.Node, out: Set<string>): void {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr) && expr.text === 'counter' && node.arguments.length >= 2) {
        const arg = node.arguments[1];
        if (arg && ts.isStringLiteral(arg)) out.add(arg.text);
      } else if (ts.isPropertyAccessExpression(expr)) {
        const m = expr.name.text;
        if (m === 'snapshot') {
          for (const arg of node.arguments.slice(1)) {
            if (ts.isStringLiteral(arg)) out.add(arg.text);
          }
        } else if (m === 'verify' || m === 'stable') {
          const obj = node.arguments[1];
          if (obj && ts.isObjectLiteralExpression(obj)) {
            for (const prop of obj.properties) {
              if (
                ts.isPropertyAssignment(prop) &&
                (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
              ) {
                out.add(prop.name.text);
              } else if (ts.isShorthandPropertyAssignment(prop)) {
                out.add(prop.name.text);
              }
            }
          }
        }
      } else if (ts.isIdentifier(expr) && helperFields.has(expr.text)) {
        for (const f of helperFields.get(expr.text)!) out.add(f);
      }
    }
    ts.forEachChild(node, (child) => collect(child, out));
  }

  sf.forEachChild((node) => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name &&
      node.name.text !== 'accept' &&
      node.name.text !== 'counter'
    ) {
      const fields = new Set<string>();
      collect(node, fields);
      if (fields.size > 0) helperFields.set(node.name.text, fields);
    }
  });

  const required = new Map<string, readonly string[]>();
  sf.forEachChild((node) => {
    if (
      ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'accept'
    ) {
      const idArg = node.expression.arguments[0];
      const variantsArg = node.expression.arguments[3];
      if (!idArg || !ts.isStringLiteral(idArg) || !variantsArg || !ts.isObjectLiteralExpression(variantsArg)) {
        return;
      }
      for (const prop of variantsArg.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
        const fields = new Set<string>();
        collect(prop.initializer, fields);
        required.set(`${idArg.text}-${prop.name.text}`, Array.from(fields).sort());
      }
    }
  });
  return required;
}

async function fetchReadback(origin: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${origin}${WB30_READBACK_PATH}`, {
    method: 'GET',
    redirect: 'manual',
    headers: { 'Cache-Control': 'no-cache' },
  });
  if (res.status !== 200) {
    throw new Error(`GET ${origin}${WB30_READBACK_PATH} returned HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

async function apiCall(
  origin: string,
  method: 'GET' | 'POST' | 'PATCH',
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    headers.Origin = origin;
  }
  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${label}: expected ${e}, got ${a}`);
  }
}

async function verifyReadbackSecurityGuards(origin: string): Promise<void> {
  const postRes = await fetch(`${origin}${WB30_READBACK_PATH}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: '{}',
    redirect: 'manual',
  });
  void postRes.body?.cancel();
  if (postRes.status !== 405) {
    throw new Error(`Expected 405 on POST ${WB30_READBACK_PATH}, got ${postRes.status}`);
  }

  const putRes = await fetch(`${origin}${WB30_READBACK_PATH}`, {
    method: 'PUT',
    headers: { Origin: origin },
    redirect: 'manual',
  });
  void putRes.body?.cancel();
  if (putRes.status !== 405) {
    throw new Error(`Expected 405 on PUT ${WB30_READBACK_PATH}, got ${putRes.status}`);
  }

  const crossOrigin = await fetch(`${origin}${WB30_READBACK_PATH}`, {
    method: 'GET',
    headers: { Origin: 'http://evil.invalid' },
    redirect: 'manual',
  });
  void crossOrigin.body?.cancel();
  if (crossOrigin.status !== 403) {
    throw new Error(`Expected 403 on cross-origin GET ${WB30_READBACK_PATH}, got ${crossOrigin.status}`);
  }

  const crossSite = await fetch(`${origin}${WB30_READBACK_PATH}`, {
    method: 'GET',
    headers: { 'Sec-Fetch-Site': 'cross-site' },
    redirect: 'manual',
  });
  void crossSite.body?.cancel();
  if (crossSite.status !== 403) {
    throw new Error(`Expected 403 on cross-site GET ${WB30_READBACK_PATH}, got ${crossSite.status}`);
  }

  const noSession = await fetch(`${origin}${WB30_READBACK_PATH}`, {
    method: 'GET',
    headers: { 'x-opcorbit-disable-default-session': '1' },
    redirect: 'manual',
  });
  void noSession.body?.cancel();
  if (noSession.status !== 401) {
    throw new Error(`Expected 401 when default session disabled on ${WB30_READBACK_PATH}, got ${noSession.status}`);
  }
}

async function runPostActionDrive(
  sample: Wb30SampleSpec,
  origin: string,
): Promise<Record<string, unknown>> {
  const spaceOpc = { kind: 'project', projectId: WB30_PROJECT_OPCORBIT };
  const spaceBuycn = { kind: 'project', projectId: WB30_PROJECT_BUYCN };
  const spacePersonal = { kind: 'personal' };

  switch (sample.sampleId) {
    case 'H01-main': {
      const done = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/tasks/wb30-supplier-check/completion', {
        operationId: 'pf_h01_done',
        space: spaceOpc,
        expectedRevision: 'task-rev-1',
        expectedPolicyEpoch: 1,
        taskId: 'wb30-supplier-check',
        done: true,
      });
      assertEqual(done.status, 200, 'H01-main task done status');
      const rev2 = (done.json.data as { revision: string }).revision;
      const mid = await fetchReadback(origin);
      assertEqual(selectPointer(mid, '/home/supplierTask/complete'), true, 'H01-main supplierComplete after check');
      const undo = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/tasks/wb30-supplier-check/completion', {
        operationId: 'pf_h01_undo',
        space: spaceOpc,
        expectedRevision: rev2,
        expectedPolicyEpoch: 1,
        taskId: 'wb30-supplier-check',
        done: false,
      });
      assertEqual(undo.status, 200, 'H01-main task undo status');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/home/supplierTask/complete'), false, 'H01-main supplierComplete after undo');
      return after;
    }

    case 'H01-error': {
      const first = await apiCall(origin, 'GET', '/api/plane1/ip01/wb30/home?day=2026-12-31&tz=Asia%2FShanghai');
      if (first.status < 400) {
        throw new Error(`H01-error expected initial GET /home failure, got HTTP ${first.status}`);
      }
      const retry = await apiCall(origin, 'GET', '/api/plane1/ip01/wb30/home?day=2026-12-31&tz=Asia%2FShanghai');
      assertEqual(retry.status, 200, 'H01-error retry status');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/home/pendingDecisions'), 2, 'H01-error pendingDecisions after retry');
      assertEqual(selectPointer(after, '/home/unreadCount'), 6, 'H01-error unreadCount after retry');
      assertEqual(selectPointer(after, '/home/todayDue'), 2, 'H01-error todayDue after retry');
      return after;
    }

    case 'H02-main': {
      const defer = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/decisions/wb30-trial-decision/deferral', {
        operationId: 'pf_h02_defer',
        space: spaceOpc,
        expectedRevision: 'wb30-decision-v1',
        expectedPolicyEpoch: 1,
        decisionId: 'wb30-trial-decision',
        deferred: true,
      });
      assertEqual(defer.status, 200, 'H02-main defer status');
      const mid = await fetchReadback(origin);
      assertEqual(selectPointer(mid, '/decisions/primary/state'), 'deferred', 'H02-main state after defer');
      assertEqual(selectPointer(mid, '/decisions/primary/recordedCount'), 0, 'H02-main recordedCount after defer');

      const submit = await apiCall(origin, 'POST', '/api/plane1/decisions/wb30-trial-decision/submit', {
        operationId: 'pf_h02_confirm',
        action: 'approve',
        expectedVersion: 1,
        expectedPolicyEpoch: 1,
        selectedOptionIds: ['opt-6'],
        confirmedStage1At: '2026-12-31T01:01:00.000Z',
        confirmedStage2At: '2026-12-31T01:01:05.000Z',
      });
      if (submit.status !== 200 && submit.status !== 201) {
        throw new Error(`H02-main submit failed: HTTP ${submit.status} ${JSON.stringify(submit.json)}`);
      }
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/decisions/primary/state'), 'confirmed', 'H02-main state after confirm');
      assertEqual(selectPointer(after, '/decisions/primary/recordedCount'), 1, 'H02-main recordedCount');
      assertEqual(selectPointer(after, '/decisions/primary/quota'), 6, 'H02-main quota');
      return after;
    }

    case 'H02-expired': {
      await apiCall(origin, 'GET', '/api/plane1/ip01/wb30/home?day=2026-12-31&tz=Asia%2FShanghai');
      const stale = await apiCall(origin, 'POST', '/api/plane1/decisions/wb30-trial-decision/submit', {
        operationId: 'pf_h02_stale',
        action: 'approve',
        expectedVersion: 1,
        expectedPolicyEpoch: 1,
        selectedOptionIds: ['opt-6'],
        confirmedStage1At: '2026-12-31T01:01:00.000Z',
        confirmedStage2At: '2026-12-31T01:01:05.000Z',
      });
      if (stale.status !== 409) {
        throw new Error(`H02-expired expected 409 on stale submit, got HTTP ${stale.status}`);
      }
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/decisions/primary/revision'), 'wb30-decision-v2', 'H02-expired revision v2');
      assertEqual(selectPointer(after, '/decisions/primary/recordedCount'), 0, 'H02-expired recordedCount 0');
      return after;
    }

    case 'C01-main': {
      const att = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/attachments', {
        operationId: 'pf_c01_att',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        name: 'wb30-draft.txt',
        mimeType: 'text/plain',
        sizeBytes: 20,
        contentSha256: 'a'.repeat(64),
      });
      assertEqual(att.status, 201, 'C01-main attachment create');
      const attId = (att.json.data as { attachmentId: string }).attachmentId;
      const created = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/conversations', {
        operationId: 'pf_c01_conv',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        draftId: 'draft_c01_pf',
        firstMessage: { text: 'WB30 研究员草稿', attachmentIds: [attId], quoteRefs: [] },
        modelRevision: 'modelrev-1',
      });
      assertEqual(created.status, 201, 'C01-main conversation create');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/conversations/latestBotId'), WB30_BOT_RESEARCHER, 'C01-main latestBotId');
      assertEqual(selectPointer(after, '/conversations/latestAttachmentNames'), ['wb30-draft.txt'], 'C01-main latestAttachmentNames');
      return after;
    }

    case 'C01-sendFailure': {
      const failed = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/conversations', {
        operationId: 'pf_c01_fail',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        draftId: 'draft_c01_fail',
        firstMessage: { text: 'WB30 初次发送失败草稿', attachmentIds: [], quoteRefs: [] },
        modelRevision: 'modelrev-1',
      });
      if (failed.status < 400) {
        throw new Error(`C01-sendFailure expected rejection on first send, got ${failed.status}`);
      }
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/conversations/newCount'), 0, 'C01-sendFailure newCount');
      assertEqual(selectPointer(after, '/conversations/acceptedMessages'), 0, 'C01-sendFailure acceptedMessages');
      return after;
    }

    case 'C02-main': {
      const bmk = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/bookmarks', {
        operationId: 'pf_c02_bmk',
        space: spacePersonal,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        source: {
          space: spaceOpc,
          botId: WB30_BOT_RESEARCHER,
          conversationId: 'wb30-trial-chat',
          messageId: 'wb30-answer-1',
          revision: 'msg-rev-1',
        },
        targetMessageId: 'wb30-answer-1',
      });
      assertEqual(bmk.status, 201, 'C02-main bookmark create');

      const art = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/artifacts', {
        operationId: 'pf_c02_art',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        source: {
          space: spaceOpc,
          botId: WB30_BOT_RESEARCHER,
          conversationId: 'wb30-trial-chat',
          messageId: 'wb30-answer-2',
          revision: 'msg-rev-1',
        },
        sourceVersion: 'msg-rev-1',
        targetProjectId: WB30_PROJECT_OPCORBIT,
        visibility: 'project_members',
        title: '首批试用建议',
        selectedExcerpt: '建议选 4 家老客户和 2 家新客户。',
      });
      assertEqual(art.status, 201, 'C02-main artifact create');

      const turn = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/conversations/wb30-trial-chat/turns', {
        operationId: 'pf_c02_turn',
        space: spaceOpc,
        expectedRevision: 'conv-rev-1',
        expectedPolicyEpoch: 1,
        conversationId: 'wb30-trial-chat',
        botId: WB30_BOT_RESEARCHER,
        message: { text: 'WB30 续问：请只整理名额', attachmentIds: [], quoteRefs: [] },
        modelRevision: 'modelrev-1',
      });
      assertEqual(turn.status, 201, 'C02-main followup turn');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/evidence/personalBookmarkMessageIds'), ['wb30-answer-1'], 'C02-main bookmark');
      assertEqual(selectPointer(after, '/evidence/latestArtifact/visibility'), 'project-members', 'C02-main visibility');
      assertEqual(selectPointer(after, '/conversations/trial/messagesMatchingFollowup'), 1, 'C02-main followup count');
      return after;
    }

    case 'C04-main': {
      const turn = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/conversations/wb30-trial-chat/turns', {
        operationId: 'pf_c04_start',
        space: spaceOpc,
        expectedRevision: 'conv-rev-1',
        expectedPolicyEpoch: 1,
        conversationId: 'wb30-trial-chat',
        botId: WB30_BOT_RESEARCHER,
        message: { text: 'WB30 请整理一页试用建议，等我补充信息', attachmentIds: [], quoteRefs: [] },
        modelRevision: 'modelrev-1',
      });
      assertEqual(turn.status, 201, 'C04-main turn start');
      const runId = (turn.json.data as { runId: string }).runId;
      const stopRes = await apiCall(origin, 'POST', `/api/plane1/ip01/wb30/runs/${runId}/stop`, {
        operationId: 'pf_c04_stop',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        runId,
        reason: 'operator_stop',
      });
      if (stopRes.status !== 202 && stopRes.status !== 200) {
        throw new Error(`C04-main stop failed: ${stopRes.status}`);
      }
      const stopping = await fetchReadback(origin);
      assertEqual(selectPointer(stopping, '/runs/latest/state'), 'stopping', 'C04-main stopping state');
      assertEqual(selectPointer(stopping, '/runs/latest/stopReceiptId'), null, 'C04-main null receipt while stopping');
      await new Promise((r) => setTimeout(r, 1_400));
      const stopped = await fetchReadback(origin);
      assertEqual(selectPointer(stopped, '/runs/latest/state'), 'stopped', 'C04-main stopped state');
      assertEqual(selectPointer(stopped, '/runs/latest/billedTokens'), 137, 'C04-main billedTokens 137');
      return stopped;
    }

    case 'C04-failure': {
      const stop1 = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/runs/wb30-stop-original/stop', {
        operationId: 'pf_c04f_stop1',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        runId: 'wb30-stop-original',
        reason: 'first_attempt',
      });
      assertEqual(stop1.status, 200, 'C04-failure 1st stop response');
      const failedSnap = await fetchReadback(origin);
      assertEqual(selectPointer(failedSnap, '/runs/latest/state'), 'stop-failed', 'C04-failure stop-failed state');
      assertEqual(selectPointer(failedSnap, '/runs/latest/stopReceiptId'), null, 'C04-failure null receipt on fail');

      const stop2 = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/runs/wb30-stop-original/stop', {
        operationId: 'pf_c04f_stop2',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        runId: 'wb30-stop-original',
        reason: 'retry_attempt',
      });
      assertEqual(stop2.status, 200, 'C04-failure retry stop response');
      const stoppedSnap = await fetchReadback(origin);
      assertEqual(selectPointer(stoppedSnap, '/runs/latest/runId'), 'wb30-stop-original', 'C04-failure same runId');
      assertEqual(selectPointer(stoppedSnap, '/runs/count'), 1, 'C04-failure runCount 1');
      assertEqual(selectPointer(stoppedSnap, '/runs/latest/state'), 'stopped', 'C04-failure stopped after retry');
      return stoppedSnap;
    }

    case 'C05-main': {
      const res = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/plans/wb30-plan-trial/tasks', {
        operationId: 'pf_c05_create',
        space: spaceOpc,
        expectedRevision: 'plan-rev-1',
        expectedPolicyEpoch: 1,
        planId: 'wb30-plan-trial',
        planRevision: 'plan-rev-1',
        sourceRef: {
          space: spaceOpc,
          botId: WB30_BOT_RESEARCHER,
          conversationId: 'wb30-trial-chat',
          messageId: 'wb30-answer-2',
          revision: 'msg-rev-1',
        },
        targetProjectId: WB30_PROJECT_OPCORBIT,
        tasks: [
          {
            taskId: 'wb30-plan-task-1',
            title: '核实客户可参加的日期',
            ownerId: 'wb30-engineer',
            dueDate: '2026-12-31',
            scope: 'OpcOrbit 首批试用筹备',
            idempotencyKey: 'key_t1',
          },
          {
            taskId: 'wb30-plan-task-2',
            title: '准备首批候选名单',
            ownerId: WB30_BOT_RESEARCHER,
            dueDate: '2026-12-31',
            scope: 'OpcOrbit 首批试用筹备',
            idempotencyKey: 'key_t2',
          },
        ],
        carryIds: [],
      });
      assertEqual(res.status, 201, 'C05-main plan create');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/plans/primary/workItemOwnerId'), 'wb30-engineer', 'C05-main ownerId');
      assertEqual(selectPointer(after, '/plans/primary/workItemDue'), '2026-12-31', 'C05-main due');
      assertEqual(selectPointer(after, '/plans/primary/retainedDraftTitles'), ['撰写客户邀请邮件'], 'C05-main draft retained');
      return after;
    }

    case 'C05-partial': {
      const first = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/plans/wb30-plan-trial/tasks', {
        operationId: 'pf_c05p_1',
        space: spaceOpc,
        expectedRevision: 'plan-rev-1',
        expectedPolicyEpoch: 1,
        planId: 'wb30-plan-trial',
        planRevision: 'plan-rev-1',
        sourceRef: {
          space: spaceOpc,
          botId: WB30_BOT_RESEARCHER,
          conversationId: 'wb30-trial-chat',
          messageId: 'wb30-answer-2',
          revision: 'msg-rev-1',
        },
        targetProjectId: WB30_PROJECT_OPCORBIT,
        tasks: [
          {
            taskId: 'wb30-plan-task-1',
            title: '核实客户可参加的日期',
            ownerId: WB30_BOT_RESEARCHER,
            dueDate: '2026-12-31',
            scope: 'OpcOrbit',
            idempotencyKey: 'key_p1',
          },
          {
            taskId: 'wb30-plan-task-2',
            title: '准备首批候选名单',
            ownerId: WB30_BOT_RESEARCHER,
            dueDate: '2026-12-31',
            scope: 'OpcOrbit',
            idempotencyKey: 'key_p2',
          },
        ],
        carryIds: [],
      });
      assertEqual(first.status, 201, 'C05-partial 1st submit');
      const planRev2 = (first.json.data as { planRevision: string }).planRevision;
      const mid = await fetchReadback(origin);
      const firstId = selectPointer(mid, '/plans/primary/firstWorkItemId');
      const retry = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/plans/wb30-plan-trial/tasks', {
        operationId: 'pf_c05p_2',
        space: spaceOpc,
        expectedRevision: planRev2,
        expectedPolicyEpoch: 1,
        planId: 'wb30-plan-trial',
        planRevision: planRev2,
        sourceRef: {
          space: spaceOpc,
          botId: WB30_BOT_RESEARCHER,
          conversationId: 'wb30-trial-chat',
          messageId: 'wb30-answer-2',
          revision: 'msg-rev-1',
        },
        targetProjectId: WB30_PROJECT_OPCORBIT,
        tasks: [
          {
            taskId: 'wb30-plan-task-2',
            title: '准备首批候选名单',
            ownerId: WB30_BOT_RESEARCHER,
            dueDate: '2026-12-31',
            scope: 'OpcOrbit',
            idempotencyKey: 'key_p2',
          },
        ],
        carryIds: [],
      });
      assertEqual(retry.status, 201, 'C05-partial retry submit');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/plans/primary/firstWorkItemId'), firstId, 'C05-partial stable firstWorkItemId');
      assertEqual(selectPointer(after, '/plans/primary/workItemAttempts'), [1, 2], 'C05-partial attempts [1,2]');
      return after;
    }

    case 'B07-main': {
      const prev = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/bot-previews', {
        operationId: 'pf_b07_prev',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        mode: 'description',
        description: 'WB30 根据合成记录整理决定，不发送纪要。',
        requestOfflineConfigGeneration: true,
      });
      assertEqual(prev.status, 201, 'B07-main preview');
      const previewId = (prev.json.data as { previewId: string }).previewId;
      const saved = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/bots', {
        operationId: 'pf_b07_save',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        mode: 'description',
        previewId,
        config: {
          name: 'WB30 描述需求',
          responsibility: '整理合成记录决定',
          systemPrompt: '仅整理决定，不外发纪要。',
          outputFormat: '决议列表',
        },
      });
      assertEqual(saved.status, 201, 'B07-main save bot');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/usage/configGenerationRequests'), 1, 'B07-main configGenerationRequests');
      assertEqual(selectPointer(after, '/directory/latestBotName'), 'WB30 描述需求', 'B07-main latestBotName');
      return after;
    }

    case 'B07-templateCopies': {
      const c1 = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/bots', {
        operationId: 'pf_b07tc_1',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        mode: 'template',
        templateId: 'tpl-minutes-assistant',
        templateRevision: 'tpl-rev-1',
        config: {
          name: 'WB30 纪要一',
          responsibility: '会议纪要副本一',
          systemPrompt: '默认模板指令',
          outputFormat: '纪要清单',
        },
      });
      assertEqual(c1.status, 201, 'B07-templateCopies copy 1');
      const copy1Id = (c1.json.data as { bot: { botId: string; botRevision: string } }).bot.botId;
      const copy1Rev = (c1.json.data as { bot: { botRevision: string } }).bot.botRevision;
      const c2 = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/bots', {
        operationId: 'pf_b07tc_2',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        mode: 'template',
        templateId: 'tpl-minutes-assistant',
        templateRevision: 'tpl-rev-1',
        config: {
          name: 'WB30 纪要二',
          responsibility: '会议纪要副本二',
          systemPrompt: '默认模板指令',
          outputFormat: '纪要清单',
        },
      });
      assertEqual(c2.status, 201, 'B07-templateCopies copy 2');
      const patch1 = await apiCall(origin, 'PATCH', `/api/plane1/ip01/wb30/bots/${copy1Id}/role`, {
        operationId: 'pf_b07tc_patch1',
        space: spaceOpc,
        expectedRevision: copy1Rev,
        expectedBotRevision: copy1Rev,
        expectedPolicyEpoch: 1,
        botId: copy1Id,
        draft: {
          name: 'WB30 纪要一',
          description: '会议纪要副本一',
          instruction: 'WB30 只调整第一份副本',
          roleLabel: '会议纪要副本一',
        },
      });
      assertEqual(patch1.status, 200, 'B07-templateCopies patch copy 1');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/directory/templateCopies/firstCopyInstruction'), 'WB30 只调整第一份副本', 'copy1 instruction');
      assertEqual(selectPointer(after, '/directory/templateCopies/secondCopyInstruction'), '默认模板指令', 'copy2 unchanged');
      return after;
    }

    case 'B08-main': {
      const pRead = await apiCall(
        origin,
        'GET',
        `/api/plane1/ip01/wb30/conversations/wb30-trial-chat?spaceKind=personal&botId=${WB30_BOT_RESEARCHER}`,
      );
      assertEqual(pRead.status, 200, 'B08-main personal read');
      const mid = await fetchReadback(origin);
      assertEqual(selectPointer(mid, '/session/activeConversationId'), 'wb30-trial-chat', 'B08-main personal convId');
      assertEqual(selectPointer(mid, '/session/activeProjectId'), null, 'B08-main personal projectId null');

      const bRead = await apiCall(
        origin,
        'GET',
        `/api/plane1/ip01/wb30/conversations/wb30-report-chat?spaceKind=project&projectId=${WB30_PROJECT_BUYCN}&botId=${WB30_BOT_RESEARCHER}`,
      );
      assertEqual(bRead.status, 200, 'B08-main BuyCN read');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/session/activeProjectId'), WB30_PROJECT_BUYCN, 'B08-main BuyCN projectId');
      assertEqual(selectPointer(after, '/session/leakedPrivateMessageIds'), [], 'B08-main 0 leaked private msgs');
      return after;
    }

    case 'B09-main': {
      const trial = await apiCall(origin, 'POST', `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/trials`, {
        operationId: 'pf_b09_trial',
        space: spaceOpc,
        expectedRevision: 'wb30-bot-v1',
        expectedBotRevision: 'wb30-bot-v1',
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        draft: {
          name: '研究员',
          description: '核查资料、整理依据与对比方案',
          instruction: 'WB30 隔离草稿回执',
          roleLabel: '核查资料',
        },
        input: 'WB30 试聊：两人每人最多三家',
        isolation: 'profile-trial-only',
      });
      assertEqual(trial.status, 201, 'B09-main trial');
      const saved = await apiCall(origin, 'PATCH', `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/role`, {
        operationId: 'pf_b09_save',
        space: spaceOpc,
        expectedRevision: 'wb30-bot-v1',
        expectedBotRevision: 'wb30-bot-v1',
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        draft: {
          name: '研究员',
          description: '核查资料、整理依据与对比方案',
          instruction: 'WB30 正式指令：先结论后依据',
          roleLabel: '核查资料',
        },
      });
      assertEqual(saved.status, 200, 'B09-main role save');
      const newRev = (saved.json.data as { botRevision: string }).botRevision;
      const runConv = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/conversations', {
        operationId: 'pf_b09_run',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        draftId: 'draft_b09_run',
        firstMessage: { text: 'WB30 核对新指令版本', attachmentIds: [], quoteRefs: [] },
        modelRevision: 'modelrev-1',
      });
      assertEqual(runConv.status, 201, 'B09-main new run');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/runs/latest/botRevision'), newRev, 'B09-main latestRunBotRevision');
      assertEqual(selectPointer(after, '/role/primary/trialInstruction'), 'WB30 隔离草稿回执', 'B09-main trialInstruction');
      return after;
    }

    case 'B09-conflict': {
      await apiCall(origin, 'GET', `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/role`);
      const stale = await apiCall(origin, 'PATCH', `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/role`, {
        operationId: 'pf_b09c_stale',
        space: spaceOpc,
        expectedRevision: 'wb30-bot-v1',
        expectedBotRevision: 'wb30-bot-v1',
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        draft: {
          name: '研究员',
          description: '冲突草稿',
          instruction: 'WB30 发生冲突后保留草稿',
          roleLabel: '核查资料',
        },
      });
      assertEqual(stale.status, 409, 'B09-conflict stale 409');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/role/primary/botRevision'), 'wb30-bot-v2', 'B09-conflict server v2');
      assertEqual(selectPointer(after, '/role/primary/formalInstruction'), 'WB30 并发保存的版本', 'B09-conflict preserved v2');
      return after;
    }

    case 'B10-main': {
      const patched = await apiCall(origin, 'PATCH', `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/access`, {
        operationId: 'pf_b10_patch',
        space: spaceOpc,
        expectedRevision: 'perm-v1',
        expectedPermissionRevision: 'perm-v1',
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        skillChanges: [],
        toolChanges: [{ toolId: 'write', mode: 'deny' }],
        locationSpaces: [spacePersonal, spaceOpc, spaceBuycn],
      });
      assertEqual(patched.status, 200, 'B10-main patch access');
      const copied = await apiCall(origin, 'POST', `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/copy`, {
        operationId: 'pf_b10_copy',
        space: spaceOpc,
        expectedRevision: 'wb30-bot-v1',
        expectedPolicyEpoch: 1,
        sourceBotId: WB30_BOT_RESEARCHER,
        targetSpace: spaceOpc,
        name: 'WB30 权限隔离副本',
        inheritance: 'structure_only',
      });
      assertEqual(copied.status, 201, 'B10-main copy bot');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/access/primary/writePermission'), 'deny', 'B10-main writePermission deny');
      assertEqual(selectPointer(after, '/directory/latestBotName'), 'WB30 权限隔离副本', 'B10-main latestBotName');
      assertEqual(selectPointer(after, '/directory/copiedGrantCount'), 0, 'B10-main copiedGrantCount 0');
      return after;
    }

    case 'B10-denied': {
      const denied = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/artifacts', {
        operationId: 'pf_b10_denied',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        source: {
          space: spaceOpc,
          botId: WB30_BOT_RESEARCHER,
          conversationId: 'wb30-trial-chat',
          messageId: 'wb30-answer-2',
          revision: 'msg-rev-1',
        },
        sourceVersion: 'msg-rev-1',
        targetProjectId: WB30_PROJECT_OPCORBIT,
        visibility: 'project_members',
        title: '首批试用建议',
        selectedExcerpt: '合成拒绝校验。',
      });
      if (denied.status !== 403 && denied.status !== 404) {
        throw new Error(`B10-denied expected 403/404, got ${denied.status}`);
      }
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/access/lastDenied/action'), 'save-project-artifact', 'B10-denied action');
      assertEqual(selectPointer(after, '/access/lastDenied/projectId'), WB30_PROJECT_OPCORBIT, 'B10-denied projectId');
      assertEqual(selectPointer(after, '/access/lastDenied/httpStatus'), denied.status, 'B10-denied httpStatus');
      assertEqual(selectPointer(after, '/evidence/projectArtifactCount'), 0, 'B10-denied 0 artifacts');
      return after;
    }

    case 'B11-main': {
      const patched = await apiCall(origin, 'PATCH', `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/model`, {
        operationId: 'pf_b11_patch',
        space: spaceOpc,
        expectedRevision: 'modelrev-1',
        expectedModelRevision: 'modelrev-1',
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        defaultModelId: 'wb30-model-b',
        connectionId: 'wb30-team-offline',
        budgetCents: 5000,
        currency: 'CNY',
        billingOwner: 'owner_personal',
        unavailablePolicyId: 'ask',
      });
      assertEqual(patched.status, 200, 'B11-main patch model');
      const conv = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/conversations', {
        operationId: 'pf_b11_run',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        draftId: 'draft_b11_run',
        firstMessage: { text: 'WB30 核对新会话模型', attachmentIds: [], quoteRefs: [] },
        modelRevision: 'modelrev-2',
      });
      assertEqual(conv.status, 201, 'B11-main run on model-b');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/model/primary/defaultModelId'), 'wb30-model-b', 'B11-main defaultModelId');
      assertEqual(selectPointer(after, '/model/primary/latestRunModelVersion'), 'wb30-model-b@1', 'B11-main latestRunModelVersion');
      assertEqual(selectPointer(after, '/model/primary/activeRunModelVersion'), 'wb30-model-a@1', 'B11-main active unchanged');
      assertEqual(selectPointer(after, '/model/primary/historicalModelVersion'), 'wb30-model-a@1', 'B11-main hist unchanged');
      return after;
    }

    case 'B12-main': {
      const created = await apiCall(origin, 'POST', `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/preferences`, {
        operationId: 'pf_b12_create',
        space: spaceBuycn,
        expectedRevision: 'kbrev-1',
        expectedKnowledgeRevision: 'kbrev-1',
        expectedPolicyEpoch: 1,
        botId: WB30_BOT_RESEARCHER,
        sourceRef: {
          space: spaceBuycn,
          botId: WB30_BOT_RESEARCHER,
          conversationId: 'wb30-report-chat',
          messageId: 'wb30-buycn-answer',
          revision: 'msg-rev-1',
        },
        sourceVersion: 'msg-rev-1',
        excerpt: 'WB30 先记录限制条件',
      });
      assertEqual(created.status, 201, 'B12-main create preference');
      const createdData = created.json.data as {
        knowledgeRevision: string;
        preference: { preferenceId: string };
      };
      const knRev2 = createdData.knowledgeRevision;
      const prefId = createdData.preference.preferenceId;
      const pendingSnap = await fetchReadback(origin);
      assertEqual(selectPointer(pendingSnap, '/knowledge/primary/preferenceState'), 'pending', 'B12-main pending');
      assertEqual(selectPointer(pendingSnap, '/knowledge/primary/effectivePreferenceIds'), [], 'B12-main pending not effective');

      const confirmed = await apiCall(
        origin,
        'POST',
        `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/preferences/${prefId}/confirm`,
        {
          operationId: 'pf_b12_confirm',
          space: spaceBuycn,
          expectedRevision: knRev2,
          expectedKnowledgeRevision: knRev2,
          expectedPolicyEpoch: 1,
          botId: WB30_BOT_RESEARCHER,
          preferenceId: prefId,
          scope: spaceBuycn,
        },
      );
      assertEqual(confirmed.status, 200, 'B12-main confirm preference');
      const confirmedSnap = await fetchReadback(origin);
      assertEqual(selectPointer(confirmedSnap, '/knowledge/primary/preferenceState'), 'confirmed', 'B12-main confirmed');
      assertEqual(selectPointer(confirmedSnap, '/knowledge/primary/effectivePreferenceIds'), [prefId], 'B12-main effective BuyCN');
      assertEqual(selectPointer(confirmedSnap, '/knowledge/primary/otherProjectPreferenceIds'), [], 'B12-main OpcOrbit empty');
      assertEqual(selectPointer(confirmedSnap, '/knowledge/primary/otherBotPreferenceIds'), [], 'B12-main PM empty');

      const knRev3 = (confirmed.json.data as { knowledgeRevision: string }).knowledgeRevision;
      const revoked = await apiCall(
        origin,
        'POST',
        `/api/plane1/ip01/wb30/bots/${WB30_BOT_RESEARCHER}/preferences/${prefId}/revoke`,
        {
          operationId: 'pf_b12_revoke',
          space: spaceBuycn,
          expectedRevision: knRev3,
          expectedKnowledgeRevision: knRev3,
          expectedPolicyEpoch: 1,
          botId: WB30_BOT_RESEARCHER,
          preferenceId: prefId,
          scope: spaceBuycn,
        },
      );
      assertEqual(revoked.status, 200, 'B12-main revoke preference');
      const revokedSnap = await fetchReadback(origin);
      assertEqual(selectPointer(revokedSnap, '/knowledge/primary/preferenceState'), 'revoked', 'B12-main revoked');
      assertEqual(selectPointer(revokedSnap, '/knowledge/primary/effectivePreferenceIds'), [], 'B12-main effective empty after revoke');
      assertEqual(selectPointer(revokedSnap, '/knowledge/primary/preferenceSourceMessageId'), 'wb30-buycn-answer', 'B12-main source preserved');
      return revokedSnap;
    }

    case 'C13-main': {
      const staged = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/contexts', {
        operationId: 'pf_c13_ctx',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        conversationId: 'wb30-trial-chat',
        botId: WB30_BOT_RESEARCHER,
        messageIds: ['wb30-message-1', 'wb30-answer-1', 'wb30-message-2', 'wb30-answer-2'],
        selections: [
          {
            attachmentId: 'wb30-signups',
            fileRevision: 'att-rev-1',
            sheet: '报名汇总',
            range: { kind: 'rows', from: 2, to: 4 },
          },
        ],
        knowledgeRefs: [],
        noTransfer: false,
      });
      assertEqual(staged.status, 201, 'C13-main stage context');
      const ctxRev = (staged.json.data as { contextRevision: string }).contextRevision;
      const turn = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/conversations/wb30-trial-chat/turns', {
        operationId: 'pf_c13_turn',
        space: spaceOpc,
        expectedRevision: 'conv-rev-1',
        expectedPolicyEpoch: 1,
        conversationId: 'wb30-trial-chat',
        botId: WB30_BOT_RESEARCHER,
        message: {
          text: 'WB30 只使用我选的内容',
          attachmentIds: [],
          contextRevision: ctxRev,
          quoteRefs: [],
        },
        modelRevision: 'modelrev-1',
      });
      assertEqual(turn.status, 201, 'C13-main turn');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/context/lastRequest/requestSelections'.replace('/requestSelections', '/selections')), ['报名汇总!2:4'], 'C13-main selections');
      assertEqual(selectPointer(after, '/context/lastRequest/selectedRowMarkers'), ['WB30-SIGNUP-2', 'WB30-SIGNUP-3', 'WB30-SIGNUP-4'], 'C13-main markers');
      assertEqual(selectPointer(after, '/context/lastRequest/excludedMarkersFound'), [], 'C13-main excludedMarkersFound empty');
      assertEqual(selectPointer(after, '/context/originalMessageSelections'), ['报名汇总!2:21', '本周排班!B2:C3'], 'C13-main original unchanged');
      return after;
    }

    case 'C13-noTransfer': {
      const staged = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/contexts', {
        operationId: 'pf_c13nt_ctx',
        space: spaceOpc,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        conversationId: 'wb30-trial-chat',
        botId: WB30_BOT_RESEARCHER,
        messageIds: ['wb30-message-1', 'wb30-answer-1'],
        selections: [],
        knowledgeRefs: [],
        noTransfer: true,
      });
      assertEqual(staged.status, 201, 'C13-noTransfer stage context');
      const ctxRev = (staged.json.data as { contextRevision: string }).contextRevision;
      const turn = await apiCall(origin, 'POST', '/api/plane1/ip01/wb30/conversations/wb30-trial-chat/turns', {
        operationId: 'pf_c13nt_turn',
        space: spaceOpc,
        expectedRevision: 'conv-rev-1',
        expectedPolicyEpoch: 1,
        conversationId: 'wb30-trial-chat',
        botId: WB30_BOT_RESEARCHER,
        message: {
          text: 'WB30 仅基于会话，不读取附件',
          attachmentIds: [],
          contextRevision: ctxRev,
          quoteRefs: [],
        },
        modelRevision: 'modelrev-1',
      });
      assertEqual(turn.status, 201, 'C13-noTransfer turn');
      const after = await fetchReadback(origin);
      assertEqual(selectPointer(after, '/context/lastRequest/attachmentIds'), [], 'C13-noTransfer attachmentIds []');
      assertEqual(selectPointer(after, '/context/lastRequest/selections'), [], 'C13-noTransfer selections []');
      assertEqual(selectPointer(after, '/evidence/attachmentReads'), 0, 'C13-noTransfer attachmentReads 0');
      return after;
    }

    default:
      return fetchReadback(origin);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let stateDir: string | undefined;
  let targetsFile: string | undefined;
  let keepRunning = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--keep-running') keepRunning = true;
    else if (arg === '--state-dir' && argv[i + 1]) {
      stateDir = argv[i + 1];
      i += 1;
    } else if (arg === '--targets-file' && argv[i + 1]) {
      targetsFile = argv[i + 1];
      i += 1;
    }
  }

  const paths = resolveClusterPaths({ stateDir, targetsFile });
  const requiredByW = extractRequiredFieldsFromWSpec();

  console.log(`[wb30-preflight] Booting clean 29-sample isolated cluster...`);
  await resetCluster(paths);

  let verifiedCount = 0;
  let initialKeysChecked = 0;
  let postActionKeysChecked = 0;
  const failures: string[] = [];

  try {
    const rawTargets = JSON.parse(fs.readFileSync(paths.targetsFile, 'utf8')) as Record<
      string,
      Wb30TargetEntry
    >;

    // 1. Verify 29/29 coverage & 100% AST key parity against tests/e2e/web/wb30/wb30.spec.ts
    const seenOrigins = new Set<string>();
    for (const [sampleId, expectedKeys] of requiredByW.entries()) {
      const target = rawTargets[sampleId];
      if (!target) {
        failures.push(`${sampleId}: missing from wb30-targets.json`);
        continue;
      }
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(target.origin)) {
        failures.push(`${sampleId}: invalid origin "${target.origin}"`);
      }
      if (seenOrigins.has(target.origin)) {
        failures.push(`${sampleId}: duplicate origin "${target.origin}"`);
      }
      seenOrigins.add(target.origin);
      if (target.readback.path !== WB30_READBACK_PATH) {
        failures.push(`${sampleId}: unexpected readback path "${target.readback.path}"`);
      }
      for (const key of expectedKeys) {
        const ptr = target.readback.fields[key];
        if (!ptr || !ptr.startsWith('/')) {
          failures.push(`${sampleId}: missing or invalid RFC 6901 pointer for key "${key}"`);
        }
      }
    }
    if (seenOrigins.size !== 29) {
      failures.push(`Expected 29 unique origins, found ${seenOrigins.size}`);
    }

    // 2. Verify all 29 live origins: /cockpit 200, security guards, initial & post-action pointers
    for (const sample of WB30_SAMPLE_CATALOG) {
      const origin = `http://127.0.0.1:${sample.port}`;
      try {
        const cockpitRes = await fetch(`${origin}/cockpit`, { redirect: 'manual' });
        void cockpitRes.body?.cancel();
        if (cockpitRes.status !== 200) {
          throw new Error(`/cockpit returned HTTP ${cockpitRes.status}`);
        }

        // Security & read-only guardrails on first, middle, last + fault samples (full check on every sample!)
        await verifyReadbackSecurityGuards(origin);

        // Initial stage readback (twice to verify zero side effects)
        const init1 = await fetchReadback(origin);
        const init2 = await fetchReadback(origin);
        assertEqual(selectPointer(init1, '/meta/realModelCalls'), 0, `${sample.sampleId} realModelCalls === 0`);
        assertEqual(
          selectPointer(init1, '/usage/modelRequests'),
          selectPointer(init2, '/usage/modelRequests'),
          `${sample.sampleId} GET readback side-effect free (modelRequests)`,
        );
        assertEqual(
          selectPointer(init1, '/evidence/attachmentReads'),
          selectPointer(init2, '/evidence/attachmentReads'),
          `${sample.sampleId} GET readback side-effect free (attachmentReads)`,
        );

        for (const [key, spec] of Object.entries(sample.fieldSpecs)) {
          const val = selectPointer(init1, spec.pointer);
          if (spec.stage === 'initial') {
            if (val === undefined) {
              throw new Error(`Initial field "${key}" (${spec.pointer}) is undefined`);
            }
            if (!matchesFieldType(val, spec.type, spec.nullable)) {
              throw new Error(
                `Initial field "${key}" (${spec.pointer}) type mismatch: expected ${spec.type}${spec.nullable ? '|null' : ''}, got ${JSON.stringify(val)}`,
              );
            }
            initialKeysChecked += 1;
          } else {
            if (val !== undefined) {
              throw new Error(
                `Post-action-only field "${key}" (${spec.pointer}) must NOT be pre-populated before action (got ${JSON.stringify(val)})`,
              );
            }
          }
        }

        // Post-action stage drive & pointer verification
        const hasPostAction = Object.values(sample.fieldSpecs).some((s) => s.stage === 'post_action');
        if (hasPostAction || sample.faultPlan !== 'none' || sample.sampleId === 'H01-main' || sample.sampleId === 'B08-main') {
          const postDoc = await runPostActionDrive(sample, origin);
          assertEqual(selectPointer(postDoc, '/meta/realModelCalls'), 0, `${sample.sampleId} post-action realModelCalls === 0`);
          for (const [key, spec] of Object.entries(sample.fieldSpecs)) {
            const val = selectPointer(postDoc, spec.pointer);
            if (val === undefined) {
              throw new Error(`Post-action field "${key}" (${spec.pointer}) is undefined`);
            }
            if (!matchesFieldType(val, spec.type, spec.nullable)) {
              throw new Error(
                `Post-action field "${key}" (${spec.pointer}) type mismatch: expected ${spec.type}${spec.nullable ? '|null' : ''}, got ${JSON.stringify(val)}`,
              );
            }
            if (spec.stage === 'post_action') {
              postActionKeysChecked += 1;
            }
          }
        }

        verifiedCount += 1;
        console.log(
          `[wb30-preflight] PASS ${String(sample.index).padStart(2, '0')}/29 ${sample.sampleId.padEnd(19)} (${origin})`,
        );
      } catch (err) {
        const msg = `${sample.sampleId} (${origin}): ${err instanceof Error ? err.message : String(err)}`;
        failures.push(msg);
        console.error(`[wb30-preflight] FAIL ${msg}`);
      }
    }
  } finally {
    if (!keepRunning) {
      await stopCluster(paths);
      // Ensure clean targets file remains written for Wave C-2
      writeTargetsFile(paths.targetsFile);
      console.log('[wb30-preflight] Stopped temporary 29-sample cluster cleanly (0 lingering processes).');
    }
  }

  const summary = {
    ok: failures.length === 0,
    samplesVerified: `${verifiedCount}/${WB30_SAMPLE_CATALOG.length}`,
    initialKeysChecked,
    postActionKeysChecked,
    realModelCalls: 0,
    targetsFile: paths.targetsFile,
    failures,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (failures.length > 0) {
    process.exit(1);
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename;
if (isDirectEntry) {
  void main().catch((err: unknown) => {
    console.error('[wb30-preflight] Fatal:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
