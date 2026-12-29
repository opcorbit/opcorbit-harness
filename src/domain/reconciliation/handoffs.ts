import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  HandoffCreateSchema,
  HandoffReceiptSchema,
  HandoffReturnSchema,
} from '@contracts/handoff-r0';
import {
  CapabilityInventoryQuerySchema,
  DispatchDualTargetHandoffInputSchema,
  ReconciliationDomainError,
  RecordDualTargetReturnInputSchema,
  type CapabilityInventoryQuery,
  type CapabilityInventoryResult,
  type CapabilityPathCard,
  type DispatchDualTargetHandoffInput,
  type DualTargetHandoffLedgerRecord,
  type HandoffCarryItem,
  type RecordDualTargetReturnInput,
  type TargetDispatchLedgerEntry,
  type UsAlignmentRow,
} from './types';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function deterministicId(prefix: string, seed: string): string {
  return `${prefix}_${sha256Hex(seed).slice(0, 12)}`;
}

function sanitizeCarryItems(items: HandoffCarryItem[]): DualTargetHandoffLedgerRecord['sanitizedDraft'] {
  const decidedApproved: HandoffCarryItem[] = [];
  const rejectedSuggestions: HandoffCarryItem[] = [];
  const pendingReverification: HandoffCarryItem[] = [];
  const unverifiedReceipts: HandoffCarryItem[] = [];
  const revokedReferenceIds: string[] = [];

  for (const item of items) {
    if (item.revoked || !item.allowedReference) {
      revokedReferenceIds.push(item.sourceRefId);
      continue;
    }
    const copy: HandoffCarryItem = { ...item };
    switch (copy.status) {
      case 'decided_approved':
        decidedApproved.push(copy);
        break;
      case 'rejected_suggestion':
        rejectedSuggestions.push(copy);
        break;
      case 'pending_reverification':
        pendingReverification.push(copy);
        break;
      case 'unverified_receipt':
        unverifiedReceipts.push(copy);
        break;
    }
  }

  return {
    decidedApproved,
    rejectedSuggestions,
    pendingReverification,
    unverifiedReceipts,
    revokedReferenceIds,
    sessionClosePreservesPending: true,
  };
}

const returnCoverage = Symbol('returnCoverage');
type LedgerWithReturnCoverage = DualTargetHandoffLedgerRecord & {
  [returnCoverage]?: ReadonlyMap<number, readonly string[]>;
};

function buildAlignmentMatrix(
  alignedUsIds: string[],
  targets: TargetDispatchLedgerEntry[],
  returns: DualTargetHandoffLedgerRecord['returns'],
  coverageByReturnIndex: ReadonlyMap<number, readonly string[]>,
  currentSourceVersion: number,
): UsAlignmentRow[] {
  const coveredUsByHandoff = new Map<string, Set<string>>();
  for (const [index, ret] of returns.entries()) {
    const coveredUsIds = coverageByReturnIndex.get(index);
    if (
      !ret.unlocksGate ||
      ret.returnedForSourceVersion !== currentSourceVersion ||
      coveredUsIds === undefined
    ) {
      continue;
    }
    const coveredSet = coveredUsByHandoff.get(ret.handoffId) ?? new Set<string>();
    for (const usId of coveredUsIds) {
      coveredSet.add(usId);
    }
    coveredUsByHandoff.set(ret.handoffId, coveredSet);
  }

  return alignedUsIds.map((usId) => {
    const coveredByTargets: string[] = [];
    const pendingTargets: string[] = [];
    let allVersionMatched = true;

    for (const target of targets) {
      if (coveredUsByHandoff.get(target.handoffId)?.has(usId)) {
        coveredByTargets.push(target.targetRoleLabel);
      } else {
        pendingTargets.push(target.targetRoleLabel);
      }

      const staleForTarget = returns.some(
        (r) =>
          r.handoffId === target.handoffId &&
          r.returnedForSourceVersion !== currentSourceVersion,
      );
      if (staleForTarget) {
        allVersionMatched = false;
      }
    }

    return {
      usId,
      coveredByTargets,
      pendingTargets,
      versionMatched: allVersionMatched,
    };
  });
}

