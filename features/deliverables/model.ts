import type { ExecutionMode } from '@contracts/identity';
import type { SyntheticFixtureBundle } from '@fixtures/v1/opportunities';

export interface DeliverableOpportunityView {
  opportunityId: string;
  projectId: string;
  title: string;
  evidenceVersion: number;
  policyEpoch: number;
  controlEpoch?: number;
  buyerVerified: boolean;
  missingBlockingDescription: string | null;
  defaultServiceName: string;
  defaultRequiredInputs: string[];
  defaultDeliverableScope: string;
  activeReleaseId: string | null;
  activeReleaseStatus: 'active' | 'invalidated' | 'revoked' | 'expired';
  activeArtifactId: string | null;
  activeArtifactStatus:
    | 'draft_pending_review'
    | 'returned_for_revision'
    | 'approved_internal_only'
    | 'invalidated';
}

export interface DeliverableSectionView {
  sectionKey:
    | 'service_overview'
    | 'required_inputs_checklist'
    | 'deliverable_scope_boundary'
    | 'internal_review_watermark';
  heading: string;
  bodyMarkdown: string;
}

export interface ServerSessionActorView {
  actorId: string;
  tenantId: string;
  displayName: string;
  role: string;
  allowedProjectIds: string[];
}

export interface ServerApprovalDecisionView {
  decisionId: string;
  receiptId: string | null;
  reviewerActorId: string;
  approverActorId: string;
  sodMode: 'two_person' | 'single_person_self_review';
  selfReviewMarker: boolean;
  approvedVersion: number;
  approvedRenderedSha256: string;
  approvedAt: string;
  receiptSignature: string | null;
}

export interface ServerReleaseView {
  releaseId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  approverId: string;
  serviceName: string;
  requiredInputs: string[];
  deliverableScope: string;
  threeFieldValueDigest: string;
  evidenceVersion: number;
  policyEpoch: number;
  status: 'active' | 'invalidated' | 'expired' | 'revoked';
  version: number;
  sodMode: 'two_person' | 'single_person_self_review';
  selfReviewMarker: boolean;
  issuedAt: string;
  expiresAt: string;
}

export interface ServerDownloadReceiptView {
  receiptId: string;
  artifactId: string;
  releaseId: string;
  releasedSha256: string;
  byteLength: number;
  releasedAt: string;
  contentUtf8: string;
  requestId: string | null;
}

export interface ServerReopenVerificationView {
  verified: boolean;
  localSha256: string;
  byteLength: number;
  receiptId: string;
  verifiedAt: string;
  message: string;
}

export interface DeliverableDraftView {
  draftId: string;
  projectId: string;
  opportunityId: string;
  releaseId: string;
  artifactId: string;
  version: number;
  evidenceVersion: number;
  policyEpoch: number;
  status:
    | 'draft_pending_review'
    | 'returned_for_revision'
    | 'approved_internal_only'
    | 'invalidated';
  title: string;
  sections: DeliverableSectionView[];
  markdown: string;
  renderedSha256: string;
  returnReason: string | null;
  requiredChanges: string[];
  approverActorId: string;
  approverName: string;
  reviewerName: string | null;
  sodModeLabel: string;
  selfReviewMarker: boolean;
  updatedAt: string;
  approvalDecision: ServerApprovalDecisionView | null;
  persistedOnServer: boolean;
}

export interface DiffLineView {
  kind: 'added' | 'removed' | 'unchanged';
  text: string;
}

export interface SectionDiffView {
  sectionKey: string;
  heading: string;
  changed: boolean;
  previousText: string;
  currentText: string;
  lines: DiffLineView[];
}

export interface DeliverablesInitialModel {
  tenantName: string;
  approverName: string;
  reviewerName: string;
  initialExecutionMode: ExecutionMode;
  opportunities: DeliverableOpportunityView[];
}

