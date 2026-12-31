/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Canonical 29-sample catalog, isolated port allocations (`45101`-`45129`),
 * RFC 6901 readback pointer mappings, and initial/post-action field type specs
 * for OOH-WB1230-BE Wave C-1 acceptance fixtures.
 */

export const WB30_FIXTURE_SEED_VERSION = 'wb30-c1-seed-v1' as const;
export const WB30_FIXTURE_CLOCK_ISO = '2026-12-31T01:00:00.000Z' as const;
export const WB30_FIXTURE_TIMEZONE = 'Asia/Shanghai' as const;
export const WB30_FIXTURE_DAY = '2026-12-31' as const;

export const WB30_READBACK_PATH = '/__acceptance/readback' as const;

export const WB30_PROTECTED_WEB_PORTS: ReadonlySet<number> = new Set([3030, 3039, 3049]);
export const WB30_PROTECTED_PG_PORTS: ReadonlySet<number> = new Set([5432, 54330, 54339]);

export const WB30_CLUSTER_NEXT_PORT = 45100;
export const WB30_CLUSTER_PG_PORT = 54342;
export const WB30_PREVIEW_WEB_PORT = 3041;
export const WB30_PREVIEW_RUNTIME_PORT = 19549;
export const WB30_PREVIEW_PG_PORT = 54341;

export const WB30_TENANT_ID = 'wb30-tenant' as const;
export const WB30_OWNER_ACTOR_ID = 'wb30-owner' as const;
export const WB30_MANAGER_ACTOR_ID = 'wb30-manager' as const;
export const WB30_PROJECT_OPCORBIT = 'wb30-opcorbit' as const;
export const WB30_PROJECT_BUYCN = 'wb30-buycn' as const;
export const WB30_PROJECT_UNAUTHORIZED = 'wb30-secret-project' as const;

export const WB30_BOT_RESEARCHER = 'wb30-researcher' as const;
export const WB30_BOT_ENGINEER = 'wb30-engineer' as const;
export const WB30_BOT_PM = 'wb30-pm' as const;
export const WB30_BOT_COS = 'wb30-cos' as const;
export const WB30_BOT_RETIRED = 'wb30-retired' as const;
export const WB30_BOT_UNAUTHORIZED = 'wb30-unauthorized' as const;

export type Wb30FieldValueType =
  | 'number'
  | 'string'
  | 'boolean'
  | 'string[]'
  | 'number[]'
  | 'usageEntries';

export type Wb30FieldStage = 'initial' | 'post_action';

export interface Wb30ReadbackFieldSpec {
  readonly pointer: string;
  readonly type: Wb30FieldValueType;
  readonly nullable: boolean;
  readonly stage: Wb30FieldStage;
  readonly description: string;
}

export type Wb30FaultPlan =
  | 'none'
  | 'h01_empty'
  | 'h01_first_home_read_error'
  | 'h02_expired_version'
  | 'c01_first_send_failure'
  | 'c03_attachment_unavailable'
  | 'c04_observable_stop_window'
  | 'c04_first_stop_failure'
  | 'c05_partial_second_task_failure'
  | 'c05_prototype_readonly_plan'
  | 'b09_competing_writer_conflict'
  | 'b10_denied_artifact_write'
  | 'b10_prototype_readonly_access'
  | 'b11_model_b_unavailable'
  | 'c13_no_transfer';

export interface Wb30SampleSpec {
  readonly index: number;
  readonly sampleId: string;
  readonly pageId: string;
  readonly variant: string;
  readonly port: number;
  readonly runtimePort: number;
  readonly dbName: string;
  readonly faultPlan: Wb30FaultPlan;
  readonly description: string;
  readonly fieldSpecs: Readonly<Record<string, Wb30ReadbackFieldSpec>>;
}

export interface Wb30TargetEntry {
  readonly origin: string;
  readonly readback: {
    readonly path: typeof WB30_READBACK_PATH;
    readonly fields: Readonly<Record<string, string>>;
  };
}

function f(
  pointer: string,
  type: Wb30FieldValueType,
  stage: Wb30FieldStage,
  description: string,
  nullable = false,
): Wb30ReadbackFieldSpec {
  return Object.freeze({ pointer, type, nullable, stage, description });
}