/**
 * US-126 & US-139:
 * Real in-product dual-target handoff & return receipt ledger.
 * - In-product targets (`in_product_thread`) are dispatched atomically with distinct `handoffId`s.
 * - External targets (`manual_external_draft`) are STRICTLY manual-draft only (`仅保存交接稿`,
 *   `externalSendExecuted: false`, never auto-dispatched even if `attemptAutoExternalDispatch: true`).
 * - Preserves all 4 US-139 sanitized handoff statuses (decided, rejected, pending reverification,
 *   unverified receipt) and excludes revoked references so original text cannot be reconstructed.
 */
export function dispatchDualTargetHandoff(
  rawInput: DispatchDualTargetHandoffInput,
): DualTargetHandoffLedgerRecord {
  const input = DispatchDualTargetHandoffInputSchema.parse(rawInput);
  if (!input.explicitlyAuthorized) {
    throw new ReconciliationDomainError(
      'HANDOFF_EXPLICIT_AUTH_REQUIRED',
      'Dual-target handoff requires explicit user authorization before dispatch',
      403,
    );
  }

  const createdAt = input.createdAt ?? new Date().toISOString();
  const sharedExcerptDigest =
    input.sharedExcerptDigest ??
    sha256Hex(
      input.sharedExcerptText ??
        `${input.tenantId}:${input.workItemId}:${input.sourceThreadId}:v${input.sourceVersion}`,
    );

  // Validate against frozen R0 HandoffCreateSchema
  const validatedCreate = HandoffCreateSchema.parse({
    handoffGroupId: input.handoffGroupId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    workItemId: input.workItemId,
    sourceThreadId: input.sourceThreadId,
    sourceVersion: input.sourceVersion,
    approvalVersion: input.approvalVersion,
    policyEpoch: input.policyEpoch,
    sharedExcerptDigest,
    requestedByActorId: input.requestedByActorId,
    targets: input.targets,
    createdAt,
  });

  let externalAutoDispatchBlocked = false;
  const targets: TargetDispatchLedgerEntry[] = validatedCreate.targets.map(
    (target, idx) => {
      const handoffId = deterministicId(
        'hof',
        `${validatedCreate.handoffGroupId}:${target.targetThreadId}:${idx}`,
      );
      const isExternalManual = target.targetKind === 'manual_external_draft';
      if (isExternalManual && input.attemptAutoExternalDispatch) {
        externalAutoDispatchBlocked = true;
      }

      const deliveryStatus = isExternalManual ? 'draft_only' : 'dispatched';
      const receipt = HandoffReceiptSchema.parse({
        receiptId: deterministicId(
          'rcpt',
          `${handoffId}:v${validatedCreate.sourceVersion}`,
        ),
        handoffId,
        targetThreadId: target.targetThreadId,
        deliveryStatus,
        sourceVersionAtDispatch: validatedCreate.sourceVersion,
        observedAt: createdAt,
      });

      return {
        handoffId,
        targetRoleLabel: target.targetRoleLabel,
        targetKind: target.targetKind,
        targetThreadId: target.targetThreadId,
        gateId: target.gateId,
        returnLocation: target.returnLocation,
        requiredReturnFields: [...target.requiredReturnFields],
        manualDraftOnly: isExternalManual,
        externalSendExecuted: false,
        statusLabel: isExternalManual ? '仅保存交接稿' : '已派发至产品内会话',
        receipt,
      };
    },
  );

  const allManualDraft = targets.every((t) => t.manualDraftOnly);
  const overallStatus = allManualDraft
    ? 'draft_only'
    : 'dispatched_pending_returns';

  const alignmentMatrix = buildAlignmentMatrix(
    input.alignedUsIds,
    targets,
    [],
    new Map(),
    validatedCreate.sourceVersion,
  );

  return {
    handoffGroupId: validatedCreate.handoffGroupId,
    tenantId: validatedCreate.tenantId,
    projectId: validatedCreate.projectId,
    workItemId: validatedCreate.workItemId,
    sourceThreadId: validatedCreate.sourceThreadId,
    sourceVersion: validatedCreate.sourceVersion,
    approvalVersion: validatedCreate.approvalVersion,
    policyEpoch: validatedCreate.policyEpoch,
    sharedExcerptDigest: validatedCreate.sharedExcerptDigest,
    requestedByActorId: validatedCreate.requestedByActorId,
    alignedUsIds: [...input.alignedUsIds],
    overallStatus,
    allTargetsCompleted: false,
    externalAutoDispatchBlocked,
    externalWriteExecuted: false,
    targets,
    returns: [],
    versionConflicts: [],
    alignmentMatrix,
    sanitizedDraft: sanitizeCarryItems(input.carryItems),
    createdAt,
    updatedAt: createdAt,
  };
}