export function buildDeliverablesInitialModel(
  fixtures: SyntheticFixtureBundle,
): DeliverablesInitialModel {
  const approver =
    fixtures.actors.find((a) => a.actorId === 'approver_a') ??
    fixtures.actors[0]!;
  const reviewer =
    fixtures.actors.find((a) => a.actorId === 'reviewer_b') ??
    fixtures.actors[1] ??
    approver;

  const opportunities: DeliverableOpportunityView[] = Object.values(
    fixtures.opportunities,
  ).map((opp) => {
    const visibleRelease =
      opp.releases.find((r) => r.visibleToOperator) ?? opp.releases[0] ?? null;
    const visibleArtifact =
      opp.artifacts.find((a) => a.visibleToOperator) ?? opp.artifacts[0] ?? null;
    const blocking = opp.missingEvidence.find((m) => m.blocksStage04Release);

    return {
      opportunityId: opp.opportunityId,
      projectId: opp.projectId,
      title: opp.title,
      evidenceVersion: opp.evidenceVersion,
      policyEpoch: opp.policyEpoch,
      buyerVerified: opp.buyerVerified,
      missingBlockingDescription: blocking?.description ?? null,
      defaultServiceName:
        visibleRelease?.serviceName ?? `${opp.title} · 内部核对服务`,
      defaultRequiredInputs: visibleRelease?.requiredInputs ?? [
        '脱敏台账摘要',
        '范围核对清单',
      ],
      defaultDeliverableScope:
        visibleRelease?.deliverableScope ?? '内部品牌单页草稿（仅限内部审阅）',
      activeReleaseId: visibleRelease?.releaseId ?? null,
      activeReleaseStatus: visibleRelease?.status ?? 'active',
      activeArtifactId: visibleArtifact?.artifactId ?? null,
      activeArtifactStatus:
        visibleArtifact?.approvalStatus ?? 'draft_pending_review',
    };
  });

  return {
    tenantName: fixtures.tenant.displayName,
    approverName: approver.displayName,
    reviewerName: reviewer.displayName,
    initialExecutionMode: fixtures.tenant.defaultExecutionMode,
    opportunities,
  };
}

/**
 * Pure SHA-256 hex helper using Web Crypto in browser with deterministic fallback.
 */
export async function computeBrowserSha256Hex(
  input: string | Uint8Array,
): Promise<string> {
  const bytes =
    typeof input === 'string' ? new TextEncoder().encode(input) : input;

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const hashBuffer = await crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // Deterministic non-crypto fallback only for environments without SubtleCrypto
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < bytes.length; i += 1) {
    const ch = bytes[i] ?? 0;
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const part = (
    ((h1 >>> 0).toString(16).padStart(8, '0') +
      (h2 >>> 0).toString(16).padStart(8, '0'))
      .repeat(4)
  ).slice(0, 64);
  return part;
}

export function buildCanonicalThreeFieldJson(params: {
  serviceName: string;
  requiredInputs: string[];
  deliverableScope: string;
}): string {
  return JSON.stringify({
    deliverableScope: params.deliverableScope,
    requiredInputs: [...params.requiredInputs],
    serviceName: params.serviceName,
  });
}

