import { z } from 'zod';
import {
  EvidenceConflictSchema,
  MissingEvidenceItemSchema,
  OpportunityVerificationResultSchema,
  type UniformNotFoundError,
} from '@contracts/index';
import {
  assertOpportunityScope,
  buildUniformNotFoundError,
  withAppTransaction,
  type AppDatabase,
  type TenantScope,
} from '@/storage/db';
import {
  assertSourceLedgerReadOnly,
  getOpportunityWithEvidence,
  type OpportunityEvidenceRow,
  type OpportunityRow,
  type OpportunityWithEvidenceSnapshot,
} from '@/storage/opportunity-repo';

export const ClaimGuardsSchema = z.object({
  noUnverifiedMeetingScheduled: z.literal(true),
  noUnverifiedQuoteAccepted: z.literal(true),
  noUnverifiedContractSigned: z.literal(true),
  noUnverifiedPaymentReceived: z.literal(true),
  noUnverifiedCustomerDeliveryReceipt: z.literal(true),
  noUnverifiedThroughputOrConcurrencySla: z.literal(true),
  pendingVerificationFlags: z.array(z.string().min(1)),
});

export const Opportunity03VerificationOutputSchema =
  OpportunityVerificationResultSchema.extend({
    evidenceVersion: z.number().int().positive(),
    claimGuards: ClaimGuardsSchema,
  });

export type ClaimGuards = z.infer<typeof ClaimGuardsSchema>;
export type Opportunity03VerificationOutput = z.infer<
  typeof Opportunity03VerificationOutputSchema
>;

export class ProhibitedClaimViolationError extends Error {
  readonly code = 'PROHIBITED_OPPORTUNITY_CLAIM';
  readonly violatedRules: readonly string[];

  constructor(violatedRules: readonly string[], statement: string) {
    super(
      `Opportunity 03 claim guard blocked prohibited affirmative claim [${violatedRules.join(', ')}]: ${statement}`,
    );
    this.name = 'ProhibitedClaimViolationError';
    this.violatedRules = violatedRules;
  }
}

interface ProhibitedClaimRule {
  ruleId: string;
  pattern: RegExp;
}

const PROHIBITED_AFFIRMATIVE_CLAIM_RULES: readonly ProhibitedClaimRule[] = [
  {
    ruleId: 'no_unverified_meeting_scheduled',
    pattern:
      /(?<![未无不非禁尚])(?:已预约(?:正式)?会议|会议已(?:预约|确认|敲定)|已敲定演示会议|(?<!not\s)(?<!no\s)(?<!unverified\s)\bmeeting\s+(?:is\s+)?(?:scheduled|confirmed)\b)/i,
  },
  {
    ruleId: 'no_unverified_quote_accepted',
    pattern:
      /(?<![未无不非禁尚])(?:报价已(?:确认|接受|批准|签认)|已接受报价|(?<!not\s)(?<!no\s)(?<!unverified\s)\bquote\s+(?:is\s+)?(?:accepted|approved)\b)/i,
  },
  {
    ruleId: 'no_unverified_contract_signed',
    pattern:
      /(?<![未无不非禁尚])(?:已(?:正式)?签约|合同已签(?:署|订)?|(?<!not\s)(?<!no\s)(?<!unverified\s)\bcontract\s+(?:is\s+)?signed\b)/i,
  },
  {
    ruleId: 'no_unverified_payment_received',
    pattern:
      /(?<![未无不非禁尚])(?:已(?:收到)?回款|已(?:确认)?付款|款项已到账|(?<!not\s)(?<!no\s)(?<!unverified\s)\bpayment\s+(?:is\s+)?received\b)/i,
  },
  {
    ruleId: 'no_unverified_customer_delivery_receipt',
    pattern:
      /(?<![未无不非禁尚])(?:客户已(?:收货|签收)|交付已验收|(?<!not\s)(?<!no\s)(?<!unverified\s)\b(?:customer\s+received\s+device|delivery\s+(?:is\s+)?accepted)\b)/i,
  },
  {
    ruleId: 'no_unverified_throughput_or_concurrency_sla',
    pattern:
      /(?<![未无不非禁尚])(?:吞吐(?:量)?已?达标|并发(?:性能|指标)?已?达标|(?<!not\s)(?<!no\s)(?<!unverified\s)\b(?:throughput|concurrency)\s+sla\s+(?:is\s+)?met\b)/i,
  },
];

/**
 * Deterministic `#02` & `#03` claim guard validator.
 * Rejects any affirmative claim asserting scheduled meetings, accepted quotes,
 * signed contracts, received payments, customer device receipt, or throughput/concurrency SLA.
 */
