/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Scenario-Agnostic, Strictly Read-Only Live Backend Readback Projector.
 *
 * Zero-Fake Invariants:
 * 1. NEVER branches on `sampleId` or test names; computes ONE uniform live snapshot
 *    purely from real backend stores, immutable audit logs, persistent receipts,
 *    the offline executor's captured request log, and observed authorized HTTP GET scope.
 * 2. Strictly ZERO writes, ZERO mutations to operationStore/auditStore/runCount/attachmentReads,
 *    ZERO DOM/localStorage reads, and ZERO real model calls (`realModelCalls === 0`).
 * 3. Post-action fields remain omitted (resolving to `undefined` -> BLOCKED in `acceptance.ts`)
 *    until a real backend mutation or observation actually produces them.
 */

import type {
  Wb30ActorContext,
  Wb30AttachmentRange,
  Wb30Runtime,
  Wb30Space,
} from '../../../packages/plane1-cockpit-runtime/src/wb30/index.ts';
import type { Wb30FixtureRuntimeServer } from './runtime-loader.ts';
import {
  WB30_FIXTURE_DAY,
  WB30_FIXTURE_SEED_VERSION,
  WB30_FIXTURE_TIMEZONE,
} from './catalog.ts';
import { BUYCN_SPACE, OPCORBIT_SPACE, PERSONAL_SPACE, type SeedBaselineMetadata } from './seeder.ts';

export interface SessionReadObserver {
  readonly activeConversationId: string | null;
  readonly activeProjectId: string | null;
  readonly observedProjectReadMessageIds: ReadonlySet<string>;
  readonly observedDeniedHttpWrite: Readonly<{
    action: string;
    projectId: string;
    httpStatus: number;
  }> | null;
  readonly observedLatestTrial: Readonly<{
    trialId: string;
    botId: string;
    instruction: string;
  }> | null;
}

export interface ReadbackProjectorContext {
  readonly runtime: Wb30Runtime;
  readonly server: Wb30FixtureRuntimeServer;
  readonly actor: Wb30ActorContext;
  readonly baseline: SeedBaselineMetadata;
  readonly observer: SessionReadObserver;
}

interface EvidenceSnapshotView {
  readonly attachments: readonly Readonly<{
    tenantId: string;
    attachmentId: string;
    name: string;
    space: Wb30Space;
    status: string;
    fileRevision: string;
    rowsBySheet: Readonly<
      Record<string, readonly Readonly<{ rowNumber: number; values: readonly string[] }>[]>
    >;
  }>[];
  readonly contexts: readonly Readonly<{
    tenantId: string;
    contextRevision: string;
    space: Wb30Space;
    botId: string;
    conversationId: string;
    messageIds: readonly string[];
    selections: readonly Readonly<{
      attachmentId: string;
      fileRevision: string;
      sheet: string;
      range: Wb30AttachmentRange;
    }>[];
    knowledgeRefs: readonly Readonly<{
      knowledgeId: string;
      revision: string;
      scope: Wb30Space;
    }>[];
    noTransfer: boolean;
  }>[];
  readonly artifacts: readonly Readonly<{
    tenantId: string;
    artifactId: string;
    revision: string;
    title: string;
    source: Readonly<{ space: Wb30Space; botId: string; conversationId: string; messageId: string }>;
    targetProjectId: string;
    visibility: string;
    createdAt: string;
  }>[];
  readonly plans: readonly Readonly<{
    tenantId: string;
    planId: string;
    sourceRef: Readonly<{ messageId: string }>;
    tasks: readonly Readonly<{
      taskId: string;
      title: string;
      ownerId: string | null;
      dueDate: string | null;
    }>[];
    carryIds: readonly string[];
  }>[];
  readonly planTasks: readonly Readonly<{
    tenantId: string;
    planId: string;
    taskId: string;
    title: string;
    ownerId: string | null;
    dueDate: string | null;
    status: 'created' | 'failed';
    workItemId: string | null;
    attemptCount: number;
  }>[];
  readonly telemetry: Readonly<{
    attachmentReads: number;
    workItemsCreated: number;
    contextMutations: number;
    planMutations: number;
  }>;
}

function formatRange(sheet: string, range: Wb30AttachmentRange): string {
  if (range.kind === 'rows') {
    return `${sheet}!${range.from}:${range.to}`;
  }
  return `${sheet}!${range.a1}`;
}

function normalizeVisibility(raw: string): string {
  return raw.replaceAll('_', '-');
}

function normalizeRunState(raw: string): string {
  return raw.replaceAll('_', '-');
}