export function renderOnePagerPreview(params: {
  serviceName: string;
  requiredInputs: string[];
  deliverableScope: string;
  releaseId: string;
  threeFieldDigest: string;
  version: number;
  revisionIntent?: string | null;
  revisionNote?: string;
}): { title: string; sections: DeliverableSectionView[]; markdown: string } {
  const title = `${params.serviceName} · 品牌单页（内部审阅 v${params.version}）`;
  const scopeExtra =
    params.revisionIntent === 'clarify_scope_boundary'
      ? `\n\n> 边界澄清：严格限定在已放行范围内，不包含未验证性能指标或对外报价。${params.revisionNote ? `（${params.revisionNote}）` : ''}`
      : params.revisionIntent === 'tighten_wording_within_release'
        ? `\n\n> 措辞收紧：仅引用放行三字段原文，未新增未核查事实。${params.revisionNote ? `（${params.revisionNote}）` : ''}`
        : '';

  const checklistBody =
    params.revisionIntent === 'format_checklist_clarity'
      ? params.requiredInputs
          .map((item, idx) => `${idx + 1}. [必需输入] ${item}`)
          .join('\n')
      : params.requiredInputs.map((item) => `- ${item}`).join('\n');

  const watermarkExtra =
    params.revisionIntent === 'refine_internal_watermark'
      ? '\n- 水印强化：禁止任何形式外发、转寄或自动分享。'
      : '';

  const sections: DeliverableSectionView[] = [
    {
      sectionKey: 'service_overview',
      heading: '服务概览',
      bodyMarkdown: `**服务名称**：${params.serviceName}\n\n本单页严格基于已放行三字段生成，不读取原始商机台账、未公开报价及上阶段会话记录。`,
    },
    {
      sectionKey: 'required_inputs_checklist',
      heading: '所需输入清单',
      bodyMarkdown: checklistBody,
    },
    {
      sectionKey: 'deliverable_scope_boundary',
      heading: '交付范围边界',
      bodyMarkdown: `${params.deliverableScope}${scopeExtra}`,
    },
    {
      sectionKey: 'internal_review_watermark',
      heading: '内部审阅与防外发声明',
      bodyMarkdown: [
        `- 放行许可编号：${params.releaseId}`,
        `- 三字段摘要：${params.threeFieldDigest}`,
        `- 当前版本：v${params.version}`,
        '- 分发限制：禁止外发（仅内部签收）',
      ].join('\n') + watermarkExtra,
    },
  ];

  const markdown = [
    `# ${title}`,
    '',
    ...sections.flatMap((s) => [`## ${s.heading}`, '', s.bodyMarkdown, '']),
  ].join('\n');

  return { title, sections, markdown };
}

// Hirschberg's longest common subsequence. Report matching indices in order,
// using rolling rows sized to the shorter input and shared by all subproblems.
function matchLines(
  first: readonly string[],
  second: readonly string[],
  match: (firstIndex: number, secondIndex: number) => void,
): void {
  let scores: [Uint32Array, Uint32Array] | undefined;

  function scoreHalf(
    row: Uint32Array,
    firstStart: number,
    firstEnd: number,
    secondStart: number,
    secondEnd: number,
    reverse: boolean,
  ): void {
    const width = secondEnd - secondStart;
    row.fill(0, 0, width + 1);
    for (let i = 0; i < firstEnd - firstStart; i += 1) {
      const line = first[reverse ? firstEnd - 1 - i : firstStart + i];
      let diagonal = 0;
      for (let j = 1; j <= width; j += 1) {
        const above = row[j]!;
        const other = second[reverse ? secondEnd - j : secondStart + j - 1];
        row[j] = line === other ? diagonal + 1 : Math.max(above, row[j - 1]!);
        diagonal = above;
      }
    }
  }

  function split(
    firstStart: number,
    firstEnd: number,
    secondStart: number,
    secondEnd: number,
  ): void {
    if (firstEnd - firstStart === 1) {
      for (let j = secondStart; j < secondEnd; j += 1) {
        if (first[firstStart] === second[j]) {
          match(firstStart, j);
          break;
        }
      }
      return;
    }

    const width = secondEnd - secondStart;
    if (!scores) {
      // A disjoint middle has no matches and needs no scoring pass.
      const candidates = new Set(second.slice(secondStart, secondEnd));
      let i = firstStart;
      while (i < firstEnd && !candidates.has(first[i]!)) i += 1;
      if (i === firstEnd) return;
      scores = [new Uint32Array(width + 1), new Uint32Array(width + 1)];
    }

    const [forward, backward] = scores;
    const firstMid = firstStart + Math.floor((firstEnd - firstStart) / 2);
    scoreHalf(forward, firstStart, firstMid, secondStart, secondEnd, false);
    scoreHalf(backward, firstMid, firstEnd, secondStart, secondEnd, true);

    let best = 0;
    let secondMid = secondStart;
    for (let j = 0; j <= width; j += 1) {
      const length = forward[j]! + backward[width - j]!;
      if (length > best) {
        best = length;
        secondMid = secondStart + j;
      }
    }
    if (best === 0) return;
    visit(firstStart, firstMid, secondStart, secondMid);
    visit(firstMid, firstEnd, secondMid, secondEnd);
  }

  function visit(
    firstStart: number,
    firstEnd: number,
    secondStart: number,
    secondEnd: number,
  ): void {
    while (
      firstStart < firstEnd &&
      secondStart < secondEnd &&
      first[firstStart] === second[secondStart]
    ) {
      match(firstStart, secondStart);
      firstStart += 1;
      secondStart += 1;
    }

    const suffixEnd = firstEnd;
    while (
      firstStart < firstEnd &&
      secondStart < secondEnd &&
      first[firstEnd - 1] === second[secondEnd - 1]
    ) {
      firstEnd -= 1;
      secondEnd -= 1;
    }

    if (firstStart < firstEnd && secondStart < secondEnd) {
      split(firstStart, firstEnd, secondStart, secondEnd);
    }
    while (firstEnd < suffixEnd) {
      match(firstEnd, secondEnd);
      firstEnd += 1;
      secondEnd += 1;
    }
  }

  visit(0, first.length, 0, second.length);
}

