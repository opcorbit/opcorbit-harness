import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { PersonalAutomationRuleSchema } from '@contracts/specialized-w4';
import { resetRuntimeState } from '@/http';
import { UNIFORM_NOT_FOUND_BODY } from '@/http/errors';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import {
  PersonalAutomationError,
  PersonalAutomationService,
  isWithinQuietHours,
  resetPersonalAutomationService,
  toPersonalAutomationContractRule,
} from '@/orchestration/personal-automation-d3a';
import { PersonalAutomationPanel } from '@features/administration/PersonalAutomationPanel';
import { POST as postSession } from '../../../app/api/v1/session/route';
import {
  GET as listAutomations,
  POST as createAutomationDraft,
} from '../../../app/api/v1/automations-draft/route';
import {
  GET as getAutomationDraft,
  PATCH as patchAutomationDraft,
} from '../../../app/api/v1/automations-draft/[id]/route';
import { POST as previewAutomationDraft } from '../../../app/api/v1/automations-draft/[id]/preview/route';
import { POST as activateAutomationDraft } from '../../../app/api/v1/automations-draft/[id]/activate/route';
import { POST as pauseAutomationDraft } from '../../../app/api/v1/automations-draft/[id]/pause/route';

function makeRequest(
  urlPath: string,
  opts: {
    method?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set('cookie', opts.cookie);
  if (opts.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`https://opcorbit.local${urlPath}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function loginCookie(actorId: string): Promise<string> {
  const res = await postSession(
    makeRequest('/api/v1/session', {
      method: 'POST',
      body: { actorId, passcode: getSyntheticActorTestPasscode(actorId) },
    }),
  );
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('US-158 (D3a) Personal Automation Draft / Preview / Activate Separation', () => {
  afterEach(() => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
    resetPersonalAutomationService();
    resetRuntimeState();
  });

  describe('Domain state machine & hard safety guardrails', () => {
    it('enforces strict 4-stage separation: draft_saved -> dry_run_previewed -> activated -> paused', () => {
      const svc = new PersonalAutomationService();
      const baseNow = '2026-12-28T01:00:00.000Z';
      const expiresAt = new Date(
        Date.parse(baseNow) + 13 * 24 * 3600_000 - 3600_000,
      ).toISOString();

      // Stage 1: Save draft NEVER activates execution
      const draft = svc.saveDraft({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        ownerActorId: 'approver_a',
        title: '每日晨间内部复盘待办',
        cadence: { kind: 'daily', hour: 9, minute: 30 },
        timezone: 'Asia/Shanghai',
        quietHours: { start: '22:00', end: '08:00' },
        expiresAt,
        maxRuns: 3,
        todoTemplate: {
          title: '核对昨日商机证据并整理今日待办',
          priority: 'high',
          checklist: ['检查商机更新', '确认待办优先级'],
        },
        nowIso: baseNow,
      });

      expect(draft.lifecycleStage).toBe('draft_saved');
      expect(draft.version).toBe(1);
      expect(draft.targetActionKind).toBe('internal_todo_only');
      expect(draft.externalSendBlocked).toBe(true);
      expect(draft.activatedAt).toBeNull();
      expect(PersonalAutomationRuleSchema.safeParse(toPersonalAutomationContractRule(draft)).success).toBe(true);

      // Tick against draft_saved MUST halt with zero execution
      const draftTick = svc.evaluateAndExecuteTick(
        draft.automationId,
        '2026-12-28T01:30:00.000Z', // 09:30 Asia/Shanghai
      );
      expect(draftTick.executed).toBe(false);
      expect(draftTick.haltReason).toBe('DRAFT_NEVER_EXECUTES');
      expect(draftTick.todo).toBeNull();
      expect(draftTick.automation.createdTodos).toHaveLength(0);

      // Direct activation from draft_saved MUST be rejected
      expect(() =>
        svc.activate(
          draft.automationId,
          'tenant_synth_001',
          'approver_a',
          ['proj_synth_pilot_a'],
          {
            activatedBy: 'approver_a',
            ownerConfirmation: true,
            targetActionKind: 'internal_todo_only',
            timezone: 'Asia/Shanghai',
            quietHours: { start: '22:00', end: '08:00' },
            expiresAt,
            maxRuns: 3,
            nowIso: '2026-12-28T01:05:00.000Z',
          },
        ),
      ).toThrowError(PersonalAutomationError);

      try {
        svc.activate(
          draft.automationId,
          'tenant_synth_001',
          'approver_a',
          ['proj_synth_pilot_a'],
          {
            activatedBy: 'approver_a',
            ownerConfirmation: true,
            targetActionKind: 'internal_todo_only',
            timezone: 'Asia/Shanghai',
            quietHours: { start: '22:00', end: '08:00' },
            expiresAt,
            maxRuns: 3,
            nowIso: '2026-12-28T01:05:00.000Z',
          },
        );
      } catch (err) {
        expect(err).toBeInstanceOf(PersonalAutomationError);
        expect((err as PersonalAutomationError).code).toBe(
          'PREVIEW_REQUIRED_BEFORE_ACTIVATION',
        );
      }

      // Stage 2: Dry-run preview renders exact schedule with ZERO side effects
      const { automation: previewed, preview } = svc.runDryRunPreview(
        draft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          fromIso: '2026-12-28T01:00:00.000Z', // 09:00 Asia/Shanghai
          maxPreviewCount: 10,
          nowIso: '2026-12-28T01:05:00.000Z',
        },
      );

      expect(previewed.lifecycleStage).toBe('dry_run_previewed');
      expect(previewed.version).toBe(2);
      expect(preview.sideEffectsExecuted).toBe(0);
      expect(preview.todosCreated).toBe(0);
      expect(preview.externalCallsAttempted).toBe(0);
      expect(preview.modelInferencesAttempted).toBe(0);
      expect(preview.timezone).toBe('Asia/Shanghai');
      expect(preview.quietHours).toEqual({ start: '22:00', end: '08:00' });
      expect(preview.maxRuns).toBe(3);
      expect(preview.cappedByMaxRuns).toBe(true);
      expect(preview.plannedOccurrences).toHaveLength(3);
      expect(preview.plannedOccurrences[0]?.localWallClock).toBe(
        '2026-12-28 09:30',
      );
      expect(preview.plannedOccurrences[1]?.localWallClock).toBe(
        '2026-12-29 09:30',
      );
      expect(preview.plannedOccurrences[2]?.localWallClock).toBe(
        '2026-12-30 09:30',
      );
      expect(previewed.createdTodos).toHaveLength(0);
      expect(PersonalAutomationRuleSchema.safeParse(toPersonalAutomationContractRule(previewed)).success).toBe(true);

      // Tick while in dry_run_previewed STILL halts with zero execution
      const previewTick = svc.evaluateAndExecuteTick(
        draft.automationId,
        '2026-12-28T01:30:00.000Z',
      );
      expect(previewTick.executed).toBe(false);
      expect(previewTick.haltReason).toBe('AUTOMATION_NOT_ACTIVE');

      // Stage 3: Activate requires explicit owner confirmation + matching parameters
      expect(() =>
        svc.activate(
          draft.automationId,
          'tenant_synth_001',
          'approver_a',
          ['proj_synth_pilot_a'],
          {
            activatedBy: 'approver_a',
            ownerConfirmation: false,
            targetActionKind: 'internal_todo_only',
            timezone: 'Asia/Shanghai',
            quietHours: { start: '22:00', end: '08:00' },
            expiresAt,
            maxRuns: 3,
            nowIso: '2026-12-28T01:10:00.000Z',
          },
        ),
      ).toThrowError(/OWNER_CONFIRMATION_REQUIRED/);

      const activated = svc.activate(
        draft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          activatedBy: 'approver_a',
          ownerConfirmation: true,
          targetActionKind: 'internal_todo_only',
          timezone: 'Asia/Shanghai',
          quietHours: { start: '22:00', end: '08:00' },
          expiresAt,
          maxRuns: 3,
          expectedPreviewDigest: preview.previewDigest,
          nowIso: '2026-12-28T01:10:00.000Z',
        },
      );

      expect(activated.lifecycleStage).toBe('activated');
      expect(activated.version).toBe(3);
      expect(activated.activatedBy).toBe('approver_a');
      expect(activated.activatedAt).toBe('2026-12-28T01:10:00.000Z');
      expect(PersonalAutomationRuleSchema.safeParse(toPersonalAutomationContractRule(activated)).success).toBe(true);

      // Execute one valid internal-todo tick (09:30 Asia/Shanghai)
      const okTick = svc.evaluateAndExecuteTick(
        draft.automationId,
        '2026-12-28T01:30:00.000Z',
      );
      expect(okTick.executed).toBe(true);
      expect(okTick.todo?.actionKind).toBe('internal_todo_only');
      expect(okTick.todo?.externalCalls).toBe(0);
      expect(okTick.todo?.modelInferences).toBe(0);
      expect(okTick.automation.runsExecuted).toBe(1);

      const auditCountBeforePause = okTick.automation.auditTrail.length;

      // Stage 4: Pause immediately halts future ticks WITHOUT deleting audit trail
      const paused = svc.pause(
        draft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          pausedBy: 'approver_a',
          reason: '节假日期间暂不需要晨间待办',
          nowIso: '2026-12-28T02:00:00.000Z',
        },
      );

      expect(paused.lifecycleStage).toBe('paused');
      expect(paused.version).toBe(4);
      expect(paused.pausedAt).toBe('2026-12-28T02:00:00.000Z');
      expect(paused.auditTrail.length).toBe(auditCountBeforePause + 1);
      expect(paused.auditTrail[0]?.eventType).toBe('draft_saved');
      expect(paused.auditTrail.at(-1)?.eventType).toBe('paused');
      expect(PersonalAutomationRuleSchema.safeParse(toPersonalAutomationContractRule(paused)).success).toBe(true);

      // Subsequent tick after pause MUST halt immediately
      const postPauseTick = svc.evaluateAndExecuteTick(
        draft.automationId,
        '2026-12-29T01:30:00.000Z',
      );
      expect(postPauseTick.executed).toBe(false);
      expect(postPauseTick.haltReason).toBe('AUTOMATION_PAUSED');
      expect(postPauseTick.automation.runsExecuted).toBe(1);
    });

    it('enforces quiet hours (overnight and daytime), expiration cutoff, and max-run caps in both preview and runtime', () => {
      expect(isWithinQuietHours(23, 0, { start: '22:00', end: '08:00' })).toBe(true);
      expect(isWithinQuietHours(7, 59, { start: '22:00', end: '08:00' })).toBe(true);
      expect(isWithinQuietHours(8, 0, { start: '22:00', end: '08:00' })).toBe(false);
      expect(isWithinQuietHours(12, 30, { start: '12:00', end: '14:00' })).toBe(true);
      expect(isWithinQuietHours(14, 0, { start: '12:00', end: '14:00' })).toBe(false);

      const svc = new PersonalAutomationService();
      const draft = svc.saveDraft({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        ownerActorId: 'approver_a',
        title: '每小时盘点内部待办',
        cadence: { kind: 'interval_minutes', intervalMinutes: 60 },
        timezone: 'Asia/Shanghai',
        quietHours: { start: '22:00', end: '08:00' },
        expiresAt: new Date(
          Date.parse('2026-12-28T12:00:00.000Z') + 5 * 3600_000,
        ).toISOString(), // 2026-12-29 01:00 Asia/Shanghai
        maxRuns: 2,
        todoTemplate: { title: '更新仓配待办清单' },
        nowIso: '2026-12-28T12:00:00.000Z', // 20:00 Asia/Shanghai
      });

      // Preview starting 20:00 Asia/Shanghai (12:00Z):
      // 20:01 -> allowed (run 1), 21:01 -> allowed (run 2, capped by maxRuns=2)
      const { preview: cappedPreview } = svc.runDryRunPreview(
        draft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          fromIso: '2026-12-28T12:00:00.000Z',
          nowIso: '2026-12-28T12:00:00.000Z',
        },
      );
      expect(cappedPreview.plannedOccurrences).toHaveLength(2);
      expect(cappedPreview.cappedByMaxRuns).toBe(true);

      // Update draft so preview crosses quiet hours (22:00-08:00) and hits expiration before maxRuns
      const updated = svc.updateDraft(
        draft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          maxRuns: 10,
          expiresAt: new Date(
            Date.parse('2026-12-28T12:30:00.000Z') + 4 * 3600_000,
          ).toISOString(), // 00:30 Asia/Shanghai next day
          nowIso: '2026-12-28T12:30:00.000Z',
        },
      );
      // Editing resets stage to draft_saved and invalidates stale preview
      expect(updated.lifecycleStage).toBe('draft_saved');
      expect(updated.previewedAt).toBeNull();

      const { preview: quietPreview } = svc.runDryRunPreview(
        draft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          fromIso: '2026-12-28T12:59:00.000Z', // 20:59 Asia/Shanghai -> ticks at 21:00 (ok), 22:00 (quiet), 23:00 (quiet), 00:00 (quiet)
          nowIso: '2026-12-28T12:59:00.000Z',
        },
      );
      expect(quietPreview.plannedOccurrences).toHaveLength(1);
      expect(quietPreview.plannedOccurrences[0]?.localWallClock).toBe(
        '2026-12-28 21:00',
      );
      expect(quietPreview.skippedQuietHours.length).toBeGreaterThanOrEqual(2);
      expect(quietPreview.stoppedByExpiration).toBe(true);

      // Activate and test runtime quiet hours + maxRuns + expiration enforcement
      svc.activate(
        draft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          activatedBy: 'approver_a',
          ownerConfirmation: true,
          targetActionKind: 'internal_todo_only',
          timezone: 'Asia/Shanghai',
          quietHours: { start: '22:00', end: '08:00' },
          expiresAt: new Date(
            Date.parse('2026-12-28T12:30:00.000Z') + 4 * 3600_000,
          ).toISOString(),
          maxRuns: 10,
          nowIso: '2026-12-28T12:59:30.000Z',
        },
      );

      // Quiet hour tick (22:30 Asia/Shanghai = 14:30Z) -> skipped
      const quietTick = svc.evaluateAndExecuteTick(
        draft.automationId,
        '2026-12-28T14:30:00.000Z',
      );
      expect(quietTick.executed).toBe(false);
      expect(quietTick.haltReason).toBe('SKIPPED_QUIET_HOURS');

      // Expired tick (16:31Z >= 16:30Z) -> halted
      const expiredTick = svc.evaluateAndExecuteTick(
        draft.automationId,
        '2026-12-28T16:31:00.000Z',
      );
      expect(expiredTick.executed).toBe(false);
      expect(expiredTick.haltReason).toBe('AUTOMATION_EXPIRED');

      // Test maxRuns cap enforcement on a 1-run automation
      const capDraft = svc.saveDraft({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        ownerActorId: 'approver_a',
        title: '单次内部待办',
        cadence: { kind: 'daily', hour: 10, minute: 0 },
        timezone: 'Asia/Shanghai',
        quietHours: { start: '22:00', end: '08:00' },
        expiresAt: new Date(
          Date.parse('2026-12-28T01:00:00.000Z') + 13 * 24 * 3600_000 - 3600_000,
        ).toISOString(),
        maxRuns: 1,
        todoTemplate: { title: '一次性检查待办' },
        nowIso: '2026-12-28T01:00:00.000Z',
      });
      svc.runDryRunPreview(
        capDraft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        { nowIso: '2026-12-28T01:05:00.000Z' },
      );
      svc.activate(
        capDraft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          activatedBy: 'approver_a',
          ownerConfirmation: true,
          targetActionKind: 'internal_todo_only',
          timezone: 'Asia/Shanghai',
          quietHours: { start: '22:00', end: '08:00' },
          expiresAt: new Date(
            Date.parse('2026-12-28T01:00:00.000Z') + 13 * 24 * 3600_000 - 3600_000,
          ).toISOString(),
          maxRuns: 1,
          nowIso: '2026-12-28T01:10:00.000Z',
        },
      );

      const firstRun = svc.evaluateAndExecuteTick(
        capDraft.automationId,
        '2026-12-28T02:00:00.000Z',
      );
      expect(firstRun.executed).toBe(true);
      const secondRun = svc.evaluateAndExecuteTick(
        capDraft.automationId,
        '2026-12-29T02:00:00.000Z',
      );
      expect(secondRun.executed).toBe(false);
      expect(secondRun.haltReason).toBe('MAX_RUNS_REACHED');
    });

    it('hard-rejects external messages, external emails, payments, and autonomous model inference with EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN', () => {
      const svc = new PersonalAutomationService();
      const forbiddenKinds = [
        'external_message',
        'external_email',
        'payment',
        'autonomous_model_inference',
        'webhook_post',
        'llm_call',
      ];

      for (const forbiddenKind of forbiddenKinds) {
        try {
          svc.saveDraft({
            tenantId: 'tenant_synth_001',
            projectId: 'proj_synth_pilot_a',
            ownerActorId: 'approver_a',
            title: `非法动作尝试 ${forbiddenKind}`,
            targetActionKind: forbiddenKind,
            cadence: { kind: 'daily', hour: 9, minute: 0 },
            todoTemplate: { title: '测试' },
          });
          expect.unreachable(`Expected ${forbiddenKind} to be rejected`);
        } catch (err) {
          expect(err).toBeInstanceOf(PersonalAutomationError);
          expect((err as PersonalAutomationError).code).toBe(
            'EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN',
          );
          expect((err as PersonalAutomationError).httpStatus).toBe(403);
        }
      }

      // Also reject externalSendBlocked: false and hidden external/inference directives
      expect(() =>
        svc.saveDraft({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          ownerActorId: 'approver_a',
          title: '试图解除外发锁',
          targetActionKind: 'internal_todo_only',
          externalSendBlocked: false,
          cadence: { kind: 'daily', hour: 9, minute: 0 },
          todoTemplate: { title: '测试' },
        }),
      ).toThrowError(/EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN/);

      expect(() =>
        svc.saveDraft({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          ownerActorId: 'approver_a',
          title: '夹带模型自主推理参数',
          targetActionKind: 'internal_todo_only',
          cadence: { kind: 'daily', hour: 9, minute: 0 },
          todoTemplate: { title: '测试' },
          extraActionDirectives: { invokeModel: true },
        }),
      ).toThrowError(/EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN/);

      // Even after previewing a valid draft, activation MUST reject any forbidden action kind
      const validDraft = svc.saveDraft({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        ownerActorId: 'approver_a',
        title: '合法草稿激活拦截测试',
        cadence: { kind: 'daily', hour: 9, minute: 0 },
        expiresAt: new Date(
          Date.parse('2026-12-28T01:00:00.000Z') + 13 * 24 * 3600_000 - 3600_000,
        ).toISOString(),
        maxRuns: 5,
        todoTemplate: { title: '内部待办' },
        nowIso: '2026-12-28T01:00:00.000Z',
      });
      svc.runDryRunPreview(
        validDraft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        { nowIso: '2026-12-28T01:05:00.000Z' },
      );

      for (const forbiddenKind of [
        'external_email',
        'payment',
        'autonomous_model_inference',
      ]) {
        expect(() =>
          svc.activate(
            validDraft.automationId,
            'tenant_synth_001',
            'approver_a',
            ['proj_synth_pilot_a'],
            {
              activatedBy: 'approver_a',
              ownerConfirmation: true,
              targetActionKind: forbiddenKind,
              timezone: 'Asia/Shanghai',
              quietHours: { start: '22:00', end: '08:00' },
              expiresAt: new Date(
                Date.parse('2026-12-28T01:00:00.000Z') + 13 * 24 * 3600_000 - 3600_000,
              ).toISOString(),
              maxRuns: 5,
              nowIso: '2026-12-28T01:10:00.000Z',
            },
          ),
        ).toThrowError(/EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN/);
      }

      // Rejection attempts are recorded in audit trail without activating
      const inspected = svc.getForOwner(
        validDraft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
      );
      expect(inspected?.lifecycleStage).toBe('dry_run_previewed');
      expect(
        inspected?.auditTrail.filter(
          (e) => e.eventType === 'forbidden_action_rejected',
        ).length,
      ).toBe(3);
    });
  });

  describe('Authenticated /api/v1/automations-draft/** routes (P0-1 + If-Match + Idempotency-Key)', () => {
    it('enforces P0-1 signed cookie auth, G05 uniform 404 isolation, Idempotency-Key, If-Match, and C01 revocation fence', async () => {
      const runtime = resetRuntimeState();
      resetPersonalAutomationService();

      // 1. Unauthenticated requests -> 401 UNAUTHENTICATED_CLEAR_SCREEN
      const unauthGet = await listAutomations(
        makeRequest('/api/v1/automations-draft'),
      );
      expect(unauthGet.status).toBe(401);
      const unauthJson = (await unauthGet.json()) as {
        code: string;
        clearClientCache: boolean;
      };
      expect(unauthJson.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
      expect(unauthJson.clearClientCache).toBe(true);

      // Spoofed x-opcorbit-actor header without cookie -> 401
      const spoofedPost = await createAutomationDraft(
        makeRequest('/api/v1/automations-draft', {
          method: 'POST',
          headers: {
            'x-opcorbit-actor': 'approver_a',
            'Idempotency-Key': 'spoof_key_1',
          },
          body: {
            title: '伪造请求',
            cadence: { kind: 'daily', hour: 9, minute: 0 },
            todoTemplate: { title: '待办' },
          },
        }),
      );
      expect(spoofedPost.status).toBe(401);

      const cookieA = await loginCookie('approver_a');
      const cookieB = await loginCookie('reviewer_b');
      const expiresAt = new Date(
        Date.now() + 14 * 24 * 60 * 60 * 1000,
      ).toISOString();

      // 2. Missing Idempotency-Key on POST -> 400 IDEMPOTENCY_KEY_REQUIRED
      const missingKeyRes = await createAutomationDraft(
        makeRequest('/api/v1/automations-draft', {
          method: 'POST',
          cookie: cookieA,
          body: {
            title: '缺少幂等键',
            cadence: { kind: 'daily', hour: 9, minute: 30 },
            expiresAt,
            maxRuns: 5,
            todoTemplate: { title: '晨间核对' },
          },
        }),
      );
      expect(missingKeyRes.status).toBe(400);
      expect(((await missingKeyRes.json()) as { code: string }).code).toBe(
        'IDEMPOTENCY_KEY_REQUIRED',
      );

      // 3. Create draft with valid Idempotency-Key -> 201 draft_saved + ETag "v1"
      const createPayload = {
        title: '每日内部对账待办',
        targetActionKind: 'internal_todo_only',
        cadence: { kind: 'daily', hour: 9, minute: 30 },
        timezone: 'Asia/Shanghai',
        quietHours: { start: '22:00', end: '08:00' },
        expiresAt,
        maxRuns: 5,
        todoTemplate: {
          title: '核对昨日对账单差异',
          priority: 'high',
          checklist: ['拉取内部对账视图'],
          notes: '',
        },
      };

      const createRes = await createAutomationDraft(
        makeRequest('/api/v1/automations-draft', {
          method: 'POST',
          cookie: cookieA,
          headers: { 'Idempotency-Key': 'create_auto_001' },
          body: createPayload,
        }),
      );
      expect(createRes.status).toBe(201);
      expect(createRes.headers.get('etag')).toBe('"v1"');
      const createJson = (await createRes.json()) as {
        ok: boolean;
        data: { automation: { automationId: string; lifecycleStage: string; version: number } };
      };
      const automationId = createJson.data.automation.automationId;
      expect(createJson.data.automation.lifecycleStage).toBe('draft_saved');

      // Idempotency replay with same key + same params
      const replayRes = await createAutomationDraft(
        makeRequest('/api/v1/automations-draft', {
          method: 'POST',
          cookie: cookieA,
          headers: { 'Idempotency-Key': 'create_auto_001' },
          body: createPayload,
        }),
      );
      expect(replayRes.status).toBe(201);
      expect(replayRes.headers.get('x-idempotency-replayed')).toBe('true');

      // Idempotency conflict with same key + altered params -> 409
      const conflictRes = await createAutomationDraft(
        makeRequest('/api/v1/automations-draft', {
          method: 'POST',
          cookie: cookieA,
          headers: { 'Idempotency-Key': 'create_auto_001' },
          body: { ...createPayload, title: '被篡改的标题' },
        }),
      );
      expect(conflictRes.status).toBe(409);

      // 4. G05 Uniform 404: approver_b attempting to read approver_a's personal automation
      const crossOwnerGet = await getAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}`, {
          cookie: cookieB,
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      const nonexistentGet = await getAutomationDraft(
        makeRequest('/api/v1/automations-draft/pauto_nonexistent_999', {
          cookie: cookieB,
        }),
        { params: Promise.resolve({ id: 'pauto_nonexistent_999' }) },
      );
      expect(crossOwnerGet.status).toBe(404);
      expect(nonexistentGet.status).toBe(404);
      const crossOwnerBody = await crossOwnerGet.text();
      const nonexistentBody = await nonexistentGet.text();
      expect(crossOwnerBody).toBe(UNIFORM_NOT_FOUND_BODY);
      expect(crossOwnerBody).toBe(nonexistentBody);

      // 5. Missing If-Match on preview -> 412 PRECONDITION_REQUIRED
      const missingIfMatch = await previewAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}/preview`, {
          method: 'POST',
          cookie: cookieA,
          headers: { 'Idempotency-Key': 'prev_001' },
          body: {},
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(missingIfMatch.status).toBe(412);

      // Stale If-Match on preview -> 412 PRECONDITION_VERSION_MISMATCH
      const staleIfMatch = await previewAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}/preview`, {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'prev_002',
            'If-Match': '"v99"',
          },
          body: {},
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(staleIfMatch.status).toBe(412);

      // Direct activate BEFORE preview -> 409 CONFLICT_PARAMS_OR_INVALIDATED
      const prematureActivate = await activateAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}/activate`, {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'act_early_001',
            'If-Match': '"v1"',
          },
          body: {
            ownerConfirmation: true,
            activatedBy: 'approver_a',
            targetActionKind: 'internal_todo_only',
            timezone: 'Asia/Shanghai',
            quietHours: { start: '22:00', end: '08:00' },
            expiresAt,
            maxRuns: 5,
          },
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(prematureActivate.status).toBe(409);
      expect(prematureActivate.headers.get('x-opcorbit-domain-error')).toBe(
        'PREVIEW_REQUIRED_BEFORE_ACTIVATION',
      );

      // 6. Dry-run preview with valid If-Match & Idempotency-Key -> 200 ETag "v2"
      const previewRes = await previewAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}/preview`, {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'prev_ok_001',
            'If-Match': '"v1"',
          },
          body: { maxPreviewCount: 5 },
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get('etag')).toBe('"v2"');
      const previewJson = (await previewRes.json()) as {
        data: {
          automation: { lifecycleStage: string; version: number };
          preview: {
            previewDigest: string;
            sideEffectsExecuted: number;
            plannedOccurrences: unknown[];
          };
        };
      };
      expect(previewJson.data.automation.lifecycleStage).toBe(
        'dry_run_previewed',
      );
      expect(previewJson.data.preview.sideEffectsExecuted).toBe(0);
      expect(previewJson.data.preview.plannedOccurrences).toHaveLength(5);

      // 7. Reject forbidden external email / payment / autonomous inference on activate -> 403
      const forbiddenActivate = await activateAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}/activate`, {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'act_forbid_001',
            'If-Match': '"v2"',
          },
          body: {
            ownerConfirmation: true,
            activatedBy: 'approver_a',
            targetActionKind: 'autonomous_model_inference',
            timezone: 'Asia/Shanghai',
            quietHours: { start: '22:00', end: '08:00' },
            expiresAt,
            maxRuns: 5,
          },
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(forbiddenActivate.status).toBe(403);
      expect(forbiddenActivate.headers.get('x-opcorbit-domain-error')).toBe(
        'EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN',
      );
      const forbiddenBody = (await forbiddenActivate.json()) as {
        code: string;
        message: string;
      };
      expect(forbiddenBody.code).toBe('FORBIDDEN_ACTION');
      expect(forbiddenBody.message).toContain(
        'EXTERNAL_OR_INFERENCE_ACTION_FORBIDDEN',
      );

      // 8. Activate with valid owner confirmation -> 200 ETag "v3"
      const activateRes = await activateAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}/activate`, {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'act_ok_001',
            'If-Match': '"v2"',
          },
          body: {
            ownerConfirmation: true,
            activatedBy: 'approver_a',
            targetActionKind: 'internal_todo_only',
            timezone: 'Asia/Shanghai',
            quietHours: { start: '22:00', end: '08:00' },
            expiresAt,
            maxRuns: 5,
            expectedPreviewDigest: previewJson.data.preview.previewDigest,
          },
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(activateRes.status).toBe(200);
      expect(activateRes.headers.get('etag')).toBe('"v3"');

      // 9. Pause immediately -> 200 ETag "v4" with intact audit trail
      const pauseRes = await pauseAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}/pause`, {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'pause_ok_001',
            'If-Match': '"v3"',
          },
          body: { reason: '阶段核对完毕，立即暂停' },
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(pauseRes.status).toBe(200);
      expect(pauseRes.headers.get('etag')).toBe('"v4"');
      const pauseJson = (await pauseRes.json()) as {
        data: {
          automation: {
            lifecycleStage: string;
            auditTrail: Array<{ eventType: string }>;
          };
        };
      };
      expect(pauseJson.data.automation.lifecycleStage).toBe('paused');
      expect(
        pauseJson.data.automation.auditTrail.map((a) => a.eventType),
      ).toEqual([
        'draft_saved',
        'dry_run_previewed',
        'forbidden_action_rejected',
        'activated',
        'paused',
      ]);

      // 10. PATCH paused draft updates title & resets stage to draft_saved -> 200 ETag "v5"
      const patchRes = await patchAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}`, {
          method: 'PATCH',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'patch_ok_001',
            'If-Match': '"v4"',
          },
          body: { title: '修订版内部对账待办' },
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(patchRes.status).toBe(200);
      expect(patchRes.headers.get('etag')).toBe('"v5"');
      const patchJson = (await patchRes.json()) as {
        data: { automation: { lifecycleStage: string; title: string } };
      };
      expect(patchJson.data.automation.lifecycleStage).toBe('draft_saved');
      expect(patchJson.data.automation.title).toBe('修订版内部对账待办');

      // 11. C01 Control Epoch revocation fence blocks mutation with 409 CONTROL_EPOCH_STALE
      runtime.controlPlane.bumpControlEpoch('tenant_synth_001', null);
      const revokedRes = await previewAutomationDraft(
        makeRequest(`/api/v1/automations-draft/${automationId}/preview`, {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'prev_after_revoke',
            'If-Match': '"v5"',
          },
          body: {},
        }),
        { params: Promise.resolve({ id: automationId }) },
      );
      expect(revokedRes.status).toBe(409);
      expect(((await revokedRes.json()) as { code: string }).code).toBe(
        'CONTROL_EPOCH_STALE',
      );
    });
  });

  describe('Quiet v4 PersonalAutomationPanel UI guardrails', () => {
    it('renders 4-stage separation, internal-todo-only lock, preview schedule, audit trail, internal self-use banner, and ZERO internal slot labels', () => {
      const svc = new PersonalAutomationService();
      const draft = svc.saveDraft({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        ownerActorId: 'approver_a',
        title: '每日晨间复盘待办',
        cadence: { kind: 'daily', hour: 9, minute: 30 },
        timezone: 'Asia/Shanghai',
        quietHours: { start: '22:00', end: '08:00' },
        expiresAt: new Date(
          Date.parse('2026-12-28T01:00:00.000Z') + 13 * 24 * 3600_000 - 3600_000,
        ).toISOString(),
        maxRuns: 5,
        todoTemplate: { title: '检查昨日商机证据清单' },
        nowIso: '2026-12-28T01:00:00.000Z',
      });
      const { automation: previewed } = svc.runDryRunPreview(
        draft.automationId,
        'tenant_synth_001',
        'approver_a',
        ['proj_synth_pilot_a'],
        {
          fromIso: '2026-12-28T01:00:00.000Z',
          nowIso: '2026-12-28T01:05:00.000Z',
        },
      );

      const html = renderToStaticMarkup(
        React.createElement(PersonalAutomationPanel, {
          actorId: 'approver_a',
          defaultProjectId: 'proj_synth_pilot_a',
          allowedProjects: [
            { projectId: 'proj_synth_pilot_a', label: '华东试点项目' },
          ],
          executionMode: 'byos_internal_self_use',
          initialAutomations: [previewed],
        }),
      );

      // Verbatim BYOS internal self-use notice
      expect(html).toContain(INTERNAL_SELF_USE_NOTICE);

      // All 4 lifecycle stages & hard safety lock copy present
      expect(html).toContain('草稿已保存');
      expect(html).toContain('已完成空跑预演');
      expect(html).toContain('已确认启用');
      expect(html).toContain('已暂停');
      expect(html).toContain('仅限内部待办');
      expect(html).toContain('禁止外部发消息 / 邮件 / 付款');
      expect(html).toContain('禁止模型自主推理');
      expect(html).toContain('负责人显式确认启用');
      expect(html).toContain('不可变审计轨迹');
      expect(html).toContain('2026-12-28 09:30');

      // ZERO internal slot / batch / US labels leaked to end-user UI
      expect(html).not.toMatch(/\b(W4|S4|D3a|US-158|Slot\s*4|Wave\s*4|Role\s*O)\b/i);
    });
  });
});