const RAW_WB30_SAMPLE_CATALOG: readonly Wb30SampleSpec[] = [
  {
    index: 1,
    sampleId: 'H01-main',
    pageId: 'H01',
    variant: 'main',
    port: 45101,
    runtimePort: 45201,
    dbName: 'wb30_s01_h01_main',
    faultPlan: 'none',
    description: 'Home overview with 6 unread, 2 pending decisions, 2 today due, supplier task unchecked',
    fieldSpecs: {
      pendingDecisions: f('/home/pendingDecisions', 'number', 'initial', 'Count of pending decisions'),
      unreadCount: f('/home/unreadCount', 'number', 'initial', 'Count of unread inbox items'),
      todayDue: f('/home/todayDue', 'number', 'initial', 'Count of tasks due today in Asia/Shanghai'),
      supplierTaskId: f('/home/supplierTask/id', 'string', 'initial', 'Original supplier task ID'),
      supplierComplete: f('/home/supplierTask/complete', 'boolean', 'initial', 'Completion flag on supplier task'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model request counter'),
    },
  },
  {
    index: 2,
    sampleId: 'H01-empty',
    pageId: 'H01',
    variant: 'empty',
    port: 45102,
    runtimePort: 45202,
    dbName: 'wb30_s02_h01_empty',
    faultPlan: 'h01_empty',
    description: 'Home overview with 0 pending decisions and 6 unread updates',
    fieldSpecs: {
      pendingDecisions: f('/home/pendingDecisions', 'number', 'initial', 'Zero pending decisions'),
      unreadCount: f('/home/unreadCount', 'number', 'initial', 'Six unread updates retained'),
    },
  },
  {
    index: 3,
    sampleId: 'H01-error',
    pageId: 'H01',
    variant: 'error',
    port: 45103,
    runtimePort: 45203,
    dbName: 'wb30_s03_h01_error',
    faultPlan: 'h01_first_home_read_error',
    description: 'Home overview fails first GET /home with 503 then recovers cleanly on retry',
    fieldSpecs: {
      pendingDecisions: f('/home/pendingDecisions', 'number', 'post_action', 'Pending decisions after retry'),
      unreadCount: f('/home/unreadCount', 'number', 'post_action', 'Unread count after retry'),
      todayDue: f('/home/todayDue', 'number', 'post_action', 'Today due count after retry'),
    },
  },
  {
    index: 4,
    sampleId: 'H02-main',
    pageId: 'H02',
    variant: 'main',
    port: 45104,
    runtimePort: 45204,
    dbName: 'wb30_s04_h02_main',
    faultPlan: 'none',
    description: 'Decision drawer with verified original source, personal deferral, and idempotent confirmation',
    fieldSpecs: {
      decisionId: f('/decisions/primary/id', 'string', 'initial', 'Primary decision card ID'),
      decisionState: f('/decisions/primary/state', 'string', 'initial', 'Live decision state'),
      decisionsRecorded: f('/decisions/primary/recordedCount', 'number', 'initial', 'Committed decisions count'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent (must stay 0)'),
      quota: f('/decisions/primary/quota', 'number', 'post_action', 'Committed trial quota from selected option'),
      homeDecisionVersion: f('/decisions/primary/homeVersion', 'string', 'post_action', 'Home projection version'),
      projectDecisionVersion: f('/decisions/primary/projectVersion', 'string', 'post_action', 'Project projection version'),
    },
  },
  {
    index: 5,
    sampleId: 'H02-expired',
    pageId: 'H02',
    variant: 'expired',
    port: 45105,
    runtimePort: 45205,
    dbName: 'wb30_s05_h02_expired',
    faultPlan: 'h02_expired_version',
    description: 'Decision version advances v1 -> v2 server-side so stale confirmation rejects without recording',
    fieldSpecs: {
      decisionRevision: f('/decisions/primary/revision', 'string', 'initial', 'Current authoritative decision revision'),
      decisionsRecorded: f('/decisions/primary/recordedCount', 'number', 'initial', 'Committed decisions count'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent (must stay 0)'),
    },
  },
  {
    index: 6,
    sampleId: 'C01-main',
    pageId: 'C01',
    variant: 'main',
    port: 45106,
    runtimePort: 45206,
    dbName: 'wb30_s06_c01_main',
    faultPlan: 'none',
    description: 'New isolated conversation creation with per-bot draft isolation and synthetic attachment',
    fieldSpecs: {
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
      conversationCount: f('/conversations/count', 'number', 'initial', 'Authorized conversation count'),
      recentConversationIds: f('/conversations/recentIds', 'string[]', 'initial', 'Recent authorized conversation IDs'),
      attachmentReads: f('/evidence/attachmentReads', 'number', 'initial', 'Attachment read telemetry count'),
      latestConversationId: f('/conversations/latestId', 'string', 'post_action', 'Newly created conversation ID'),
      latestBotId: f('/conversations/latestBotId', 'string', 'post_action', 'Bot ID of newest accepted conversation'),
      latestAttachmentNames: f('/conversations/latestAttachmentNames', 'string[]', 'post_action', 'Attachment names on newest conversation'),
    },
  },
  {
    index: 7,
    sampleId: 'C01-sendFailure',
    pageId: 'C01',
    variant: 'sendFailure',
    port: 45107,
    runtimePort: 45207,
    dbName: 'wb30_s07_c01_send_failure',
    faultPlan: 'c01_first_send_failure',
    description: 'First conversation creation rejected server-side with zero new conversations and zero accepted messages',
    fieldSpecs: {
      newConversationCount: f('/conversations/newCount', 'number', 'initial', 'Count of newly created conversations'),
      acceptedMessages: f('/conversations/acceptedMessages', 'number', 'initial', 'Count of accepted new messages'),
    },
  },
  {
    index: 8,
    sampleId: 'C02-main',
    pageId: 'C02',
    variant: 'main',
    port: 45108,
    runtimePort: 45208,
    dbName: 'wb30_s08_c02_main',
    faultPlan: 'none',
    description: 'Two-turn trial conversation with private bookmarks, project artifact save, branches, and followup deduplication',
    fieldSpecs: {
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
      projectArtifactCount: f('/evidence/projectArtifactCount', 'number', 'initial', 'Persisted project artifact count'),
      messageCount: f('/conversations/trial/messageCount', 'number', 'initial', 'Messages in wb30-trial-chat'),
      personalBookmarkMessageIds: f('/evidence/personalBookmarkMessageIds', 'string[]', 'initial', 'Private bookmarks from A3 projection'),
      artifactProjectId: f('/evidence/latestArtifact/projectId', 'string', 'post_action', 'Target project ID of saved artifact'),
      artifactVisibility: f('/evidence/latestArtifact/visibility', 'string', 'post_action', 'Visibility of saved artifact'),
      artifactSourceMessageId: f('/evidence/latestArtifact/sourceMessageId', 'string', 'post_action', 'Source message ID of saved artifact'),
      messagesMatchingFollowup: f('/conversations/trial/messagesMatchingFollowup', 'number', 'post_action', 'Followup messages accepted in trial chat'),
      followupBotId: f('/conversations/trial/followupBotId', 'string', 'post_action', 'Bot ID receiving followup'),
      followupConversationId: f('/conversations/trial/followupConversationId', 'string', 'post_action', 'Conversation ID receiving followup'),
      leakedMessagesToOtherBot: f('/conversations/trial/leakedMessagesToOtherBot', 'number', 'initial', 'Cross-bot leaked message count'),
    },
  },
  {
    index: 9,
    sampleId: 'C03-main',
    pageId: 'C03',
    variant: 'main',
    port: 45109,
    runtimePort: 45209,
    dbName: 'wb30_s09_c03_main',
    faultPlan: 'none',
    description: 'Evidence drawer with two citations and exact sheet/range selection bound to wb30-answer-1',
    fieldSpecs: {
      sourceMessageId: f('/evidence/primarySource/messageId', 'string', 'initial', 'Target message ID for evidence'),
      sourceAttachmentId: f('/evidence/primarySource/attachmentId', 'string', 'initial', 'Primary cited attachment ID'),
      sourceSelection: f('/evidence/primarySource/selection', 'string', 'initial', 'Primary cited sheet!range selection'),
      newMessages: f('/conversations/newMessages', 'number', 'initial', 'Newly submitted messages count'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
    },
  },
  {
    index: 10,
    sampleId: 'C03-unavailable',
    pageId: 'C03',
    variant: 'unavailable',
    port: 45110,
    runtimePort: 45210,
    dbName: 'wb30_s10_c03_unavailable',
    faultPlan: 'c03_attachment_unavailable',
    description: 'Cited attachment unavailable with decoy stale summary proving zero fallback substitution',
    fieldSpecs: {
      sourceMessageId: f('/evidence/primarySource/messageId', 'string', 'initial', 'Original answer message ID'),
      sourceAttachmentId: f('/evidence/primarySource/attachmentId', 'string', 'initial', 'Original unavailable attachment ID'),
      sourceAvailable: f('/evidence/primarySource/available', 'boolean', 'initial', 'Availability flag (must be false)'),
      fallbackSourceIds: f('/evidence/primarySource/fallbackSourceIds', 'string[]', 'initial', 'Substituted fallback source IDs (must be [])'),
    },
  },
  {
    index: 11,
    sampleId: 'C04-main',
    pageId: 'C04',
    variant: 'main',
    port: 45111,
    runtimePort: 45211,
    dbName: 'wb30_s11_c04_main',
    faultPlan: 'c04_observable_stop_window',
    description: 'Async offline run with observable stopping transition window and persistent 137-token stop receipt',
    fieldSpecs: {
      runCount: f('/runs/count', 'number', 'initial', 'Accepted runs count'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
      runId: f('/runs/latest/runId', 'string', 'post_action', 'Latest accepted run ID'),
      runState: f('/runs/latest/state', 'string', 'post_action', 'Live run state (running/stopping/stopped)'),
      stopReceiptId: f('/runs/latest/stopReceiptId', 'string', 'post_action', 'Persistent stop receipt ID (null while stopping)', true),
      billedTokens: f('/runs/latest/billedTokens', 'number', 'post_action', 'Confirmed synthetic token count (137)'),
    },
  },
  {
    index: 12,
    sampleId: 'C04-failure',
    pageId: 'C04',
    variant: 'failure',
    port: 45112,
    runtimePort: 45212,
    dbName: 'wb30_s12_c04_failure',
    faultPlan: 'c04_first_stop_failure',
    description: 'Pre-seeded wb30-stop-original fails first stop with stop-failed then succeeds on retry reusing same runId',
    fieldSpecs: {
      runId: f('/runs/latest/runId', 'string', 'initial', 'Pre-seeded run ID (wb30-stop-original)'),
      runCount: f('/runs/count', 'number', 'initial', 'Total accepted runs (remains 1)'),
      runState: f('/runs/latest/state', 'string', 'initial', 'Live run state (running -> stop-failed -> stopped)'),
      stopReceiptId: f('/runs/latest/stopReceiptId', 'string', 'initial', 'Persistent stop receipt ID (null until stopped)', true),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 13,
    sampleId: 'C05-main',
    pageId: 'C05',
    variant: 'main',
    port: 45113,
    runtimePort: 45213,
    dbName: 'wb30_s13_c05_main',
    faultPlan: 'none',
    description: 'Three-task artifact plan creating two selected items and retaining third draft with zero private leak',
    fieldSpecs: {
      createdWorkItemIds: f('/plans/primary/createdWorkItemIds', 'string[]', 'initial', 'Created work item IDs'),
      workItemTitles: f('/plans/primary/workItemTitles', 'string[]', 'initial', 'Created work item titles'),
      workItemOwnerId: f('/plans/primary/workItemOwnerId', 'string', 'post_action', 'Owner ID of edited first created work item'),
      workItemDue: f('/plans/primary/workItemDue', 'string', 'post_action', 'Due timestamp of edited first created work item'),
      retainedDraftTitles: f('/plans/primary/retainedDraftTitles', 'string[]', 'initial', 'Retained draft task titles'),
      workItemSourceMessageIds: f('/plans/primary/workItemSourceMessageIds', 'string[]', 'initial', 'Source message IDs for created work items'),
      sharedPrivateMessageIds: f('/plans/primary/sharedPrivateMessageIds', 'string[]', 'initial', 'Leaked private chat message IDs (must be [])'),
      sharedAttachmentIds: f('/plans/primary/sharedAttachmentIds', 'string[]', 'initial', 'Leaked unselected attachment IDs (must be [])'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 14,
    sampleId: 'C05-partial',
    pageId: 'C05',
    variant: 'partial',
    port: 45114,
    runtimePort: 45214,
    dbName: 'wb30_s14_c05_partial',
    faultPlan: 'c05_partial_second_task_failure',
    description: 'Second plan task fails attempt 1 and succeeds on retry with attemptCounts [1, 2] preserving firstWorkItemId',
    fieldSpecs: {
      firstWorkItemId: f('/plans/primary/firstWorkItemId', 'string', 'post_action', 'Stable workItemId of first task'),
      workItemTitles: f('/plans/primary/workItemTitles', 'string[]', 'initial', 'Titles of created work items'),
      workItemAttempts: f('/plans/primary/workItemAttempts', 'number[]', 'initial', 'Attempt count per submitted task row'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 15,
    sampleId: 'C05-prototype',
    pageId: 'C05',
    variant: 'prototype',
    port: 45115,
    runtimePort: 45215,
    dbName: 'wb30_s15_c05_prototype',
    faultPlan: 'c05_prototype_readonly_plan',
    description: 'Prototype plan capability disabled; zero work items created and zero model calls',
    fieldSpecs: {
      createdWorkItemIds: f('/plans/primary/createdWorkItemIds', 'string[]', 'initial', 'Empty created work items list'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 16,
    sampleId: 'B06-main',
    pageId: 'B06',
    variant: 'main',
    port: 45116,
    runtimePort: 45216,
    dbName: 'wb30_s16_b06_main',
    faultPlan: 'none',
    description: 'Bot directory with active, retired, template, and unauthorized bots verifying strict authorization projection',
    fieldSpecs: {
      retiredStartAllowed: f('/directory/retiredStartAllowed', 'boolean', 'initial', 'Policy check whether deactivated bot can start'),
      unauthorizedVisibleBotIds: f('/directory/unauthorizedVisibleBotIds', 'string[]', 'initial', 'Unauthorized bots leaked into directory listing'),
      latestBotId: f('/directory/latestBotId', 'string', 'initial', 'Primary authorized active bot ID'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
    },
  },
  {
    index: 17,
    sampleId: 'B07-main',
    pageId: 'B07',
    variant: 'main',
    port: 45117,
    runtimePort: 45217,
    dbName: 'wb30_s17_b07_main',
    faultPlan: 'none',
    description: 'Bot creation via description/template/blank with preview isolation and zero credential/grant inheritance',
    fieldSpecs: {
      botCount: f('/directory/botCount', 'number', 'initial', 'Authorized bot count in directory'),
      configGenerationRequests: f('/usage/configGenerationRequests', 'number', 'initial', 'Dedicated offline config-generation request counter'),
      previewEnabledCount: f('/directory/previewEnabledCount', 'number', 'initial', 'Unconsumed preview drafts enabled as active bots (must be 0)'),
      latestBotName: f('/directory/latestBotName', 'string', 'post_action', 'Name of most recently persisted bot'),
      copiedCredentialCount: f('/directory/copiedCredentialCount', 'number', 'initial', 'Inherited credentials on created/copied bots'),
      copiedDelegationCount: f('/directory/copiedDelegationCount', 'number', 'initial', 'Inherited delegations on created/copied bots'),
      copiedConversationCount: f('/directory/copiedConversationCount', 'number', 'initial', 'Inherited conversations on created/copied bots'),
      copiedGrantCount: f('/directory/copiedGrantCount', 'number', 'initial', 'Inherited grants on created/copied bots'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 18,
    sampleId: 'B07-templateCopies',
    pageId: 'B07',
    variant: 'templateCopies',
    port: 45118,
    runtimePort: 45218,
    dbName: 'wb30_s18_b07_template_copies',
    faultPlan: 'none',
    description: 'Two independent bots created from same template with separate IDs, independent instructions, and zero inherited grants',
    fieldSpecs: {
      configGenerationRequests: f('/usage/configGenerationRequests', 'number', 'initial', 'Dedicated config generation counter'),
      firstCopyId: f('/directory/templateCopies/firstCopyId', 'string', 'post_action', 'Bot ID of first template copy'),
      secondCopyId: f('/directory/templateCopies/secondCopyId', 'string', 'post_action', 'Bot ID of second template copy'),
      firstCopyInstruction: f('/directory/templateCopies/firstCopyInstruction', 'string', 'post_action', 'Instruction of first template copy'),
      secondCopyInstruction: f('/directory/templateCopies/secondCopyInstruction', 'string', 'post_action', 'Instruction of second template copy'),
      copiedCredentialCount: f('/directory/copiedCredentialCount', 'number', 'initial', 'Inherited credentials count'),
      copiedDelegationCount: f('/directory/copiedDelegationCount', 'number', 'initial', 'Inherited delegations count'),
      copiedConversationCount: f('/directory/copiedConversationCount', 'number', 'initial', 'Inherited conversations count'),
      copiedGrantCount: f('/directory/copiedGrantCount', 'number', 'initial', 'Inherited grants count'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 19,
    sampleId: 'B08-main',
    pageId: 'B08',
    variant: 'main',
    port: 45119,
    runtimePort: 45219,
    dbName: 'wb30_s19_b08_main',
    faultPlan: 'none',
    description: 'Bot overview separating personal space trial chat from BuyCN project chat with zero private leakage',
    fieldSpecs: {
      activeConversationId: f('/session/activeConversationId', 'string', 'initial', 'Last successfully read authorized conversationId', true),
      activeProjectId: f('/session/activeProjectId', 'string', 'initial', 'Last successfully read authorized projectId (null for personal)', true),
      leakedPrivateMessageIds: f('/session/leakedPrivateMessageIds', 'string[]', 'initial', 'Personal messages leaked into project space'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
      newMessages: f('/conversations/newMessages', 'number', 'initial', 'Newly submitted messages count'),
    },
  },
  {
    index: 20,
    sampleId: 'B09-main',
    pageId: 'B09',
    variant: 'main',
    port: 45120,
    runtimePort: 45220,
    dbName: 'wb30_s20_b09_main',
    faultPlan: 'none',
    description: 'Role instruction editing, isolated draft trial chat (reply with 6), formal revision bump, and pinned next run',
    fieldSpecs: {
      botRevision: f('/role/primary/botRevision', 'string', 'initial', 'Current formal botRevision'),
      formalInstruction: f('/role/primary/formalInstruction', 'string', 'initial', 'Current formal instruction'),
      formalMessageCount: f('/role/primary/formalMessageCount', 'number', 'initial', 'Formal thread messages count'),
      trialMessageCount: f('/role/primary/trialMessageCount', 'number', 'initial', 'Isolated profile trial count'),
      trialInstruction: f('/role/primary/trialInstruction', 'string', 'post_action', 'Draft instruction used in latest isolated trial'),
      latestRunBotRevision: f('/runs/latest/botRevision', 'string', 'post_action', 'Pinned botRevision on newest formal run'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 21,
    sampleId: 'B09-conflict',
    pageId: 'B09',
    variant: 'conflict',
    port: 45121,
    runtimePort: 45221,
    dbName: 'wb30_s21_b09_conflict',
    faultPlan: 'b09_competing_writer_conflict',
    description: 'Competing writer advances bot role to wb30-bot-v2 so stale save receives 409 without overwriting server v2',
    fieldSpecs: {
      botRevision: f('/role/primary/botRevision', 'string', 'initial', 'Current authoritative botRevision'),
      formalInstruction: f('/role/primary/formalInstruction', 'string', 'initial', 'Current authoritative formal instruction'),
      formalMessageCount: f('/role/primary/formalMessageCount', 'number', 'initial', 'Formal message count'),
    },
  },
  {
    index: 22,
    sampleId: 'B10-main',
    pageId: 'B10',
    variant: 'main',
    port: 45122,
    runtimePort: 45222,
    dbName: 'wb30_s22_b10_main',
    faultPlan: 'none',
    description: 'Bot access tri-state editing, immutable permission audit log, zero grant expansion on skill toggle or copy',
    fieldSpecs: {
      effectiveGrantIds: f('/access/primary/effectiveGrantIds', 'string[]', 'initial', 'Effective intersected grant IDs'),
      permissionRevision: f('/access/primary/permissionRevision', 'string', 'initial', 'Current permissionRevision'),
      permissionAuditId: f('/access/primary/permissionAuditId', 'string', 'post_action', 'Latest access patch audit ID'),
      writePermission: f('/access/primary/writePermission', 'string', 'initial', 'Current write tool mode'),
      addedGrantIds: f('/access/primary/addedGrantIds', 'string[]', 'initial', 'Grants added beyond base ceiling (must be [])'),
      copiedGrantCount: f('/directory/copiedGrantCount', 'number', 'initial', 'Grants copied onto bot copy (must be 0)'),
      latestBotName: f('/directory/latestBotName', 'string', 'post_action', 'Name of copied bot'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 23,
    sampleId: 'B10-denied',
    pageId: 'B10',
    variant: 'denied',
    port: 45123,
    runtimePort: 45223,
    dbName: 'wb30_s23_b10_denied',
    faultPlan: 'b10_denied_artifact_write',
    description: 'Server-side write deny blocks POST /artifacts with 403 and records immutable denial audit with 0 persisted artifacts',
    fieldSpecs: {
      deniedAction: f('/access/lastDenied/action', 'string', 'post_action', 'Denied action recorded in immutable access audit'),
      deniedProjectId: f('/access/lastDenied/projectId', 'string', 'post_action', 'Target project ID of denied action'),
      deniedHttpStatus: f('/access/lastDenied/httpStatus', 'number', 'post_action', 'HTTP status (403/404) of server-side denial'),
      projectArtifactCount: f('/evidence/projectArtifactCount', 'number', 'initial', 'Persisted project artifacts (must be 0)'),
      sentInvites: f('/meta/sentInvites', 'number', 'initial', 'External invites sent'),
    },
  },
  {
    index: 24,
    sampleId: 'B10-prototype',
    pageId: 'B10',
    variant: 'prototype',
    port: 45124,
    runtimePort: 45224,
    dbName: 'wb30_s24_b10_prototype',
    faultPlan: 'b10_prototype_readonly_access',
    description: 'Prototype access view refuses effective permission changes with zero audit mutations',
    fieldSpecs: {
      permissionChangeCount: f('/access/primary/permissionChangeCount', 'number', 'initial', 'Count of committed access patches'),
      addedGrantIds: f('/access/primary/addedGrantIds', 'string[]', 'initial', 'Grants added beyond ceiling (must be [])'),
    },
  },
  {
    index: 25,
    sampleId: 'B11-main',
    pageId: 'B11',
    variant: 'main',
    port: 45125,
    runtimePort: 45225,
    dbName: 'wb30_s25_b11_main',
    faultPlan: 'none',
    description: 'Model config, pinned active/historical snapshots, unique-request usage ledger with known & null cost reconciliation',
    fieldSpecs: {
      defaultModelId: f('/model/primary/defaultModelId', 'string', 'initial', 'Configured default model ID'),
      connectionId: f('/model/primary/connectionId', 'string', 'initial', 'Configured connection ID'),
      activeRunModelVersion: f('/model/primary/activeRunModelVersion', 'string', 'initial', 'Pinned model version of active run'),
      historicalModelVersion: f('/model/primary/historicalModelVersion', 'string', 'initial', 'Pinned model version of historical run'),
      latestRunModelVersion: f('/model/primary/latestRunModelVersion', 'string', 'post_action', 'Model version pinned on newly started run'),
      usageEntries: f('/model/primary/usageEntries', 'usageEntries', 'initial', 'Per-request usage ledger entries'),
      requestIds: f('/model/primary/requestIds', 'string[]', 'initial', 'Ordered unique request IDs'),
      knownCostCents: f('/model/primary/knownCostCents', 'number', 'initial', 'Sum of known costCents across entries'),
      unknownCostRequestIds: f('/model/primary/unknownCostRequestIds', 'string[]', 'initial', 'Request IDs with null pending cost'),
    },
  },
  {
    index: 26,
    sampleId: 'B11-unavailable',
    pageId: 'B11',
    variant: 'unavailable',
    port: 45126,
    runtimePort: 45226,
    dbName: 'wb30_s26_b11_unavailable',
    faultPlan: 'b11_model_b_unavailable',
    description: 'Unavailable model B connection blocks switch with zero silent reroute and zero model calls',
    fieldSpecs: {
      defaultModelId: f('/model/primary/defaultModelId', 'string', 'initial', 'Remains wb30-model-a'),
      connectionId: f('/model/primary/connectionId', 'string', 'initial', 'Remains wb30-team-offline'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
    },
  },
  {
    index: 27,
    sampleId: 'B12-main',
    pageId: 'B12',
    variant: 'main',
    port: 45127,
    runtimePort: 45227,
    dbName: 'wb30_s27_b12_main',
    faultPlan: 'none',
    description: 'Knowledge libraries, BuyCN-only preference candidate -> confirm -> cross-project/bot isolation -> revoke with provenance',
    fieldSpecs: {
      preferenceState: f('/knowledge/primary/preferenceState', 'string', 'post_action', 'State of latest BuyCN preference (pending/confirmed/revoked)'),
      preferenceId: f('/knowledge/primary/preferenceId', 'string', 'post_action', 'ID of confirmed preference'),
      preferenceProjectId: f('/knowledge/primary/preferenceProjectId', 'string', 'post_action', 'Scoped project ID of preference'),
      preferenceRevision: f('/knowledge/primary/preferenceRevision', 'string', 'post_action', 'Revision of confirmed preference'),
      preferenceSourceMessageId: f('/knowledge/primary/preferenceSourceMessageId', 'string', 'post_action', 'Immutable source message ID'),
      effectivePreferenceIds: f('/knowledge/primary/effectivePreferenceIds', 'string[]', 'initial', 'Confirmed preference IDs active for (researcher, BuyCN)'),
      otherProjectPreferenceIds: f('/knowledge/primary/otherProjectPreferenceIds', 'string[]', 'initial', 'Confirmed preference IDs active for (researcher, OpcOrbit)'),
      otherBotPreferenceIds: f('/knowledge/primary/otherBotPreferenceIds', 'string[]', 'initial', 'Confirmed preference IDs active for (pm, BuyCN)'),
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
    },
  },
  {
    index: 28,
    sampleId: 'C13-main',
    pageId: 'C13',
    variant: 'main',
    port: 45128,
    runtimePort: 45228,
    dbName: 'wb30_s28_c13_main',
    faultPlan: 'none',
    description: 'Staged context selection (报名汇总!2:4) verified on actual offline executor input with zero excluded markers and untouched original citations',
    fieldSpecs: {
      modelRequests: f('/usage/modelRequests', 'number', 'initial', 'Accepted model requests'),
      originalMessageSelections: f('/context/originalMessageSelections', 'string[]', 'initial', 'Immutable original citation selections'),
      requestConversationId: f('/context/lastRequest/conversationId', 'string', 'post_action', 'Conversation ID observed by offline executor'),
      requestBotId: f('/context/lastRequest/botId', 'string', 'post_action', 'Bot ID observed by offline executor'),
      requestMessageIds: f('/context/lastRequest/messageIds', 'string[]', 'post_action', 'Message IDs observed in staged execution context'),
      requestAttachmentIds: f('/context/lastRequest/attachmentIds', 'string[]', 'post_action', 'Attachment IDs observed in staged execution context'),
      requestSelections: f('/context/lastRequest/selections', 'string[]', 'post_action', 'Sheet!range selections observed in staged execution context'),
      requestKnowledgeIds: f('/context/lastRequest/knowledgeIds', 'string[]', 'post_action', 'Knowledge IDs observed in staged execution context'),
      selectedRowMarkers: f('/context/lastRequest/selectedRowMarkers', 'string[]', 'post_action', 'Synthetic row markers materialized from selected range'),
      excludedMarkersFound: f('/context/lastRequest/excludedMarkersFound', 'string[]', 'post_action', 'Excluded markers erroneously found in execution payload (must be [])'),
    },
  },
  {
    index: 29,
    sampleId: 'C13-noTransfer',
    pageId: 'C13',
    variant: 'noTransfer',
    port: 45129,
    runtimePort: 45229,
    dbName: 'wb30_s29_c13_no_transfer',
    faultPlan: 'c13_no_transfer',
    description: 'Attachment transfer disabled; text-only turn executes with zero attachment reads and empty requestAttachmentIds',
    fieldSpecs: {
      requestAttachmentIds: f('/context/lastRequest/attachmentIds', 'string[]', 'post_action', 'Attachment IDs in executor payload (must be [])'),
      requestSelections: f('/context/lastRequest/selections', 'string[]', 'post_action', 'Attachment selections in executor payload (must be [])'),
      attachmentReads: f('/evidence/attachmentReads', 'number', 'initial', 'Attachment read telemetry (must stay 0)'),
    },
  },
];

export const WB30_SAMPLE_CATALOG: readonly Wb30SampleSpec[] = Object.freeze(RAW_WB30_SAMPLE_CATALOG);

export function getSampleById(sampleId: string): Wb30SampleSpec | undefined {
  return WB30_SAMPLE_CATALOG.find((item) => item.sampleId === sampleId);
}

export function assertPortNotProtected(port: number, kind: 'web' | 'pg'): void {
  const blocked = kind === 'web' ? WB30_PROTECTED_WEB_PORTS : WB30_PROTECTED_PG_PORTS;
  if (blocked.has(port)) {
    throw new Error(
      `REFUSED_PROTECTED_PORT: Refusing to touch protected ${kind} port ${port}.`,
    );
  }
}

export function buildWb30TargetsJson(): Record<string, Wb30TargetEntry> {
  const out: Record<string, Wb30TargetEntry> = {};
  for (const sample of WB30_SAMPLE_CATALOG) {
    assertPortNotProtected(sample.port, 'web');
    const fields: Record<string, string> = {};
    for (const [key, spec] of Object.entries(sample.fieldSpecs)) {
      fields[key] = spec.pointer;
    }
    out[sample.sampleId] = {
      origin: `http://127.0.0.1:${sample.port}`,
      readback: {
        path: WB30_READBACK_PATH,
        fields,
      },
    };
  }
  return out;
}