function diffLines(previousText: string, currentText: string): DiffLineView[] {
  const previous = previousText ? previousText.split('\n') : [];
  const current = currentText ? currentText.split('\n') : [];
  const lines: DiffLineView[] = [];
  let previousIndex = 0;
  let currentIndex = 0;

  // Each side is consumed monotonically. A match is the only row shared by both.
  function emitChanges(previousEnd: number, currentEnd: number): void {
    for (; previousIndex < previousEnd; previousIndex += 1) {
      lines.push({ kind: 'removed', text: previous[previousIndex]! });
    }
    for (; currentIndex < currentEnd; currentIndex += 1) {
      lines.push({ kind: 'added', text: current[currentIndex]! });
    }
  }

  function emitMatch(oldMatch: number, newMatch: number): void {
    emitChanges(oldMatch, newMatch);
    lines.push({ kind: 'unchanged', text: previous[oldMatch]! });
    previousIndex += 1;
    currentIndex += 1;
  }

  if (previous.length >= current.length) {
    matchLines(previous, current, emitMatch);
  } else {
    matchLines(current, previous, (newMatch, oldMatch) => emitMatch(oldMatch, newMatch));
  }
  emitChanges(previous.length, current.length);
  return lines;
}

function diffSection(
  { sectionKey, heading }: DeliverableSectionView,
  previous: string | undefined,
  current: string | undefined,
): SectionDiffView {
  const previousText = previous ?? '';
  const currentText = current ?? '';
  return {
    sectionKey,
    heading,
    changed: previous !== current,
    previousText,
    currentText,
    lines: diffLines(previousText, currentText),
  };
}

export function computeSectionDiffs(
  previous: DeliverableDraftView,
  current: DeliverableDraftView,
): SectionDiffView[] {
  const previousSections = new Map(
    previous.sections.map((section) => [section.sectionKey, section]),
  );
  const currentKeys = new Set(current.sections.map((section) => section.sectionKey));
  const diffs = current.sections.map((section) =>
    diffSection(
      section,
      previousSections.get(section.sectionKey)?.bodyMarkdown,
      section.bodyMarkdown,
    ),
  );
  for (const section of previous.sections) {
    if (!currentKeys.has(section.sectionKey)) {
      diffs.push(diffSection(section, section.bodyMarkdown, undefined));
    }
  }
  return diffs;
}