/**
 * Records a target return receipt onto an existing DualTargetHandoffLedgerRecord.
 * - One target returned while the other is pending => `overallStatus: 'partial_pending'`,
 *   `allTargetsCompleted: false` (never falsely reports all-completed).
 * - Stale return (`returnedForSourceVersion !== record.sourceVersion`) => `unlocksGate: false`,
 *   receipt marked `'superseded_by_version_change'`, conflict recorded in `versionConflicts`.
 */
export function recordDualTargetReturn(
  ledger: DualTargetHandoffLedgerRecord,
  rawInput: RecordDualTargetReturnInput,
): {
  ledger: DualTargetHandoffLedgerRecord;
  handoffReturn: z.infer<typeof HandoffReturnSchema>;
} {
  const input = RecordDualTargetReturnInputSchema.parse(rawInput);
  if (
    ledger.tenantId !== input.tenantId ||
    ledger.handoffGroupId !== input.handoffGroupId
  ) {
    throw new ReconciliationDomainError(
      'HANDOFF_NOT_FOUND',
      `Handoff group "${input.handoffGroupId}" not found for tenant`,
      404,
    );
  }

  const nextLedger: DualTargetHandoffLedgerRecord = structuredClone(ledger);
  const targetEntry = nextLedger.targets.find(
    (t) =>
      t.handoffId === input.handoffId &&
      t.targetThreadId === input.targetThreadId,
  );
  if (!targetEntry) {
    throw new ReconciliationDomainError(
      'HANDOFF_TARGET_NOT_FOUND',
      `Target "${input.targetThreadId}" / handoff "${input.handoffId}" not found in group "${input.handoffGroupId}"`,
      404,
    );
  }

  const returnedAt = input.returnedAt ?? new Date().toISOString();
  const versionMatches = input.returnedForSourceVersion === nextLedger.sourceVersion;

  const handoffReturn = HandoffReturnSchema.parse({
    returnId: deterministicId(
      'ret',
      `${input.handoffId}:${input.returnPayloadDigest}:${input.returnedForSourceVersion}`,
    ),
    handoffId: input.handoffId,
    gateId: input.gateId,
    targetThreadId: input.targetThreadId,
    returnedForSourceVersion: input.returnedForSourceVersion,
    currentSourceVersion: nextLedger.sourceVersion,
    returnPayloadDigest: input.returnPayloadDigest,
    returnLocation: input.returnLocation,
    unlocksGate: versionMatches,
    acceptedByActorId: versionMatches ? input.acceptedByActorId : null,
    returnedAt,
  });

  // Match coverage by receipt position because repeated submissions can share a returnId.
  // The service's public structured clones omit this non-enumerable symbol.
  const coverageByReturnIndex = new Map((ledger as LedgerWithReturnCoverage)[returnCoverage]);
  coverageByReturnIndex.set(
    nextLedger.returns.length,
    input.coveredUsIds.length === 0 ? [...nextLedger.alignedUsIds] : input.coveredUsIds,
  );
  Object.defineProperty(nextLedger, returnCoverage, { value: coverageByReturnIndex });
  nextLedger.returns.push(handoffReturn);
  targetEntry.receipt = HandoffReceiptSchema.parse({
    ...targetEntry.receipt,
    deliveryStatus: versionMatches
      ? 'acknowledged'
      : 'superseded_by_version_change',
    observedAt: returnedAt,
  });

  if (!versionMatches) {
    nextLedger.versionConflicts.push({
      handoffId: input.handoffId,
      targetThreadId: input.targetThreadId,
      returnedForSourceVersion: input.returnedForSourceVersion,
      currentSourceVersion: nextLedger.sourceVersion,
      reason: `回稿来源版本 v${input.returnedForSourceVersion} 与当前版本 v${nextLedger.sourceVersion} 不一致，不能解锁审批门禁`,
    });
  }

  nextLedger.alignmentMatrix = buildAlignmentMatrix(
    nextLedger.alignedUsIds,
    nextLedger.targets,
    nextLedger.returns,
    coverageByReturnIndex,
    nextLedger.sourceVersion,
  );

  const acknowledgedCount = nextLedger.targets.filter(
    (t) => t.receipt.deliveryStatus === 'acknowledged',
  ).length;
  const hasConflict = nextLedger.versionConflicts.length > 0;

  if (hasConflict) {
    nextLedger.overallStatus = 'version_conflict_detected';
    nextLedger.allTargetsCompleted = false;
  } else if (acknowledgedCount === nextLedger.targets.length) {
    nextLedger.overallStatus = 'all_acknowledged';
    nextLedger.allTargetsCompleted = true;
  } else if (acknowledgedCount > 0) {
    nextLedger.overallStatus = 'partial_pending';
    nextLedger.allTargetsCompleted = false;
  } else {
    nextLedger.overallStatus = nextLedger.targets.every((t) => t.manualDraftOnly)
      ? 'draft_only'
      : 'dispatched_pending_returns';
    nextLedger.allTargetsCompleted = false;
  }

  nextLedger.updatedAt = returnedAt;
  return {
    ledger: nextLedger,
    handoffReturn,
  };
}