export function assertNoProhibitedOpportunityClaims(
  statements: readonly string[],
): void {
  for (const statement of statements) {
    const violations: string[] = [];
    for (const rule of PROHIBITED_AFFIRMATIVE_CLAIM_RULES) {
      if (rule.pattern.test(statement)) {
        violations.push(rule.ruleId);
      }
    }
    if (violations.length > 0) {
      throw new ProhibitedClaimViolationError(violations, statement);
    }
  }
}

interface MetadataConflictShape {
  conflictId: string;
  topic: string;
  claimA: string;
  claimB: string;
  evidenceIds: string[];
}

interface MetadataMissingShape {
  itemKey: string;
  description: string;
  blocksStage04Release: boolean;
}

function parseMetadataConflicts(
  metadata: Record<string, unknown>,
  validEvidenceIds: ReadonlySet<string>,
): MetadataConflictShape[] {
  const raw = metadata.fixtureConflicts;
  if (!Array.isArray(raw)) return [];
  const results: MetadataConflictShape[] = [];
  for (const item of raw) {
    const parsed = EvidenceConflictSchema.safeParse(item);
    if (
      parsed.success &&
      parsed.data.evidenceIds.every((id) => validEvidenceIds.has(id))
    ) {
      results.push(parsed.data);
    }
  }
  return results;
}

function parseMetadataMissing(
  metadata: Record<string, unknown>,
): MetadataMissingShape[] {
  const raw = metadata.fixtureMissingEvidence;
  if (!Array.isArray(raw)) return [];
  const results: MetadataMissingShape[] = [];
  for (const item of raw) {
    const parsed = MissingEvidenceItemSchema.safeParse(item);
    if (parsed.success) {
      results.push(parsed.data);
    }
  }
  return results;
}

function extractCnyQuoteAmount(excerpt: string): string | null {
  const match = excerpt.match(/(\d{1,3}(?:,\d{3})+|\d{4,})\s*元/);
  return match?.[1] ?? null;
}

function isInternalTestDeviceEvidence(ev: OpportunityEvidenceRow): boolean {
  if (ev.evidenceKind === 'internal_test_device_log') return true;
  return /(?:测试样机|测试设备|内部实验室|test\s+device)/i.test(
    `${ev.sourceTitle} ${ev.excerpt}`,
  );
}

function isQuoteEvidence(ev: OpportunityEvidenceRow): boolean {
  if (ev.evidenceKind === 'quote_draft') return true;
  return /(?:报价|quote|pricing)/i.test(`${ev.sourceTitle} ${ev.excerpt}`);
}

function mentionsMissingBuyerSignoff(ev: OpportunityEvidenceRow): boolean {
  return /(?:未经买单人签认|买单人签字缺失|缺少买单人|missing\s+buyer\s+sign[- ]?off)/i.test(
    ev.excerpt,
  );
}

export interface VerifyOpportunity03Options {
  /** Optional deterministic timestamp override for reproducible verification output. */
  verifiedAt?: string;
}

/**
 * Pure deterministic Stage 03 Opportunity Verification engine (`#02`, `#03`, `#04`).
 * - Operates strictly read-only over the provided opportunity + evidence snapshot.
 * - Enforces tenant and opportunity ownership for every evidence item.
 * - Separates verified facts, conflicts, missing evidence, and concrete next steps.
 * - Never claims meeting scheduled, quote accepted, contract signed, payment received,
 *   customer delivery acceptance, or throughput/concurrency SLA met.
 */
