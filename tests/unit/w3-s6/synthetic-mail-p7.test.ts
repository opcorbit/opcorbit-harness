import { beforeEach, describe, expect, it } from 'vitest';
import { SyntheticMailThreadSchema } from '@contracts/extended-w3';
import {
  createDefaultSevenThreadFixture,
  getSyntheticMailGateService,
  resetSyntheticMailGateService,
  SyntheticMailDomainError,
} from '@/domain/daily/synthetic-mail-p7';

const TENANT = 'tenant_synth_001';
const PROJECT = 'proj_synth_pilot_a';
const BASE_TIME = '2026-12-28T09:00:00.000Z';
const SHA_EVIDENCE_1 = '1'.repeat(64);

describe('Wave 3 Slot 6 · P7 Synthetic Mail Gate (US-146..149 & RC3)', () => {
  beforeEach(() => {
    resetSyntheticMailGateService();
  });

  it('US-146: triages 7 synthetic threads into 5 categories, selects 2 of 7 priority threads, keeps recoverable fold reasons, and blocks DNC across alias threads even after restoring folded thread', () => {
    const svc = getSyntheticMailGateService();
    const fixture = createDefaultSevenThreadFixture({
      ownerActorId: 'approver_a',
      baseTimeIso: BASE_TIME,
    });
    expect(fixture).toHaveLength(7);

    // Rejects non-synthetic or externalSendBlocked=false
    expect(() =>
      svc.triageSyntheticInbox({
        tenantId: TENANT,
        projectId: PROJECT,
        syntheticOnly: false,
        messages: fixture,
      }),
    ).toThrowError(SyntheticMailDomainError);

    expect(() =>
      svc.triageSyntheticInbox({
        tenantId: TENANT,
        projectId: PROJECT,
        syntheticOnly: true,
        externalSendBlocked: false,
        messages: fixture,
      }),
    ).toThrowError(SyntheticMailDomainError);

    const { result } = svc.triageSyntheticInbox({
      tenantId: TENANT,
      projectId: PROJECT,
      syntheticOnly: true,
      externalSendBlocked: true,
      messages: fixture,
      triagedAt: BASE_TIME,
    });

    expect(result.totalThreads).toBe(7);
    expect(result.prioritySelectedCount).toBe(2);
    expect(result.uncertainCount).toBe(1);
    expect(result.foldedNoiseCount).toBe(2);
    expect(result.excludedOrDncCount).toBe(2);
    expect(result.workbenchViewOnly).toBe(true);
    expect(result.mailboxDirectOps).toBe(0);
    expect(result.externalSendBlocked).toBe(true);
    expect(result.externalEmailsSent).toBe(0);

    // Every thread conforms to frozen SyntheticMailThreadSchema
    for (const thread of result.threads) {
      expect(SyntheticMailThreadSchema.safeParse(thread.contractThread).success).toBe(
        true,
      );
      expect(thread.externalSendBlocked).toBe(true);
      expect(thread.syntheticOnly).toBe(true);
    }

    // Folded newsletter thread has recoverable reason and can be human-corrected
    const newsletter = result.threads.find(
      (t) => t.threadId === 'thr_p7_newsletter_04',
    )!;
    expect(newsletter.folded).toBe(true);
    expect(newsletter.foldedReason).toBeTruthy();
    expect(newsletter.recoverable).toBe(true);

    const corrected = svc.correctThreadClassification({
      tenantId: TENANT,
      threadId: 'thr_p7_newsletter_04',
      targetCategory: 'uncertain_human_review',
      restoreFromFold: true,
      reasonNote: '含重要行业政策引用，恢复待人工复核',
      actorId: 'approver_a',
    });
    expect(corrected.blockedByDnc).toBe(false);
    expect(corrected.thread.folded).toBe(false);
    expect(corrected.thread.category).toBe('uncertain_human_review');

    // CRITICAL US-146 RC3: DNC contact switched to alias thread (`thr_p7_dnc_alias_thread`).
    // Even if someone restores the folded alias thread and tries to promote it to priority,
    // follow-up generation stays HARD BLOCKED (`followUpDraftAllowed: false`, `nextFollowUpAllowed: false`)!
    const dncRestoreAttempt = svc.correctThreadClassification({
      tenantId: TENANT,
      threadId: 'thr_p7_dnc_alias_thread',
      targetCategory: 'priority_action_required',
      restoreFromFold: true,
      reasonNote: '尝试恢复禁联联系人别名线程',
      actorId: 'approver_a',
    });
    expect(dncRestoreAttempt.blockedByDnc).toBe(true);
    expect(dncRestoreAttempt.thread.followUpDraftAllowed).toBe(false);
    expect(dncRestoreAttempt.thread.contractThread.stopFollowUpTriggered).toBe(true);
    expect(dncRestoreAttempt.thread.contractThread.nextFollowUpAllowed).toBe(false);

    // Attempting to create a draft on the DNC alias thread throws FOLLOWUP_BLOCKED_BY_STOP_GATE
    expect(() =>
      svc.createEvidenceBackedDraft({
        tenantId: TENANT,
        projectId: PROJECT,
        threadId: 'thr_p7_dnc_alias_thread',
        recipientAlias: 'zhao.alias@synth-dnc.invalid',
        subject: '不应生成的草稿',
        bodyText: '内容',
        nextOwnerActorId: 'approver_a',
        evidenceItems: [
          {
            evidenceId: 'ev_1',
            title: '依据',
            evidenceVersion: 1,
            digestSha256: SHA_EVIDENCE_1,
            excerpt: '摘要',
            verified: true,
          },
        ],
        syntheticOnly: true,
      }),
    ).toThrowError(/止跟闸门|禁联/);
  });

  it('US-147: enforces low-sensitivity lock-screen preview, evidence-backed review, recipient alias DNC recheck, and source invalidation cascade with 0 external sends', () => {
    const svc = getSyntheticMailGateService();
    svc.triageSyntheticInbox({
      tenantId: TENANT,
      projectId: PROJECT,
      syntheticOnly: true,
      messages: createDefaultSevenThreadFixture({ baseTimeIso: BASE_TIME }),
      triagedAt: BASE_TIME,
    });

    const { draft } = svc.createEvidenceBackedDraft({
      tenantId: TENANT,
      projectId: PROJECT,
      threadId: 'thr_p7_priority_72h',
      recipientAlias: 'lin.buyer@synth-alpha.invalid',
      subject: 'Re: 试点报价条款确认',
      bodyText: '请确认报价 V1 交付周期（内部待审文案，不自动外发）。',
      nextOwnerActorId: 'approver_a',
      evidenceItems: [
        {
          evidenceId: 'ev_alpha_quote_1',
          title: '报价草案 V1',
          evidenceVersion: 1,
          digestSha256: SHA_EVIDENCE_1,
          excerpt: '年费草案 188,000 元',
          verified: true,
        },
      ],
      pendingFacts: ['确认买方书面签字日期'],
      syntheticOnly: true,
      createdAt: BASE_TIME,
    });

    // Lock-screen preview MUST be low-sensitivity only
    expect(draft.lockScreenPreview.lowSensitivityOnly).toBe(true);
    expect(draft.lockScreenPreview.containsSensitiveBody).toBe(false);
    expect(draft.lockScreenPreview.containsRecipientAddress).toBe(false);
    expect(draft.lockScreenPreview.summaryText).not.toContain('lin.buyer');
    expect(draft.lockScreenPreview.summaryText).not.toContain('188,000');

    // Attempt to send real email / write external draft / calendar invite is HARD FORBIDDEN
    expect(() =>
      svc.reviewDraft({
        tenantId: TENANT,
        draftId: draft.draftId,
        decision: 'approve_internal_copy',
        expectedDraftVersion: 1,
        reviewerActorId: 'reviewer_b',
        attemptExternalSend: true,
      }),
    ).toThrowError(SyntheticMailDomainError);

    expect(() =>
      svc.reviewDraft({
        tenantId: TENANT,
        draftId: draft.draftId,
        decision: 'approve_internal_copy',
        expectedDraftVersion: 1,
        reviewerActorId: 'reviewer_b',
        writeExternalMailboxDraft: true,
      }),
    ).toThrowError(SyntheticMailDomainError);

    expect(() =>
      svc.reviewDraft({
        tenantId: TENANT,
        draftId: draft.draftId,
        decision: 'approve_internal_copy',
        expectedDraftVersion: 1,
        reviewerActorId: 'reviewer_b',
        sendCalendarInvite: true,
      }),
    ).toThrowError(SyntheticMailDomainError);

    // Approve internal copy v1 ONLY (zero external sends)
    const approved = svc.reviewDraft({
      tenantId: TENANT,
      draftId: draft.draftId,
      decision: 'approve_internal_copy',
      expectedDraftVersion: 1,
      reviewerActorId: 'reviewer_b',
    });
    expect(approved.draft.status).toBe('approved_internal_only');
    expect(approved.draft.approvedDraftVersion).toBe(1);
    expect(approved.draft.externalSendBlocked).toBe(true);
    expect(approved.draft.externalEmailsSent).toBe(0);
    expect(approved.draft.externalForwardsCount).toBe(0);
    expect(approved.draft.externalMailboxWrites).toBe(0);
    expect(approved.draft.calendarInvitesSent).toBe(0);

    // Source evidence invalidated -> draft immediately invalidated with 0 external actions!
    const inv = svc.invalidateDraftSource({
      tenantId: TENANT,
      evidenceId: 'ev_alpha_quote_1',
      reason: '商机 03 报价证据已更新为 V2，原 V1 作废',
    });
    expect(inv.invalidatedDraftIds).toContain(draft.draftId);
    expect(inv.externalEmailsSent).toBe(0);
    expect(inv.externalForwardsCount).toBe(0);
    expect(inv.externalMailboxWrites).toBe(0);
    expect(inv.calendarInvitesSent).toBe(0);

    // Final exit gate rejects invalidated draft!
    const gateAfterInv = svc.evaluateFinalOutboundExitGate({
      tenantId: TENANT,
      projectId: PROJECT,
      threadId: 'thr_p7_priority_72h',
      draftId: draft.draftId,
      requestedAction: 'internal_draft_ready',
    });
    expect(gateAfterInv.blocked).toBe(true);
    expect(gateAfterInv.blockReason).toBe('SOURCE_INVALIDATED');
    expect(gateAfterInv.externalEmailsSent).toBe(0);

    // Switching recipient to a DNC contact's verified alias re-verifies & blocks!
    const { draft: draft2 } = svc.createEvidenceBackedDraft({
      tenantId: TENANT,
      projectId: PROJECT,
      threadId: 'thr_p7_priority_7d',
      recipientAlias: 'zhou.proc@synth-beta.invalid',
      subject: 'Re: 合同附件进度',
      bodyText: '内部草稿',
      nextOwnerActorId: 'approver_a',
      evidenceItems: [
        {
          evidenceId: 'ev_beta_1',
          title: '合同核对记录',
          evidenceVersion: 1,
          digestSha256: SHA_EVIDENCE_1,
          excerpt: '法务终审中',
          verified: true,
        },
      ],
      syntheticOnly: true,
    });
    const recChange = svc.updateDraftRecipient({
      tenantId: TENANT,
      draftId: draft2.draftId,
      newRecipientAlias: 'zhao.alias@synth-dnc.invalid',
      recipientAuthorized: true,
    });
    expect(recChange.blockedByDncOrAuth).toBe(true);
    expect(recChange.draft.status).toBe('blocked_do_not_contact');
  });

  it('US-148: detects 72h & 7d overdue no-replies once each, skips incomplete/unverified/unauthorized, DNC overrides whitelist across both alias threads, independent contacts unaffected', () => {
    const svc = getSyntheticMailGateService();
    const baseFixture = createDefaultSevenThreadFixture({
      baseTimeIso: BASE_TIME,
    });
    // Add an incomplete-chain thread to prove incomplete chains never trigger follow-ups
    baseFixture.push({
      messageId: 'msg_p7_incomplete',
      threadId: 'thr_p7_incomplete_chain',
      conversationKey: 'conv_incomplete',
      contactId: 'cnt_incomplete',
      contactDisplayName: '链路不全联系人',
      senderAlias: 'broken@synth-incomplete.invalid',
      knownContactAliases: ['broken@synth-incomplete.invalid'],
      identityStatus: 'verified',
      subject: '缺少历史外发记录的会话',
      snippet: '链路不全',
      stageLabel: '未知',
      ownerActorId: 'approver_a',
      deadlineAt: null,
      suggestedNextStep: '补齐链路前不催办',
      whitelisted: true,
      explicitlyExcluded: false,
      doNotContact: false,
      chainComplete: false,
      authorized: true,
      lastValidOutboundAt: '2026-12-20T09:00:00.000Z',
      latestValidInboundReplyAt: null,
      receivedAt: '2026-12-20T09:00:00.000Z',
    });

    svc.triageSyntheticInbox({
      tenantId: TENANT,
      projectId: PROJECT,
      syntheticOnly: true,
      messages: baseFixture,
      triagedAt: BASE_TIME,
    });

    const { report } = svc.evaluateOverdueNoReplies({
      tenantId: TENANT,
      projectId: PROJECT,
      evaluatedAt: BASE_TIME,
      actionMode: 'create_internal_draft',
      syntheticOnly: true,
      externalSendBlocked: true,
    });

    // Exactly 1 overdue_72h (thr_p7_priority_72h) and 1 overdue_7d (thr_p7_priority_7d)
    expect(report.overdue72hCount).toBe(1);
    expect(report.overdue7dCount).toBe(1);
    expect(report.externalSendBlocked).toBe(true);
    expect(report.externalEmailsSent).toBe(0);

    const item72h = report.items.find(
      (i) => i.threadId === 'thr_p7_priority_72h',
    )!;
    const item7d = report.items.find(
      (i) => i.threadId === 'thr_p7_priority_7d',
    )!;
    expect(item72h.overdueTier).toBe('overdue_72h');
    expect(item72h.disposition).toBe('overdue_actionable');
    expect(item72h.actionMode).toBe('internal_draft_created');
    expect(item72h.createdDraftId).toBeTruthy();

    expect(item7d.overdueTier).toBe('overdue_7d');
    expect(item7d.disposition).toBe('overdue_actionable');

    // Both threads of DNC contact (primary & alias, both whitelisted & overdue!) are BLOCKED
    const dncPrimary = report.items.find(
      (i) => i.threadId === 'thr_p7_dnc_primary',
    )!;
    const dncAlias = report.items.find(
      (i) => i.threadId === 'thr_p7_dnc_alias_thread',
    )!;
    expect(dncPrimary.disposition).toBe('blocked_do_not_contact');
    expect(dncPrimary.remindersGenerated).toBe(0);
    expect(dncAlias.disposition).toBe('blocked_do_not_contact');
    expect(dncAlias.remindersGenerated).toBe(0);

    // Unverified identity (`thr_p7_uncertain_03`) stays pending verification with 0 reminders
    const unverified = report.items.find(
      (i) => i.threadId === 'thr_p7_uncertain_03',
    )!;
    expect(unverified.disposition).toBe('pending_identity_verification');
    expect(unverified.remindersGenerated).toBe(0);

    // Incomplete chain skipped with 0 reminders
    const incomplete = report.items.find(
      (i) => i.threadId === 'thr_p7_incomplete_chain',
    )!;
    expect(incomplete.disposition).toBe('skipped_incomplete_or_unauthorized');
    expect(incomplete.remindersGenerated).toBe(0);
  });

  it('US-149 (RC3): stops follow-up across alias threads on reply/DNC, denies revoked preview, blocks ALL external actions, and wins concurrent DNC vs delivery race with 0 reminders while keeping independent contacts unaffected', async () => {
    const svc = getSyntheticMailGateService();
    const fixture = createDefaultSevenThreadFixture({ baseTimeIso: BASE_TIME });
    // Add a second alias thread for Alpha buyer (`cnt_alpha_buyer`) using verified alias `lin.alt@synth-alpha.invalid`
    fixture.push({
      messageId: 'msg_p7_alpha_alias',
      threadId: 'thr_p7_alpha_alias_second',
      conversationKey: 'conv_alpha_secondary',
      contactId: 'cnt_alpha_buyer',
      contactDisplayName: '华东试点客户·林经理别名（合成）',
      senderAlias: 'lin.alt@synth-alpha.invalid',
      knownContactAliases: [
        'lin.buyer@synth-alpha.invalid',
        'lin.alt@synth-alpha.invalid',
      ],
      identityStatus: 'verified',
      subject: '备用邮箱同步的报价补充线程',
      snippet: '从备用别名发来的补充确认',
      stageLabel: '报价核对中',
      ownerActorId: 'approver_a',
      deadlineAt: null,
      suggestedNextStep: '合并核对',
      whitelisted: true,
      explicitlyExcluded: false,
      doNotContact: false,
      chainComplete: true,
      authorized: true,
      lastValidOutboundAt: '2026-12-24T09:00:00.000Z',
      latestValidInboundReplyAt: null,
      categoryHint: 'priority_action_required',
      receivedAt: '2026-12-24T09:00:00.000Z',
    });

    svc.triageSyntheticInbox({
      tenantId: TENANT,
      projectId: PROJECT,
      syntheticOnly: true,
      messages: fixture,
      triagedAt: BASE_TIME,
    });

    const { draft: alphaDraft } = svc.createEvidenceBackedDraft({
      tenantId: TENANT,
      projectId: PROJECT,
      threadId: 'thr_p7_priority_72h',
      recipientAlias: 'lin.buyer@synth-alpha.invalid',
      subject: 'Re: 试点报价条款确认',
      bodyText: '内部跟进草稿',
      nextOwnerActorId: 'approver_a',
      evidenceItems: [
        {
          evidenceId: 'ev_alpha_1',
          title: '报价证据',
          evidenceVersion: 1,
          digestSha256: SHA_EVIDENCE_1,
          excerpt: '摘要',
          verified: true,
        },
      ],
      syntheticOnly: true,
    });

    // Revoked session cannot preview draft
    expect(() =>
      svc.getDraftForPreview({
        tenantId: TENANT,
        draftId: alphaDraft.draftId,
        sessionRevoked: true,
      }),
    ).toThrowError(SyntheticMailDomainError);

    // Any real external action at final exit gate is ALWAYS HARD BLOCKED
    for (const action of [
      'external_email_send',
      'external_forward',
      'external_mailbox_draft_write',
      'external_calendar_invite',
    ] as const) {
      const decision = svc.evaluateFinalOutboundExitGate({
        tenantId: TENANT,
        projectId: PROJECT,
        threadId: 'thr_p7_priority_72h',
        draftId: alphaDraft.draftId,
        requestedAction: action,
      });
      expect(decision.blocked).toBe(true);
      expect(decision.blockReason).toBe('EXTERNAL_SEND_HARD_FORBIDDEN');
      expect(decision.externalSendBlocked).toBe(true);
      expect(decision.externalEmailsSent).toBe(0);
      expect(decision.externalForwardsCount).toBe(0);
      expect(decision.externalMailboxWrites).toBe(0);
      expect(decision.calendarInvitesSent).toBe(0);
    }

    // RC3 CONCURRENT RACE TEST:
    // Mark `lin.alt@synth-alpha.invalid` (alias!) as Do-Not-Contact concurrently with
    // queued reminders on BOTH `thr_p7_priority_72h` (primary + draft) and `thr_p7_alpha_alias_second` (alias),
    // while independent contact `thr_p7_priority_7d` (`zhou.proc@synth-beta.invalid`) runs concurrently!
    const race = await svc.executeConcurrentDncAndDeliveryRace({
      tenantId: TENANT,
      projectId: PROJECT,
      dncContactIdOrAlias: 'lin.alt@synth-alpha.invalid',
      dncReason: '客户通过备用邮箱明确声明禁联',
      dncCompetingThreadIds: [
        'thr_p7_priority_72h',
        'thr_p7_alpha_alias_second',
      ],
      dncCompetingDraftId: alphaDraft.draftId,
      independentThreadId: 'thr_p7_priority_7d',
      checkedAt: BASE_TIME,
    });

    expect(race.dncRemindersDispatchedTotal).toBe(0);
    expect(race.externalEmailsSentTotal).toBe(0);
    expect(race.dncDecisions).toHaveLength(2);
    for (const d of race.dncDecisions) {
      expect(d.blocked).toBe(true);
      expect(d.blockReason).toBe('DO_NOT_CONTACT_ACTIVE');
      expect(d.remindersDispatched).toBe(0);
      expect(d.externalSendBlocked).toBe(true);
      expect(d.externalEmailsSent).toBe(0);
    }

    // Independent contact (`thr_p7_priority_7d`) MUST remain completely unaffected!
    expect(race.independentDecision.blocked).toBe(false);
    expect(race.independentDecision.allowedInternalAction).toBe(true);
    expect(race.independentDecision.remindersDispatched).toBe(1);
    expect(race.independentDecision.externalSendBlocked).toBe(true);
    expect(race.independentDecision.externalEmailsSent).toBe(0);

    // Inbound reply on independent contact (`thr_p7_priority_7d`) immediately exits queue & stales draft
    const { draft: betaDraft } = svc.createEvidenceBackedDraft({
      tenantId: TENANT,
      projectId: PROJECT,
      threadId: 'thr_p7_priority_7d',
      recipientAlias: 'zhou.proc@synth-beta.invalid',
      subject: 'Re: 合同附件进度',
      bodyText: '待审草稿',
      nextOwnerActorId: 'approver_a',
      evidenceItems: [
        {
          evidenceId: 'ev_beta_2',
          title: '合同记录',
          evidenceVersion: 1,
          digestSha256: SHA_EVIDENCE_1,
          excerpt: '摘要',
          verified: true,
        },
      ],
      syntheticOnly: true,
    });

    const replyRes = svc.recordInboundReply({
      tenantId: TENANT,
      threadId: 'thr_p7_priority_7d',
      senderAlias: 'zhou.proc@synth-beta.invalid',
      repliedAt: '2026-12-28T10:00:00.000Z',
      replySummary: '法务已盖章回传',
    });
    expect(replyRes.affectedThreadIds).toContain('thr_p7_priority_7d');
    expect(replyRes.staledDraftIds).toContain(betaDraft.draftId);

    const gateAfterReply = svc.evaluateFinalOutboundExitGate({
      tenantId: TENANT,
      projectId: PROJECT,
      threadId: 'thr_p7_priority_7d',
      draftId: betaDraft.draftId,
      requestedAction: 'internal_reminder',
    });
    expect(gateAfterReply.blocked).toBe(true);
    expect(gateAfterReply.blockReason).toBe('REPLY_RECEIVED_CROSS_THREAD');
    expect(gateAfterReply.remindersDispatched).toBe(0);
  });
});