/**
 * US-134: Exact verified capability inventory across all execution paths:
 *   - BYOS Internal Self-Use (`agy`, `codex`)
 *   - Formal Enterprise BYOK (`byok`)
 *   - N1X Private vLLM (`n1x_vllm`)
 *   - Manual External Tools (`manual_tools`)
 *
 * Strictly separates tools from models, never hides limitations, enforces the
 * verbatim INTERNAL_SELF_USE_NOTICE on BYOS paths, and initiates ZERO delegations.
 */
export function getCapabilityInventory(
  rawQuery: CapabilityInventoryQuery = {},
): CapabilityInventoryResult {
  const query = CapabilityInventoryQuerySchema.parse(rawQuery);
  const generatedAt = new Date().toISOString();

  const buildByosCard = (
    client: 'agy' | 'codex',
  ): CapabilityPathCard => {
    const rejectionReasons: string[] = [];
    if (query.requireExternalDelivery || query.requestedTaskKind === 'external_delivery') {
      rejectionReasons.push(
        'BYOS 内部自用模式禁止直接对外交付客户，请切换企业 BYOK 或 N1X 私有 vLLM。',
      );
    }
    if (query.requirePerCallInterception) {
      rejectionReasons.push(
        '订阅客户端内部重试暂不可逐次拦截（retryInterceptionSupported=false）。',
      );
    }
    if (query.requireNativeSessionAttach) {
      rejectionReasons.push('原生外部会话直连尚未验证，仅支持单次隔离工作区或手工交接。');
    }
    if (!query.byosSubscriptionVerified) {
      rejectionReasons.push('无法核实官方订阅归属或存在改走付费 API 风险，已禁止自动委派。');
    }
    if (!query.modelIdentityVisible) {
      rejectionReasons.push('当前不可见实际运行模型，已标明模型未知并按必需条件拦截自动委派。');
    }

    const eligible = rejectionReasons.length === 0;
    return {
      pathId: client === 'agy' ? 'byos_agy' : 'byos_codex',
      executionMode: 'byos_internal_self_use',
      toolName:
        client === 'agy'
          ? 'Antigravity 官方本地订阅客户端 (agy)'
          : 'Codex 官方本地订阅客户端 (codex)',
      byosClient: client,
      availableModels: query.modelIdentityVisible
        ? client === 'agy'
          ? ['agy-local-subscription']
          : ['codex-local-subscription']
        : ['unknown_model_unverified'],
      modelIdentityKnown: query.modelIdentityVisible,
      accountOwnershipScope: query.byosSubscriptionVerified
        ? '已核实本机官方个人/内部订阅（已清除所有付费 API 密钥环境变量）'
        : '订阅归属待核实',
      verifiedCapabilities: [
        '隔离临时工作目录执行并在退出后清理',
        '启动前剥离全部 BYOK/PG 敏感环境变量',
        '禁止静默跨通道回退至付费 API',
      ],
      limitations: [
        INTERNAL_SELF_USE_NOTICE,
        '不支持逐次内部重试拦截（retryInterceptionSupported=false）',
        '强制阻断对外客户交付（externalCustomerDeliveryBlocked=true）',
        '不提供未验证的原生外部会话直连',
      ],
      meteringMethod: '本地订阅运行回执（无逐次上游账单票据，外部交付前须切换正式通道）',
      returnFormat: '受限草稿与结构化本地运行回执',
      retryInterceptionSupported: false,
      rawProviderCaptureRequired: false,
      externalCustomerDeliveryBlocked: true,
      nativeSessionAttachSupported: false,
      autoDelegationAllowed: eligible,
      recommendedAction: eligible
        ? 'allow_single_delegation'
        : query.requireExternalDelivery
          ? 'blocked'
          : 'manual_handoff_only',
      rejectionReasons,
      internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
    };
  };

  const byokRejections: string[] = [];
  if (!query.byokKeyConfigured) {
    byokRejections.push('未配置企业 BYOK 凭证，禁止无凭证调用或静默回退。');
  }
  if (query.requireNativeSessionAttach) {
    byokRejections.push('企业 BYOK 为受控 API 通道，不接管第三方桌面原生会话。');
  }

  const byokCard: CapabilityPathCard = {
    pathId: 'byok',
    executionMode: 'byok',
    toolName: '企业正式 BYOK API 出站通道',
    byosClient: null,
    availableModels: query.modelIdentityVisible
      ? ['byok-enterprise-model']
      : ['unknown_model_unverified'],
    modelIdentityKnown: query.modelIdentityVisible,
    accountOwnershipScope: '租户自有企业 API 账号（原始上游响应票据落库留存）',
    verifiedCapabilities: [
      '逐次请求拦截与策略/控制代次校验（retryInterceptionSupported=true）',
      '100% 原始 Provider 票据与 token 用量抓取',
      '通过 03→04 放行门禁后可用于正式客户交付',
      '预算预占与人工结案对账分离',
    ],
    limitations: [
      '需显式预算预占授权，不自动突破费用上限',
      '通道不可用时 fail-closed，禁止静默降级至其他通道',
    ],
    meteringMethod: '逐次预占 + 原始 Provider 响应票据精确结算',
    returnFormat: '结构化草稿、证据引用与原始计费回执',
    retryInterceptionSupported: true,
    rawProviderCaptureRequired: true,
    externalCustomerDeliveryBlocked: false,
    nativeSessionAttachSupported: false,
    autoDelegationAllowed: byokRejections.length === 0,
    recommendedAction:
      byokRejections.length === 0 ? 'allow_single_delegation' : 'blocked',
    rejectionReasons: byokRejections,
    internalSelfUseNotice: null,
  };

  const n1xRejections: string[] = [];
  if (!query.n1xEndpointHealthy) {
    n1xRejections.push('N1X 私有 vLLM 节点不可达或健康检查未通过，禁止静默切换云端。');
  }
  if (query.requireNativeSessionAttach) {
    n1xRejections.push('N1X 私有 vLLM 为局域网推理通道，不接管第三方桌面原生会话。');
  }

  const n1xCard: CapabilityPathCard = {
    pathId: 'n1x_vllm',
    executionMode: 'n1x_vllm',
    toolName: 'N1X 私有局域网 vLLM 推理通道',
    byosClient: null,
    availableModels: query.modelIdentityVisible
      ? ['n1x-private-vllm-qwen3-coder']
      : ['unknown_model_unverified'],
    modelIdentityKnown: query.modelIdentityVisible,
    accountOwnershipScope: '企业私有局域网算力节点（零公网数据出境）',
    verifiedCapabilities: [
      '逐次请求拦截与策略/控制代次校验（retryInterceptionSupported=true）',
      '原始推理遥测票据抓取与零公网数据外泄',
      '通过 03→04 放行门禁后可用于正式客户交付',
    ],
    limitations: [
      '仅限局域网 N1X 节点在线时可用',
      '节点不可用时严格 fail-closed，禁止静默转发至公网 API',
    ],
    meteringMethod: '本地算力遥测与原始请求票据计量',
    returnFormat: '结构化草稿、证据引用与本地算力回执',
    retryInterceptionSupported: true,
    rawProviderCaptureRequired: true,
    externalCustomerDeliveryBlocked: false,
    nativeSessionAttachSupported: false,
    autoDelegationAllowed: n1xRejections.length === 0,
    recommendedAction:
      n1xRejections.length === 0 ? 'allow_single_delegation' : 'blocked',
    rejectionReasons: n1xRejections,
    internalSelfUseNotice: null,
  };

  const manualCard: CapabilityPathCard = {
    pathId: 'manual_tools',
    executionMode: 'manual_handoff_only',
    toolName: '手工交接与外部草稿模式',
    byosClient: null,
    availableModels: [],
    modelIdentityKnown: true,
    accountOwnershipScope: '由操作人自行在目标工具内人工执行（无系统自动出站写入）',
    verifiedCapabilities: [
      '生成脱敏交接稿并保留来源版本、摘要指纹与待核清单',
      '零自动派发、零未授权外部写入、零隐藏计费',
    ],
    limitations: [
      '不支持自动委派执行，需人工复制交接稿并回填结构化回执',
      '外部系统写入权限未核实时始终仅保存交接稿',
    ],
    meteringMethod: '零自动计费（人工操作不产生自动模型调用）',
    returnFormat: '脱敏交接稿（仅保存交接稿）与人工回填回执',
    retryInterceptionSupported: false,
    rawProviderCaptureRequired: false,
    externalCustomerDeliveryBlocked: false,
    nativeSessionAttachSupported: false,
    autoDelegationAllowed: false,
    recommendedAction: 'manual_handoff_only',
    rejectionReasons: ['手工模式不支持自动委派，仅用于人工核对与手工交接。'],
    internalSelfUseNotice: null,
  };

  return {
    toolAndModelStrictlySeparated: true,
    delegationsInitiated: 0,
    requestedTaskKind: query.requestedTaskKind,
    cards: [
      buildByosCard('agy'),
      buildByosCard('codex'),
      byokCard,
      n1xCard,
      manualCard,
    ],
    generatedAt,
  };
}
