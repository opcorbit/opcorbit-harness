import { describe, expect, it } from 'vitest';
import { RemindersP9Service } from '@/orchestration/reminders-p9';

const scope = { tenantId: 'tenant_synthetic', projectId: 'project_synthetic', recipientActorId: 'recipient_synthetic' };
const dueAt = '2026-11-01T01:30:00-05:00';

function createService(scheduleKind: 'one_shot' | 'periodic_review' = 'one_shot') {
  const service = new RemindersP9Service();
  const reminderId = 'rem_schedule_boundary';
  const args = { reminderId, ...scope, expectedEventVersion: 1, recipientAuthorized: true };
  service.createReminder({
    ...scope, reminderId, title: 'Review', body: 'Review the report', scheduleKind,
    cronOrRule: '30 1 * * 0', dueAt, now: '2026-11-01T04:00:00Z',
  });
  return { service, args };
}

describe('reminder schedule boundaries', () => {
  it('uses the explicit offset across the repeated wall-clock hour and leaves early calls untouched', () => {
    const { service, args } = createService();
    const before = service.getReminder(args.tenantId, args.reminderId);
    const early = service.triggerDueReminder({ ...args, enforceDueWindow: true, now: '2026-11-01T01:30:00-04:00' });
    expect(early).toMatchObject({ emitted: false, suppressedReason: 'REMINDER_NOT_DUE', reminder: before });
    const due = service.triggerDueReminder({ ...args, enforceDueWindow: true, now: dueAt });
    expect(due.emitted).toBe(true);
    expect(due.reminder.audit.stageHistory.at(-1)).toMatchObject({ stage: 'dispatched', at: '2026-11-01T06:30:00.000Z' });
  });

  it.each(['one_shot', 'periodic_review'] as const)('dispatches a saved %s occurrence only once', (kind) => {
    const { service, args } = createService(kind);
    const occurrenceKey = kind === 'periodic_review' ? dueAt : undefined;
    const first = service.triggerDueReminder({ ...args, occurrenceKey, now: '2026-11-01T06:30:00Z' });
    const replay = service.triggerDueReminder({ ...args, occurrenceKey, now: '2026-11-01T06:31:00Z' });
    expect(first.emittedCountDelta).toBe(1);
    expect(replay).toMatchObject({
      emittedCountDelta: 0, suppressedReason: 'REMINDER_ALREADY_TRIGGERED', reminder: first.reminder,
      tenantVersion: first.tenantVersion,
    });
  });

  it('allows the caller to trigger a future-dated reminder without opting into the due window', () => {
    const { service, args } = createService();
    const output = service.triggerDueReminder({ ...args, now: '2026-11-01T06:29:59.999Z' });
    expect(output).toMatchObject({
      emitted: true, emittedCountDelta: 1, reminder: { version: 2 },
    });
  });

  it('dispatches each keyed periodic occurrence and suppresses a delayed retry of an older occurrence', () => {
    const { service, args } = createService('periodic_review');
    const first = service.triggerDueReminder({ ...args, occurrenceKey: dueAt, now: dueAt });
    const nextAt = '2026-11-08T06:30:00Z';
    const next = service.triggerDueReminder({ ...args, occurrenceKey: nextAt, now: nextAt });
    const replay = service.triggerDueReminder({
      ...args, occurrenceKey: dueAt, now: '2026-11-08T06:31:00Z',
    });
    expect(first.emittedCountDelta).toBe(1);
    expect(next).toMatchObject({
      emittedCountDelta: 1,
      reminder: {
        emittedCount: 2,
        milestones: { dueTriggeredAt: '2026-11-01T06:30:00.000Z', outputGeneratedAt: nextAt },
      },
    });
    expect(replay).toMatchObject({
      emittedCountDelta: 0, suppressedReason: 'REMINDER_ALREADY_TRIGGERED', reminder: next.reminder,
      tenantVersion: next.tenantVersion,
    });
  });

  it('keeps legacy periodic triggers eligible across cycles without a key', () => {
    const { service, args } = createService('periodic_review');
    expect(service.triggerDueReminder({ ...args, now: dueAt }).emittedCountDelta).toBe(1);
    expect(service.triggerDueReminder({ ...args, now: '2026-11-08T06:30:00Z' }))
      .toMatchObject({ emittedCountDelta: 1, reminder: { emittedCount: 2 } });
  });

  it('rejects zone-less trigger times before changing reminder state', () => {
    const { service, args } = createService();
    const before = service.getReminder(args.tenantId, args.reminderId);
    expect(() => service.triggerDueReminder({ ...args, now: '2026-11-01T06:30:00' }))
      .toThrow(expect.objectContaining({ code: 'INVALID_TIMESTAMP' }));
    expect(service.getReminder(args.tenantId, args.reminderId)).toEqual(before);
  });

  it('treats a waiting grant as expired at the same instant in another time zone', () => {
    const { service } = createService();
    service.registerWaitingBranchQuestion({
      ...scope, waitingItemId: 'waiting_synthetic', workItemId: 'work_synthetic', branchId: 'branch_synthetic',
      sharedQuestionKey: 'confirm', questionPrompt: 'Confirm?', requiresIndependentApproval: false, grantExpiresAt: dueAt,
      grantApprovalEpoch: 3, currentApprovalEpoch: 3,
    });
    const input = { tenantId: scope.tenantId, actorId: scope.recipientActorId, allowedProjectIds: [scope.projectId], sharedQuestionKey: 'confirm' };
    expect(service.previewMobileSingleAnswer({ ...input, now: '2026-11-01T06:29:59.999Z' }).willResolveCount).toBe(1);
    const expired = service.commitMobileSingleAnswer({ ...input, answerText: 'Confirmed', now: '2026-11-01T06:30:00Z' });
    expect(expired.blockedExpiredOrStaleGrantIds).toEqual(['waiting_synthetic']);
    expect(expired.receipts).toEqual([]);
  });
});
