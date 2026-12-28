import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  ExecutionModeSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';

/**
 * Wave 2 Agents & Bot Lifecycle Contracts:
 * Covers US-006..009, US-011..012, US-020, US-111, and #05 (copy with zero permissions/history/credentials).
 */

export const BotIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^bot_[a-z0-9_-]+$/);

export const AgentRevisionIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^rev_[a-z0-9_-]+$/);

export const BotTemplateIdSchema = z
  .string()
  .min(4)
  .max(96)
  .regex(/^tpl_[a-z0-9_-]+$/);

export const BotLifecycleStatusSchema = z.enum([
  'draft',
  'active',
  'paused',
  'deactivated',
]);

/**
 * Readiness is strictly decoupled from immutable version numbering (US-012):
 * changing readiness never mutates an existing AgentRevision digest.
 */
export const BotReadinessStateSchema = z.enum([
  'unconfigured',
  'needs_scope_binding',
  'ready_for_internal_use',
  'ready_for_controlled_production',
  'blocked_by_policy',
]);

export const BotTemplateSchema = z.object({
  templateId: BotTemplateIdSchema,
  name: z.string().min(1).max(120),
  summary: z.string().min(1).max(400),
  category: z.enum([
    'opportunity_verify',
    'deliverable_draft',
    'workboard_planner',
    'daily_check',
    'general_assistant',
  ]),
  defaultSystemPrompt: z.string().min(1).max(8000),
  suggestedToolAllowlist: z.array(z.string().min(1).max(128)),
  inheritsCreatorPrivileges: z.literal(false),
});

export const BotCreateRequestSchema = z
  .object({
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    createdByActorId: ActorIdSchema,
    sourceKind: z.enum(['template', 'blank', 'natural_language_draft']),
    templateId: BotTemplateIdSchema.nullable(),
    displayName: z.string().min(1).max(120),
    naturalLanguagePrompt: z.string().max(4000).nullable(),
    systemPrompt: z.string().min(1).max(8000),
    allowedTools: z.array(z.string().min(1).max(128)),
    defaultExecutionMode: ExecutionModeSchema,
    inheritsCreatorPrivileges: z.literal(false),
  })
  .superRefine((val, ctx) => {
    if (val.sourceKind === 'template' && !val.templateId) {
      ctx.addIssue({
        code: 'custom',
        path: ['templateId'],
        message: 'templateId is required when sourceKind is template',
      });
    }
    if (
      val.sourceKind === 'natural_language_draft' &&
      (!val.naturalLanguagePrompt || val.naturalLanguagePrompt.trim().length < 4)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['naturalLanguagePrompt'],
        message:
          'naturalLanguagePrompt must be provided when sourceKind is natural_language_draft',
      });
    }
  });

export const AgentRevisionSchema = z.object({
  revisionId: AgentRevisionIdSchema,
  botId: BotIdSchema,
  tenantId: TenantIdSchema,
  versionNumber: z.number().int().positive(),
  immutable: z.literal(true),
  systemPrompt: z.string().min(1).max(8000),
  allowedTools: z.array(z.string().min(1).max(128)),
  defaultExecutionMode: ExecutionModeSchema,
  configSha256: Sha256HexSchema,
  createdByActorId: ActorIdSchema,
  changeSummary: z.string().min(1).max(400),
  createdAt: IsoTimestampSchema,
});

export const BotRecordSchema = z.object({
  botId: BotIdSchema,
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  displayName: z.string().min(1).max(120),
  templateId: BotTemplateIdSchema.nullable(),
  activeRevisionId: AgentRevisionIdSchema,
  activeVersionNumber: z.number().int().positive(),
  lifecycleStatus: BotLifecycleStatusSchema,
  readinessState: BotReadinessStateSchema,
  inheritsCreatorPrivileges: z.literal(false),
  policyEpoch: EpochSchema,
  createdByActorId: ActorIdSchema,
  deactivatedAt: IsoTimestampSchema.nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

/**
 * #05 / US-020: Copy Bot with ZERO permissions, ZERO conversation history, and ZERO credentials.
 */
export const BotCopyRequestSchema = z.object({
  sourceBotId: BotIdSchema,
  targetTenantId: TenantIdSchema,
  targetProjectId: ProjectIdSchema,
  requestedByActorId: ActorIdSchema,
  newDisplayName: z.string().min(1).max(120),
  stripPermissions: z.literal(true),
  stripConversationHistory: z.literal(true),
  stripCredentialsAndTokens: z.literal(true),
  copiedGrantIds: z.array(z.never()).max(0),
  copiedHistoryTurnIds: z.array(z.never()).max(0),
  copiedCredentialRefs: z.array(z.never()).max(0),
});

export const BotDeactivateRequestSchema = z.object({
  botId: BotIdSchema,
  tenantId: TenantIdSchema,
  actorId: ActorIdSchema,
  reason: z.string().min(4).max(500),
  revokeActiveGrants: z.literal(true),
  ifMatchPolicyEpoch: EpochSchema,
});

export type BotTemplate = z.infer<typeof BotTemplateSchema>;
export type BotCreateRequest = z.infer<typeof BotCreateRequestSchema>;
export type AgentRevision = z.infer<typeof AgentRevisionSchema>;
export type BotRecord = z.infer<typeof BotRecordSchema>;
export type BotCopyRequest = z.infer<typeof BotCopyRequestSchema>;
export type BotDeactivateRequest = z.infer<typeof BotDeactivateRequestSchema>;