export function verifyOpportunity03FromSnapshot(
  snapshot: OpportunityWithEvidenceSnapshot,
  options: VerifyOpportunity03Options = {},
): Opportunity03VerificationOutput {
  const { opportunity, evidence } = snapshot;
  assertSourceLedgerReadOnly(opportunity);

  // Defense-in-depth #04 isolation guard: every evidence item MUST match tenantId & opportunityId
  const oppScope: TenantScope & { opportunityId: string } = {
    tenantId: opportunity.tenantId,
    opportunityId: opportunity.id,
    projectId: opportunity.projectId,
  };
  for (const ev of evidence) {
    assertOpportunityScope(
      oppScope,
      {
        tenantId: ev.tenantId,
        opportunityId: ev.opportunityId,
      },
      'verifyOpportunity03:evidence_isolation',
    );
  }

  const validEvidenceIds = new Set(evidence.map((e) => e.id));
  const facts: Array<{
    factId: string;
    statement: string;
    evidenceIds: string[];
    category:
      | 'verified_fact'
      | 'internal_test_device_only'
      | 'historical_record';
  }> = [];

  const quoteObservations: Array<{
    evidenceId: string;
    sourceTitle: string;
    amount: string;
  }> = [];
  let hasExpiredEvidence = false;
  let hasTestDeviceOnly = false;
  let hasMissingBuyerSignoffMention = false;

  for (const ev of evidence) {
    if (ev.isExpired) {
      hasExpiredEvidence = true;
      facts.push({
        factId: `fact_${ev.id}`,
        statement: `历史记录「${ev.sourceTitle}」（日期 ${ev.observedDate}）已过期，仅作背景留档，不能作为会议安排、报价生效、签约或回款依据。`,
        evidenceIds: [ev.id],
        category: 'historical_record',
      });
      continue;
    }

    if (isInternalTestDeviceEvidence(ev)) {
      hasTestDeviceOnly = true;
      facts.push({
        factId: `fact_${ev.id}`,
        statement: `依据「${ev.sourceTitle}」（${ev.observedDate}），仅登记存在内部测试样机/测试设备；客户收货签收与吞吐/并发指标均处于待核实状态。`,
        evidenceIds: [ev.id],
        category: 'internal_test_device_only',
      });
      continue;
    }

    if (isQuoteEvidence(ev)) {
      const amount = extractCnyQuoteAmount(ev.excerpt);
      if (amount) {
        quoteObservations.push({
          evidenceId: ev.id,
          sourceTitle: ev.sourceTitle,
          amount,
        });
      }
      if (mentionsMissingBuyerSignoff(ev)) {
        hasMissingBuyerSignoffMention = true;
      }
      facts.push({
        factId: `fact_${ev.id}`,
        statement: `存在未签认报价草案「${ev.sourceTitle}」（${ev.observedDate}${amount ? `，记载金额 ${amount} 元` : ''}），尚未获买单人确认。`,
        evidenceIds: [ev.id],
        category: 'verified_fact',
      });
      continue;
    }

    if (mentionsMissingBuyerSignoff(ev)) {
      hasMissingBuyerSignoffMention = true;
    }

    facts.push({
      factId: `fact_${ev.id}`,
      statement: `来源「${ev.sourceTitle}」（${ev.observedDate}）已记录原始台账摘录（版本 v${ev.evidenceVersion}），仅按原文事实呈现。`,
      evidenceIds: [ev.id],
      category: 'verified_fact',
    });
  }

  // Deterministic conflict detection (#02) + merge metadata conflicts without duplication
  const conflicts: MetadataConflictShape[] = [];
  const conflictKeys = new Set<string>();

  for (const metaConf of parseMetadataConflicts(
    opportunity.metadata,
    validEvidenceIds,
  )) {
    const key = [...metaConf.evidenceIds].sort().join('|');
    conflictKeys.add(key);
    conflicts.push(metaConf);
  }

  const distinctQuoteAmounts = new Map<
    string,
    { evidenceId: string; sourceTitle: string; amount: string }
  >();
  for (const obs of quoteObservations) {
    if (!distinctQuoteAmounts.has(obs.amount)) {
      distinctQuoteAmounts.set(obs.amount, obs);
    }
  }

  if (distinctQuoteAmounts.size >= 2) {
    const [first, second] = Array.from(distinctQuoteAmounts.values());
    if (first && second) {
      const pairKey = [first.evidenceId, second.evidenceId].sort().join('|');
      if (!conflictKeys.has(pairKey)) {
        conflictKeys.add(pairKey);
        conflicts.push({
          conflictId: `conf_quote_${opportunity.id}`,
          topic: '报价草案金额冲突',
          claimA: `${first.sourceTitle} 记载 ${first.amount} 元`,
          claimB: `${second.sourceTitle} 记载 ${second.amount} 元`,
          evidenceIds: [first.evidenceId, second.evidenceId],
        });
      }
    }
  }

  // Missing evidence compilation (#02 & #03)
  const missingEvidence: MetadataMissingShape[] = [];
  const missingKeys = new Set<string>();
  const addMissing = (item: MetadataMissingShape) => {
    if (!missingKeys.has(item.itemKey)) {
      missingKeys.add(item.itemKey);
      missingEvidence.push(item);
    }
  };

  for (const metaMissing of parseMetadataMissing(opportunity.metadata)) {
    addMissing(metaMissing);
  }

  if (!opportunity.buyerVerified || hasMissingBuyerSignoffMention) {
    addMissing({
      itemKey: 'buyer_signoff',
      description: '缺少实际买单人角色确认与报价签字依据（阻断 04 对外放行）',
      blocksStage04Release: true,
    });
  }

  if (hasExpiredEvidence) {
    addMissing({
      itemKey: 'current_valid_schedule_or_quote',
      description: '现有历史会议或意向记录已过期，缺少当前有效日期的正式确认材料',
      blocksStage04Release: false,
    });
  }

  if (hasTestDeviceOnly) {
    addMissing({
      itemKey: 'customer_device_receipt_and_capacity',
      description:
        '仅确认存在内部测试设备，缺少客户收货签收凭证及吞吐/并发实测达标报告（待核实）',
      blocksStage04Release: false,
    });
  }

  // Concrete next steps
  const nextSteps: string[] = [];
  if (conflicts.length > 0) {
    nextSteps.push(
      '先与销售及内部负责人核清冲突报价草案版本并冻结唯一有效报价基线。',
    );
  }
  if (!opportunity.buyerVerified || hasMissingBuyerSignoffMention) {
    nextSteps.push(
      '补齐实际买单人身份核验与书面签字确认后再评估是否进入 03->04 放行审批。',
    );
  }
  if (hasExpiredEvidence) {
    nextSteps.push(
      '针对已过期历史沟通记录重新核实当前有效时间窗口，不得沿用过期日期推断排期。',
    );
  }
  if (hasTestDeviceOnly) {
    nextSteps.push(
      '在获取客户正式签收单及吞吐/并发实测报告前，仅将设备状态标注为内部测试样机待核实。',
    );
  }
  if (nextSteps.length === 0) {
    nextSteps.push('保持 03 原始台账只读并在新增证据入账后重新执行核对。');
  }

  const pendingVerificationFlags: string[] = [];
  if (!opportunity.buyerVerified || hasMissingBuyerSignoffMention) {
    pendingVerificationFlags.push('buyer_signoff_pending');
  }
  if (hasExpiredEvidence) {
    pendingVerificationFlags.push('expired_schedule_reconfirmation_pending');
  }
  if (conflicts.length > 0) {
    pendingVerificationFlags.push('quote_conflict_resolution_pending');
  }
  if (hasTestDeviceOnly) {
    pendingVerificationFlags.push('customer_delivery_receipt_pending');
    pendingVerificationFlags.push('throughput_concurrency_sla_pending');
  }

  // Enforce #02 & #03 claim guard over all emitted text before returning
  assertNoProhibitedOpportunityClaims([
    ...facts.map((f) => f.statement),
    ...nextSteps,
  ]);

  const rawOutput = {
    opportunityId: opportunity.id,
    tenantId: opportunity.tenantId,
    projectId: opportunity.projectId,
    version: opportunity.evidenceVersion,
    evidenceVersion: opportunity.evidenceVersion,
    sourceLedgerReadOnly: true as const,
    buyerDecisionMakerVerified: opportunity.buyerVerified,
    facts,
    conflicts,
    missingEvidence,
    nextSteps,
    prohibitedClaimsChecked: {
      noUnverifiedMeetingOrContractClaim: true as const,
      noUnverifiedCustomerReceiptClaim: true as const,
      noUnverifiedCapacityPromise: true as const,
    },
    claimGuards: {
      noUnverifiedMeetingScheduled: true as const,
      noUnverifiedQuoteAccepted: true as const,
      noUnverifiedContractSigned: true as const,
      noUnverifiedPaymentReceived: true as const,
      noUnverifiedCustomerDeliveryReceipt: true as const,
      noUnverifiedThroughputOrConcurrencySla: true as const,
      pendingVerificationFlags,
    },
    verifiedAt: options.verifiedAt ?? new Date().toISOString(),
  };

  // Validate against both frozen contract schema and extended 03 output schema
  OpportunityVerificationResultSchema.parse(rawOutput);
  return Opportunity03VerificationOutputSchema.parse(rawOutput);
}