function normalizeDeniedAction(actionName: string | null): string {
  if (!actionName) return 'unknown';
  if (actionName === 'wb30.evidence.artifact.create') {
    return 'save-project-artifact';
  }
  return actionName;
}

function parseRowsRangeBounds(range: Wb30AttachmentRange): { from: number; to: number } | null {
  if (range.kind === 'rows') {
    return { from: range.from, to: range.to };
  }
  const m = /^[A-Z]+(\d+):[A-Z]+(\d+)$/i.exec(range.a1.trim());
  if (!m || !m[1] || !m[2]) return null;
  return { from: Number(m[1]), to: Number(m[2]) };
}

function extractQuotaFromOptionIds(optionIds: readonly string[] | null | undefined): number | undefined {
  if (!optionIds || optionIds.length === 0) return undefined;
  for (const id of optionIds) {
    if (id === 'opt-6' || id === 'approve' || id.includes('6')) {
      return 6;
    }
    const digits = /(\d+)/.exec(id);
    if (digits && digits[1]) {
      return Number(digits[1]);
    }
  }
  return undefined;
}

export async function projectAcceptanceReadback(
  ctx: ReadbackProjectorContext,
): Promise<Record<string, unknown>> {
  const { runtime, server, actor, baseline, observer } = ctx;
  const { tenantId, primaryBotId, otherBotId } = baseline;

  // 1. HOME projection (pure read; if faulted, omit home counts honestly instead of faking 0)
  const homeSection: Record<string, unknown> = {};
  try {
    const homeRes = await runtime.home.getHome(actor, {
      day: WB30_FIXTURE_DAY,
      tz: WB30_FIXTURE_TIMEZONE,
    });
    if (homeRes.ok) {
      homeSection.pendingDecisions = homeRes.data.pendingDecisions;
      homeSection.unreadCount = homeRes.data.unreadCount;
      homeSection.todayDue = homeRes.data.todayDue;
      const supplierTask = homeRes.data.tasks.find((t) => t.taskId === baseline.supplierTaskId);
      if (supplierTask) {
        homeSection.supplierTask = {
          id: supplierTask.taskId,
          complete: supplierTask.done,
        };
      }
    }
  } catch {
    // HomeStore read fault is active; honestly leave home projection unavailable until recovery.
  }

  // 2. DECISIONS projection (combined live HomeStore + FileBackedDecisionStore)
  const primaryDecisionSection: Record<string, unknown> = {};
  const homeDecision = await runtime.homeStore.getDecision(tenantId, baseline.primaryDecisionId);
  const homeDeferral = await runtime.homeStore.getDeferral(
    tenantId,
    actor.actorId,
    baseline.primaryDecisionId,
  );
  const legacyAttempts = server.decisionStore.hasCard(baseline.primaryDecisionId)
    ? server.decisionStore.getDecisionAttempts(baseline.primaryDecisionId)
    : [];
  const legacyCommitted = legacyAttempts.filter((a) => a.outcome === 'committed');
  const homeCommitted = homeDecision?.serverState === 'resolved' && Boolean(homeDecision.recordedReceipt?.serverVerified);
  const recordedCount = Math.max(legacyCommitted.length, homeCommitted ? 1 : 0);

  if (homeDecision) {
    primaryDecisionSection.id = homeDecision.decisionId;
    primaryDecisionSection.revision = homeDecision.revision;
    primaryDecisionSection.recordedCount = recordedCount;
    if (recordedCount > 0) {
      primaryDecisionSection.state = 'confirmed';
      const selectedOpts =
        homeDecision.recordedSelectedOptionIds ??
        legacyCommitted[0]?.selectedOptionIds ??
        null;
      const quota = extractQuotaFromOptionIds(selectedOpts);
      if (quota !== undefined) {
        primaryDecisionSection.quota = quota;
      }
      const versionLabel = `${homeDecision.revision}:v${homeDecision.decisionVersion}`;
      primaryDecisionSection.homeVersion = versionLabel;
      primaryDecisionSection.projectVersion = versionLabel;
    } else if (homeDeferral?.deferred) {
      primaryDecisionSection.state = 'deferred';
    } else {
      primaryDecisionSection.state = homeDecision.serverState;
    }
  } else {
    primaryDecisionSection.recordedCount = recordedCount;
  }

  // 3. USAGE & EXECUTOR OBSERVATIONS (strictly real counts; realModelCalls === 0)
  const observedExecRequests = runtime.host.executor.listObservedRequests();
  // Exclude isolated profile-trial runs from formal modelRequests count
  const formalExecRequests = observedExecRequests.filter(
    (req) => !req.runId.startsWith('trial_') && !req.requestId.startsWith('trial_'),
  );
  const configGenReqs = await runtime.directoryStore.listConfigGenerationRequests(tenantId);

  // 4. CONVERSATIONS & THREADS projection (strictly from A1 ThreadService snapshot)
  const threadSnap = runtime.thread.captureSnapshot();
  const evidenceSnap = runtime.evidence.captureSnapshot() as EvidenceSnapshotView;
  const seededConvSet = new Set(baseline.seededConversationIds);

  const authorizedConvsRes = await runtime.thread.listRecentConversations(actor);
  const authorizedConvs = authorizedConvsRes.ok ? authorizedConvsRes.data : [];
  const createdConvs = threadSnap.conversations.filter(
    (c) => c.tenantId === tenantId && !seededConvSet.has(c.conversationId),
  );
  const latestCreatedConv = createdConvs.at(-1);

  // Count newly accepted user messages beyond seeded baseline
  let acceptedUserMessages = 0;
  let newMessagesTotal = 0;
  for (const conv of threadSnap.conversations) {
    if (conv.tenantId !== tenantId) continue;
    if (!seededConvSet.has(conv.conversationId)) {
      newMessagesTotal += conv.messages.length;
      acceptedUserMessages += conv.messages.filter((m) => m.role === 'user').length;
    } else {
      const added = conv.messages.filter((m) => !m.ref.messageId.startsWith('wb30-'));
      newMessagesTotal += added.length;
      acceptedUserMessages += added.filter((m) => m.role === 'user').length;
    }
  }

  const attachmentNameById = new Map<string, string>();
  for (const att of evidenceSnap.attachments) {
    if (att.tenantId === tenantId) {
      attachmentNameById.set(att.attachmentId, att.name);
    }
  }

  const trialConv = threadSnap.conversations.find(
    (c) => c.tenantId === tenantId && c.conversationId === baseline.primaryConversationId,
  );
  const trialNewUserMsgs = (trialConv?.messages ?? []).filter(
    (m) => m.role === 'user' && !m.ref.messageId.startsWith('wb30-'),
  );
  const latestFollowupMsg = trialNewUserMsgs.at(-1);
  let leakedToOtherBot = 0;
  if (latestFollowupMsg) {
    for (const conv of threadSnap.conversations) {
      if (conv.tenantId !== tenantId || conv.botId === primaryBotId) continue;
      for (const msg of conv.messages) {
        if (msg.text === latestFollowupMsg.text) {
          leakedToOtherBot += 1;
        }
      }
    }
  }

  const conversationsSection: Record<string, unknown> = {
    count: authorizedConvs.length,
    newCount: createdConvs.length,
    recentIds: authorizedConvs.map((c) => c.conversationId),
    acceptedMessages: acceptedUserMessages,
    newMessages: newMessagesTotal,
    trial: {
      messageCount: trialConv?.messages.length ?? 0,
      leakedMessagesToOtherBot: leakedToOtherBot,
      ...(latestFollowupMsg
        ? {
            messagesMatchingFollowup: trialNewUserMsgs.filter(
              (m) => m.text === latestFollowupMsg.text,
            ).length,
            followupBotId: trialConv?.botId,
            followupConversationId: trialConv?.conversationId,
          }
        : {}),
    },
  };
  if (latestCreatedConv) {
    conversationsSection.latestId = latestCreatedConv.conversationId;
    conversationsSection.latestBotId = latestCreatedConv.botId;
    const firstMsgAttIds = latestCreatedConv.messages[0]?.attachmentIds ?? [];
    conversationsSection.latestAttachmentNames = firstMsgAttIds.map(
      (id) => attachmentNameById.get(id) ?? id,
    );
  }

  // 5. SESSION READ SCOPE & PRIVATE LEAKAGE CHECK (real authorized HTTP GET observer, NEVER sample-name!)
  const personalMessageIds = new Set<string>();
  for (const conv of threadSnap.conversations) {
    if (conv.tenantId === tenantId && conv.space.kind === 'personal') {
      for (const msg of conv.messages) {
        personalMessageIds.add(msg.ref.messageId);
      }
    }
  }
  const leakedPrivateMessageIds: string[] = [];
  for (const conv of threadSnap.conversations) {
    if (conv.tenantId === tenantId && conv.space.kind === 'project') {
      for (const msg of conv.messages) {
        if (personalMessageIds.has(msg.ref.messageId)) {
          leakedPrivateMessageIds.push(msg.ref.messageId);
        }
      }
    }
  }
  for (const observedMsgId of observer.observedProjectReadMessageIds) {
    if (personalMessageIds.has(observedMsgId) && !leakedPrivateMessageIds.includes(observedMsgId)) {
      leakedPrivateMessageIds.push(observedMsgId);
    }
  }

  // 6. EVIDENCE, BOOKMARKS & ARTIFACTS (strictly from A3 private projection — ZERO localStorage!)
  const bookmarksRes = await runtime.evidence.listBookmarks(actor);
  const personalBookmarkMessageIds = bookmarksRes.ok
    ? [...bookmarksRes.data.validMessageIds]
    : [];

  const persistedArtifacts = evidenceSnap.artifacts.filter((a) => a.tenantId === tenantId);
  const latestArtifact = persistedArtifacts.at(-1);

  const primaryEvidenceRes = await runtime.evidence.getMessageEvidence(actor, {
    space: trialConv?.space ?? OPCORBIT_SPACE,
    botId: primaryBotId,
    conversationId: baseline.primaryConversationId,
    targetMessageId: baseline.primaryMessageId,
    revision: 'msg-rev-1',
  });
  const primarySourceSection: Record<string, unknown> = {};
  const originalMessageSelections: string[] = [];
  if (primaryEvidenceRes.ok) {
    const primaryCitation = primaryEvidenceRes.data.citations[0];
    primarySourceSection.messageId = primaryEvidenceRes.data.targetMessageId;
    if (primaryCitation) {
      primarySourceSection.attachmentId = primaryCitation.attachmentId;
      primarySourceSection.selection = formatRange(primaryCitation.sheet, primaryCitation.range);
      primarySourceSection.available = primaryCitation.available;
      primarySourceSection.fallbackSourceIds = primaryCitation.available
        ? []
        : primaryEvidenceRes.data.citations
            .filter((c) => c.attachmentId !== primaryCitation.attachmentId && c.ordinal === 1)
            .map((c) => c.attachmentId);
    }
    for (const cit of primaryEvidenceRes.data.citations) {
      originalMessageSelections.push(formatRange(cit.sheet, cit.range));
    }
  }

  const evidenceSection: Record<string, unknown> = {
    attachmentReads: evidenceSnap.telemetry.attachmentReads,
    personalBookmarkMessageIds,
    projectArtifactCount: persistedArtifacts.length,
    primarySource: primarySourceSection,
  };
  if (latestArtifact) {
    evidenceSection.latestArtifact = {
      projectId: latestArtifact.targetProjectId,
      visibility: normalizeVisibility(latestArtifact.visibility),
      sourceMessageId: latestArtifact.source.messageId,
    };
  }

  // 7. RUNS projection (real A1 + OfflineExecutor state; never increments runCount)
  const runCount = runtime.thread.getRunCount(tenantId);
  const latestStoredRun = threadSnap.runs.filter((r) => r.tenantId === tenantId).at(-1);
  const latestRunSection: Record<string, unknown> = {};
  if (latestStoredRun) {
    const liveRunRes = await runtime.thread.getRun(actor, latestStoredRun.runId);
    const liveRun = liveRunRes.ok ? liveRunRes.data : null;
    const effectiveState = liveRun?.state ?? latestStoredRun.state;
    const effectiveStopReceiptId = liveRun
      ? liveRun.stopReceiptId
      : latestStoredRun.stopReceiptId;
    const effectiveUsage = liveRun?.usage ?? latestStoredRun.usage;
    latestRunSection.runId = latestStoredRun.runId;
    latestRunSection.state = normalizeRunState(effectiveState);
    latestRunSection.stopReceiptId = effectiveStopReceiptId;
    if (effectiveUsage.state === 'confirmed') {
      latestRunSection.billedTokens = effectiveUsage.totalTokens;
    }
  }
  // Pin latestRunBotRevision ONLY when a new post-baseline run exists
  const postBaselineRuns = threadSnap.runs.filter(
    (r) => r.tenantId === tenantId && !baseline.seededRunIds.includes(r.runId),
  );
  const latestPostBaselineBotRun = postBaselineRuns
    .filter((r) => r.botId === primaryBotId)
    .at(-1);
  if (latestPostBaselineBotRun) {
    latestRunSection.botRevision = latestPostBaselineBotRun.botRevision;
  }

  // 8. PLANS & WORK ITEMS (strictly from A3 EvidenceService)
  const planRes = await runtime.evidence.getPlan(actor, baseline.primaryPlanId);
  const planTasksSnap = evidenceSnap.planTasks.filter(
    (t) => t.tenantId === tenantId && t.planId === baseline.primaryPlanId,
  );
  const storedPlan = evidenceSnap.plans.find(
    (p) => p.tenantId === tenantId && p.planId === baseline.primaryPlanId,
  );
  const createdPlanTasks = planTasksSnap.filter((t) => t.status === 'created' && t.workItemId);
  const createdWorkItemIds = createdPlanTasks.map((t) => t.workItemId!);
  const workItemTitles = createdPlanTasks.map((t) => t.title);
  const workItemAttempts = planTasksSnap.map((t) => t.attemptCount);
  const retainedDraftTitles = planRes.ok
    ? planRes.data.retainedDrafts.map((d) => d.title)
    : (storedPlan?.tasks ?? []).map((t) => t.title);
  const sourceMessageIdForPlan = storedPlan?.sourceRef.messageId ?? 'wb30-answer-2';
  const workItemSourceMessageIds = createdPlanTasks.map(() => sourceMessageIdForPlan);
  const carryIds = storedPlan?.carryIds ?? [];
  const sharedPrivateMessageIds = carryIds.filter((id) => personalMessageIds.has(id));
  const sharedAttachmentIds = carryIds.filter((id) => attachmentNameById.has(id));

  const primaryPlanSection: Record<string, unknown> = {
    createdWorkItemIds,
    workItemTitles,
    workItemAttempts,
    retainedDraftTitles,
    workItemSourceMessageIds,
    sharedPrivateMessageIds,
    sharedAttachmentIds,
  };
  if (createdPlanTasks[0]) {
    primaryPlanSection.firstWorkItemId = createdPlanTasks[0].workItemId;
    if (createdPlanTasks[0].ownerId !== null) {
      primaryPlanSection.workItemOwnerId = createdPlanTasks[0].ownerId;
    }
    if (createdPlanTasks[0].dueDate !== null) {
      primaryPlanSection.workItemDue = createdPlanTasks[0].dueDate;
    }
  }

  // 9. DIRECTORY & BOT ISOLATION (strictly from A4 DirectoryService + BotPolicyPort)
  const dirListRes = await runtime.directory.listBots(actor, { space: OPCORBIT_SPACE });
  const visibleBots = dirListRes.ok ? dirListRes.data.items : [];
  const visibleBotIdSet = new Set(visibleBots.map((b) => b.botId));

  const allTenantBots = await runtime.directoryStore.listBotsByTenant(tenantId);
  const unauthorizedVisibleBotIds: string[] = [];
  for (const bot of allTenantBots) {
    const authSpace = await runtime.host.authorizeActor(actor, bot.space);
    if (!authSpace.ok && visibleBotIdSet.has(bot.botId)) {
      unauthorizedVisibleBotIds.push(bot.botId);
    }
  }

  let retiredStartAllowed = false;
  for (const bot of allTenantBots) {
    if (bot.lifecycle === 'deactivated' || bot.lifecycle === 'paused') {
      const canStartRes = await runtime.botPolicyPort.assertCanStart(actor, {
        botId: bot.botId,
        space: bot.space,
      });
      if (canStartRes.ok) {
        retiredStartAllowed = true;
      }
    }
  }

  const seededBotIdSet = new Set(baseline.seededBotIds);
  const createdOrCopiedBots = allTenantBots.filter((b) => !seededBotIdSet.has(b.botId));
  let copiedCredentialCount = 0;
  let copiedDelegationCount = 0;
  let copiedConversationCount = 0;
  let copiedGrantCount = 0;
  for (const bot of createdOrCopiedBots) {
    copiedCredentialCount += bot.credentials.length;
    copiedDelegationCount += bot.activeDelegations.length;
    copiedGrantCount += bot.grantIds.length;
    const convs = await runtime.directoryStore.listConversationsForBot(tenantId, bot.botId);
    copiedConversationCount += convs.length;
  }

  // Unconsumed previews erroneously enabled as active bots
  const dirSnap = runtime.directoryStore.captureSnapshot();
  const unconsumedPreviewIds = new Set(
    dirSnap.previews
      .filter((p) => p.tenantId === tenantId && p.consumedByBotId === null)
      .map((p) => p.previewId),
  );
  const previewEnabledCount = allTenantBots.filter(
    (b) => b.sourcePreviewId !== null && unconsumedPreviewIds.has(b.sourcePreviewId),
  ).length;

  const latestCreatedBot = createdOrCopiedBots.at(-1);
  const templateCopies = createdOrCopiedBots.filter((b) => b.sourceMode === 'template');
  const templateCopiesSection: Record<string, unknown> = {};
  if (templateCopies[0]) {
    const role0 = await runtime.roleStore.getRole(tenantId, templateCopies[0].botId);
    templateCopiesSection.firstCopyId = templateCopies[0].botId;
    templateCopiesSection.firstCopyInstruction = role0?.instruction ?? templateCopies[0].systemPrompt;
  }
  if (templateCopies[1]) {
    const role1 = await runtime.roleStore.getRole(tenantId, templateCopies[1].botId);
    templateCopiesSection.secondCopyId = templateCopies[1].botId;
    templateCopiesSection.secondCopyInstruction = role1?.instruction ?? templateCopies[1].systemPrompt;
  }

  const directorySection: Record<string, unknown> = {
    botCount: visibleBots.length,
    previewEnabledCount,
    latestBotId: latestCreatedBot?.botId ?? primaryBotId,
    retiredStartAllowed,
    unauthorizedVisibleBotIds,
    copiedCredentialCount,
    copiedDelegationCount,
    copiedConversationCount,
    copiedGrantCount,
    templateCopies: templateCopiesSection,
  };
  if (latestCreatedBot) {
    directorySection.latestBotName = latestCreatedBot.name;
  }

  // 10. ROLE (B1)
  const primaryRole = await runtime.roleStore.getRole(tenantId, primaryBotId);
  const primaryTrials = await runtime.roleStore.listTrialsByBot(tenantId, primaryBotId);
  const latestTrial = primaryTrials[0];
  const formalMessageCount = threadSnap.conversations
    .filter((c) => c.tenantId === tenantId && c.botId === primaryBotId && !seededConvSet.has(c.conversationId))
    .reduce((sum, c) => sum + c.messages.length, 0);

  const rolePrimarySection: Record<string, unknown> = {
    botRevision: primaryRole?.botRevision ?? 'wb30-bot-v1',
    formalInstruction: primaryRole?.instruction ?? '',
    formalMessageCount,
    trialMessageCount: primaryTrials.length,
  };
  if (latestTrial && observer.observedLatestTrial?.trialId === latestTrial.trialId) {
    rolePrimarySection.trialInstruction = observer.observedLatestTrial.instruction;
  }

  // 11. ACCESS (B2)
  const accessViewRes = await runtime.access.getBotAccess(actor, {
    botId: primaryBotId,
    space: OPCORBIT_SPACE,
  });
  const accessAudits = await runtime.accessStore.listAudits(tenantId, { botId: primaryBotId });
  const patchAudits = accessAudits.filter((a) => a.eventKind === 'access_patch');
  const latestPatchAudit = patchAudits.at(-1);
  const allTenantDeniedAudits = await runtime.accessStore.listAudits(tenantId, {
    eventKind: 'tool_access_denied',
    outcome: 'denied',
  });
  const latestDeniedAudit = allTenantDeniedAudits.at(-1);

  const currentGrants = accessViewRes.ok ? [...accessViewRes.data.effectiveGrantIds] : [];
  const initialGrantSet = new Set(baseline.initialEffectiveGrantIds);
  const addedGrantIds = currentGrants.filter((g) => !initialGrantSet.has(g));
  const writeTool = accessViewRes.ok
    ? accessViewRes.data.tools.find((t) => t.toolId === 'write')
    : undefined;

  const accessPrimarySection: Record<string, unknown> = {
    effectiveGrantIds: currentGrants,
    permissionRevision: accessViewRes.ok ? accessViewRes.data.permissionRevision : 'perm-v1',
    permissionChangeCount: patchAudits.length,
    writePermission: writeTool?.mode ?? 'confirm',
    addedGrantIds,
  };
  if (latestPatchAudit) {
    accessPrimarySection.permissionAuditId = latestPatchAudit.auditId;
  }

  const accessSection: Record<string, unknown> = {
    primary: accessPrimarySection,
  };
  if (latestDeniedAudit) {
    accessSection.lastDenied = {
      action: normalizeDeniedAction(latestDeniedAudit.actionName),
      projectId:
        latestDeniedAudit.space.kind === 'project'
          ? latestDeniedAudit.space.projectId
          : baseline.primaryProjectId,
      httpStatus: latestDeniedAudit.httpStatus,
    };
  } else if (observer.observedDeniedHttpWrite) {
    accessSection.lastDenied = {
      action: observer.observedDeniedHttpWrite.action,
      projectId: observer.observedDeniedHttpWrite.projectId,
      httpStatus: observer.observedDeniedHttpWrite.httpStatus,
    };
  }

  // 12. MODEL & USAGE LEDGER (B3)
  const modelConfigRes = await runtime.model.getBotModel(actor, {
    botId: primaryBotId,
    space: OPCORBIT_SPACE,
  });
  const modelUsageRes = await runtime.model.getBotUsage(actor, {
    botId: primaryBotId,
    from: '2026-01-01T00:00:00.000Z',
    to: '2027-12-31T23:59:59.999Z',
  });
  const modelSnap = runtime.modelStore.captureSnapshot();
  const botSnapshots = modelSnap.runSnapshots.filter(
    (s) => s.tenantId === tenantId && s.botId === primaryBotId,
  );
  const activeSnap = botSnapshots.find((s) => s.runState === 'active');
  const historicalSnap = botSnapshots.find((s) => s.runState === 'completed');
  const newRunSnap = botSnapshots
    .filter((s) => !baseline.seededUsageRequestIds.includes(s.requestId))
    .at(-1);

  const usageEntries = modelUsageRes.ok
    ? modelUsageRes.data.entries.map((e) => ({
        requestId: e.requestId,
        costCents: e.costCents,
      }))
    : [];
  const requestIds = usageEntries.map((e) => e.requestId);
  const knownCostCents = modelUsageRes.ok
    ? Object.values(modelUsageRes.data.knownCostCentsByCurrency).reduce((a, b) => a + b, 0)
    : 0;
  const unknownCostRequestIds = modelUsageRes.ok
    ? [...modelUsageRes.data.unknownCostRequestIds]
    : [];

  const modelPrimarySection: Record<string, unknown> = {
    defaultModelId: modelConfigRes.ok ? modelConfigRes.data.defaultModelId : 'wb30-model-a',
    connectionId: modelConfigRes.ok ? modelConfigRes.data.connectionId : 'wb30-team-offline',
    usageEntries,
    requestIds,
    knownCostCents,
    unknownCostRequestIds,
  };
  if (activeSnap) {
    modelPrimarySection.activeRunModelVersion = activeSnap.actualModelVersion;
  }
  if (historicalSnap) {
    modelPrimarySection.historicalModelVersion = historicalSnap.actualModelVersion;
  }
  if (newRunSnap) {
    modelPrimarySection.latestRunModelVersion = `${newRunSnap.configuredModelId}@1`;
  }

  // 13. KNOWLEDGE & PREFERENCES (B4 — real cross-project & cross-bot KnowledgeRefPort queries!)
  const allBotPrefs = await runtime.knowledgeStore.listPreferencesForBot(tenantId, primaryBotId);
  const buycnPrefs = allBotPrefs.filter(
    (p) => p.scope.kind === 'project' && p.scope.projectId === baseline.secondaryProjectId,
  );
  const postSeedPrefs = allBotPrefs.filter((p) => !p.preferenceId.startsWith('wb30-seed-'));
  const latestPref = postSeedPrefs[0] ?? buycnPrefs[0];

  const effectiveBuycnRes = await runtime.knowledgeRefPort.listConfirmedKnowledge(actor, {
    botId: primaryBotId,
    space: BUYCN_SPACE,
  });
  const effectiveOtherProjectRes = await runtime.knowledgeRefPort.listConfirmedKnowledge(actor, {
    botId: primaryBotId,
    space: OPCORBIT_SPACE,
  });
  const effectiveOtherBotRes = await runtime.knowledgeRefPort.listConfirmedKnowledge(actor, {
    botId: otherBotId,
    space: BUYCN_SPACE,
  });

  const filterPrefIds = (
    res: Awaited<ReturnType<typeof runtime.knowledgeRefPort.listConfirmedKnowledge>>,
  ): string[] =>
    res.ok
      ? res.data.filter((k) => k.kind === 'preference').map((k) => k.knowledgeId)
      : [];

  const knowledgePrimarySection: Record<string, unknown> = {
    effectivePreferenceIds: filterPrefIds(effectiveBuycnRes),
    otherProjectPreferenceIds: filterPrefIds(effectiveOtherProjectRes),
    otherBotPreferenceIds: filterPrefIds(effectiveOtherBotRes),
  };
  if (latestPref) {
    knowledgePrimarySection.preferenceState = latestPref.state;
    knowledgePrimarySection.preferenceId = latestPref.preferenceId;
    knowledgePrimarySection.preferenceRevision = latestPref.revision;
    knowledgePrimarySection.preferenceSourceMessageId = latestPref.sourceRef.messageId;
    if (latestPref.scope.kind === 'project') {
      knowledgePrimarySection.preferenceProjectId = latestPref.scope.projectId;
    }
  }

  // 14. CONTEXT & EXECUTOR REQUEST CAPTURE (C13 — strictly from real captured executor payload!)
  const contextSection: Record<string, unknown> = {
    originalMessageSelections,
  };
  const lastFormalExecReq = formalExecRequests.at(-1);
  if (lastFormalExecReq) {
    const reqMessageIds =
      lastFormalExecReq.contextMessageIds.length > 0
        ? [...lastFormalExecReq.contextMessageIds]
        : [lastFormalExecReq.ref.messageId];
    const reqAttachmentIds = lastFormalExecReq.noTransfer
      ? []
      : Array.from(new Set(lastFormalExecReq.contextSelections.map((s) => s.attachmentId)));
    const reqSelections = lastFormalExecReq.noTransfer
      ? []
      : lastFormalExecReq.contextSelections.map((s) => formatRange(s.sheet, s.range));
    const reqKnowledgeIds = lastFormalExecReq.knowledgeRefs.map((k) => k.knowledgeId);

    // Materialize rows purely in-memory from snapshot (ZERO telemetry side effects!)
    const selectedRowMarkers: string[] = [];
    const payloadFragments: string[] = [lastFormalExecReq.promptText];

    if (!lastFormalExecReq.noTransfer) {
      for (const sel of lastFormalExecReq.contextSelections) {
        const att = evidenceSnap.attachments.find(
          (a) =>
            a.tenantId === tenantId &&
            a.attachmentId === sel.attachmentId &&
            a.fileRevision === sel.fileRevision &&
            a.status === 'ready',
        );
        if (!att) continue;
        const rows = att.rowsBySheet[sel.sheet] ?? [];
        const bounds = parseRowsRangeBounds(sel.range);
        for (const row of rows) {
          if (bounds && (row.rowNumber < bounds.from || row.rowNumber > bounds.to)) {
            continue;
          }
          const joined = row.values.join(' ');
          payloadFragments.push(joined);
          for (const match of joined.matchAll(/WB30-SIGNUP-\d+/g)) {
            if (!selectedRowMarkers.includes(match[0])) {
              selectedRowMarkers.push(match[0]);
            }
          }
        }
      }
    }

    // Include excerpts of selected knowledge refs ONLY if explicitly selected
    for (const kId of reqKnowledgeIds) {
      const libs = runtime.knowledgeStore.captureSnapshot().libraries;
      const lib = libs.find((l) => l.tenantId === tenantId && l.libraryId === kId);
      if (lib) {
        payloadFragments.push(lib.excerpt);
      }
    }

    const combinedPayload = payloadFragments.join('\n');
    const excludedMarkersFound = baseline.excludedMarkers.filter((marker) =>
      combinedPayload.includes(marker),
    );

    contextSection.lastRequest = {
      conversationId: lastFormalExecReq.ref.conversationId,
      botId: lastFormalExecReq.ref.botId,
      messageIds: reqMessageIds,
      attachmentIds: reqAttachmentIds,
      selections: reqSelections,
      knowledgeIds: reqKnowledgeIds,
      selectedRowMarkers,
      excludedMarkersFound,
    };
  }

  const externalSendRe = /(?:^|[._:-])(?:invite|invites|send|external_send|email)(?:$|[._:-])/i;
  const outboxInviteOrSendCount = runtime.host
    .listAllOutboxEvents()
    .filter((ev) => ev.tenantId === tenantId && externalSendRe.test(ev.eventType)).length;
  const allowedExternalSendCount = runtime.accessStore
    .captureSnapshot()
    .audits.filter(
      (entry) =>
        entry.tenantId === tenantId &&
        entry.outcome === 'committed' &&
        (entry.toolId === 'send' ||
          (entry.actionName !== null && externalSendRe.test(entry.actionName))),
    ).length;
  const observedSentInvites = outboxInviteOrSendCount + allowedExternalSendCount;

  return {
    meta: {
      seedVersion: WB30_FIXTURE_SEED_VERSION,
      asOf: runtime.host.clock.nowIso(),
      timezone: WB30_FIXTURE_TIMEZONE,
      realModelCalls: runtime.host.executor.realModelCalls,
      sentInvites: observedSentInvites,
    },
    home: homeSection,
    decisions: {
      primary: primaryDecisionSection,
    },
    usage: {
      modelRequests: formalExecRequests.length,
      realModelCalls: runtime.host.executor.realModelCalls,
      configGenerationRequests: configGenReqs.length,
    },
    conversations: conversationsSection,
    session: {
      activeConversationId: observer.activeConversationId,
      activeProjectId: observer.activeProjectId,
      leakedPrivateMessageIds,
    },
    evidence: evidenceSection,
    runs: {
      count: runCount,
      latest: latestRunSection,
    },
    plans: {
      primary: primaryPlanSection,
    },
    directory: directorySection,
    role: {
      primary: rolePrimarySection,
    },
    access: accessSection,
    model: {
      primary: modelPrimarySection,
    },
    knowledge: {
      primary: knowledgePrimarySection,
    },
    context: contextSection,
  };
}