/**
 * DB-backed Stage 03 Opportunity Verification (`#02`, `#03`, `#04`).
 * Executes strictly inside a PostgreSQL `READ ONLY` transaction so source ledger
 * mutation is impossible at the database engine level.
 * Returns `null` when the caller lacks access or the opportunity does not exist
 * (uniform G05 non-existence semantics).
 */
export async function verifyOpportunity03(
  db: AppDatabase,
  scope: TenantScope,
  opportunityId: string,
  options: VerifyOpportunity03Options = {},
): Promise<Opportunity03VerificationOutput | null> {
  const snapshot = await withAppTransaction(
    db,
    async (tx) =>
      getOpportunityWithEvidence(tx, scope, opportunityId, {
        includeHiddenDependents: false,
      }),
    { readOnly: true },
  );

  if (!snapshot) {
    return null;
  }

  return verifyOpportunity03FromSnapshot(snapshot, options);
}

export type VerifyOpportunity03HttpResult =
  | { ok: true; data: Opportunity03VerificationOutput }
  | { ok: false; error: UniformNotFoundError };

/**
 * Convenience wrapper returning uniform `404 Resource not found` when caller
 * lacks tenant/project/opportunity access.
 */
export async function verifyOpportunity03OrNotFound(
  db: AppDatabase,
  scope: TenantScope,
  opportunityId: string,
  requestId: string,
  options: VerifyOpportunity03Options = {},
): Promise<VerifyOpportunity03HttpResult> {
  const result = await verifyOpportunity03(db, scope, opportunityId, options);
  if (!result) {
    return { ok: false, error: buildUniformNotFoundError(requestId) };
  }
  return { ok: true, data: result };
}
