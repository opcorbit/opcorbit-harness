'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import {
  Ban,
  Bot,
  CheckCircle2,
  CheckSquare,
  Download,
  FileCheck2,
  FileDiff,
  FolderKanban,
  Home,
  Inbox,
  Lock,
  Menu,
  Moon,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import type { ExecutionMode } from '@contracts/identity';
import { defaultScopedCache } from '@/client-runtime';
import {
  Badge,
  BottomBar,
  Button,
  Drawer,
  InspectorPane,
  InternalSelfUseBanner,
  StagePane,
} from '@/ui/harness';
import {
  buildCanonicalThreeFieldJson,
  computeBrowserSha256Hex,
  computeSectionDiffs,
  renderOnePagerPreview,
  type DeliverableDraftView,
  type DeliverableOpportunityView,
  type DeliverablesInitialModel,
} from './model';
import styles from './deliverables.module.css';
import { AnnotationsEngineeringPanel } from './AnnotationsEngineeringPanel';

export interface DeliverablesWorkspaceProps {
  initialModel: DeliverablesInitialModel;
}

const NAV_ITEMS = [
  { href: '/today', label: '今日', icon: Home, active: false },
  { href: '/assistant', label: '主助手', icon: Bot, active: false },
  {
    href: '/opportunities',
    label: '商机查证',
    icon: FileCheck2,
    active: false,
  },
  {
    href: '/deliverables',
    label: '交付件',
    icon: CheckSquare,
    active: true,
  },
  { href: '/workboard', label: '工作项', icon: FolderKanban, active: false },
  { href: '/inbox', label: '收件箱', icon: Inbox, active: false },
] as const;

const STATUS_LABEL_MAP: Record<DeliverableDraftView['status'], string> = {
  draft_pending_review: '待独立复核',
  returned_for_revision: '已退回修订',
  approved_internal_only: '已内部核准',
  invalidated: '已失效（需重签）',
};

const STATUS_TONE_MAP: Record<
  DeliverableDraftView['status'],
  'info' | 'warn' | 'good' | 'bad'
> = {
  draft_pending_review: 'info',
  returned_for_revision: 'warn',
  approved_internal_only: 'good',
  invalidated: 'bad',
};

export function DeliverablesWorkspace({
  initialModel,
}: DeliverablesWorkspaceProps) {
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    initialModel.initialExecutionMode,
  );
  const [pendingMode, setPendingMode] = useState<ExecutionMode | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [revoked, setRevoked] = useState(false);

  const [opportunities, setOpportunities] = useState<
    DeliverableOpportunityView[]
  >(initialModel.opportunities);
  const [selectedOppId, setSelectedOppId] = useState<string>(
    initialModel.opportunities[0]?.opportunityId ?? 'opp_alpha_001',
  );

  const currentOpp =
    opportunities.find((o) => o.opportunityId === selectedOppId) ??
    opportunities[0]!;

  // 3-field checklist state
  const [serviceName, setServiceName] = useState(currentOpp.defaultServiceName);
  const [requiredInputsText, setRequiredInputsText] = useState(
    currentOpp.defaultRequiredInputs.join('\n'),
  );
  const [deliverableScope, setDeliverableScope] = useState(
    currentOpp.defaultDeliverableScope,
  );
  const [checkServiceName, setCheckServiceName] = useState(true);
  const [checkRequiredInputs, setCheckRequiredInputs] = useState(true);
  const [checkDeliverableScope, setCheckDeliverableScope] = useState(true);
  const [checkExpiry, setCheckExpiry] = useState(true);
  const [threeFieldDigest, setThreeFieldDigest] = useState<string>(
    '计算三字段摘要中...',
  );

  // SME Separation of Duties state
  const [singlePersonMode, setSinglePersonMode] = useState(false);
  const [singlePersonOptInAt, setSinglePersonOptInAt] = useState<string | null>(
    null,
  );
  const [stage1ConfirmedAt, setStage1ConfirmedAt] = useState<string | null>(
    null,
  );
  const [stage2ConfirmedAt, setStage2ConfirmedAt] = useState<string | null>(
    null,
  );

  // Release & Draft state
  const [issuedReleaseId, setIssuedReleaseId] = useState<string | null>(
    currentOpp.activeReleaseId,
  );
  const [releaseStatus, setReleaseStatus] = useState<
    'active' | 'invalidated' | 'revoked' | 'expired'
  >(currentOpp.activeReleaseStatus);
  const [draftHistory, setDraftHistory] = useState<DeliverableDraftView[]>([]);
  const [activeDraft, setActiveDraft] = useState<DeliverableDraftView | null>(
    null,
  );

  // Return-for-revision & redraft state
  const [returnReason, setReturnReason] = useState(
    '请进一步明确仅内部审阅边界，补充防外发提示。',
  );
  const [revisionIntent, setRevisionIntent] = useState<
    | 'clarify_scope_boundary'
    | 'refine_internal_watermark'
    | 'format_checklist_clarity'
    | 'tighten_wording_within_release'
  >('clarify_scope_boundary');
  const [revisionNote, setRevisionNote] = useState(
    '已补充不含未实测性能指标与对外报价边界声明',
  );

  // Download receipt & local reopen SHA-256 verification state
  const [downloadReceipt, setDownloadReceipt] = useState<{
    receiptId: string;
    releasedSha256: string;
    byteLength: number;
    releasedAt: string;
    contentUtf8: string;
  } | null>(null);
  const [reopenVerification, setReopenVerification] = useState<{
    verified: boolean;
    localSha256: string;
    byteLength: number;
    message: string;
  } | null>(null);

  // Feedback notices
  const [feedback, setFeedback] = useState<{
    tone: 'good' | 'warn' | 'bad' | 'info';
    text: string;
  } | null>(null);
  const [externalSendAlert, setExternalSendAlert] = useState<string | null>(
    null,
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    return defaultScopedCache.subscribeRevocation(() => {
      setRevoked(true);
      setActiveDraft(null);
      setDraftHistory([]);
      setDownloadReceipt(null);
      setReopenVerification(null);
    });
  }, []);

  // Sync form fields when switching opportunities
  const handleSelectOpportunity = (opp: DeliverableOpportunityView) => {
    setSelectedOppId(opp.opportunityId);
    setServiceName(opp.defaultServiceName);
    setRequiredInputsText(opp.defaultRequiredInputs.join('\n'));
    setDeliverableScope(opp.defaultDeliverableScope);
    setIssuedReleaseId(opp.activeReleaseId);
    setReleaseStatus(opp.activeReleaseStatus);
    setActiveDraft(null);
    setDraftHistory([]);
    setDownloadReceipt(null);
    setReopenVerification(null);
    setStage1ConfirmedAt(null);
    setStage2ConfirmedAt(null);
    setFeedback(null);
  };

  const requiredInputsList = useMemo(
    () =>
      requiredInputsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    [requiredInputsText],
  );

  // Recompute deterministic SHA-256 threeFieldValueDigest whenever 3 fields change
  useEffect(() => {
    let active = true;
    const payloadJson = buildCanonicalThreeFieldJson({
      serviceName: serviceName.trim() || '未命名服务',
      requiredInputs:
        requiredInputsList.length > 0 ? requiredInputsList : ['脱敏台账摘要'],
      deliverableScope: deliverableScope.trim() || '内部审阅版品牌单页',
    });
    void computeBrowserSha256Hex(payloadJson).then((hex) => {
      if (active) setThreeFieldDigest(hex);
    });
    return () => {
      active = false;
    };
  }, [serviceName, requiredInputsList, deliverableScope]);

  const handleToggleSinglePersonMode = (checked: boolean) => {
    setSinglePersonMode(checked);
    setSinglePersonOptInAt(checked ? new Date().toISOString() : null);
    setStage1ConfirmedAt(null);
    setStage2ConfirmedAt(null);
  };

  const handleStage1Confirm = () => {
    const now = new Date().toISOString();
    setStage1ConfirmedAt(now);
    setStage2ConfirmedAt(null);
    setFeedback({
      tone: 'info',
      text: '已完成第一阶段确认，请复核摘要与有效期后执行第二阶段独立确认。',
    });
  };

  const handleStage2Confirm = () => {
    if (!stage1ConfirmedAt) {
      setFeedback({
        tone: 'warn',
        text: '请先完成第一阶段确认，再按顺序执行第二阶段确认。',
      });
      return;
    }
    const stage1Ms = Date.parse(stage1ConfirmedAt);
    const stage2Iso = new Date(Math.max(Date.now(), stage1Ms + 1000)).toISOString();
    setStage2ConfirmedAt(stage2Iso);
    setFeedback({
      tone: 'good',
      text: '已完成两阶段顺序独立确认，满足放行审批前提。',
    });
  };

  const handleSupplementBuyerEvidence = () => {
    setOpportunities((prev) =>
      prev.map((opp) =>
        opp.opportunityId === currentOpp.opportunityId
          ? {
              ...opp,
              buyerVerified: true,
              missingBlockingDescription: null,
              evidenceVersion: opp.evidenceVersion + 1,
            }
          : opp,
      ),
    );
    setFeedback({
      tone: 'good',
      text: '已补充买单人角色依据并完成商机复核，当前可逐项勾选三字段签发素材放行许可。',
    });
  };

  const handleIssueReleaseAndRender = async () => {
    if (!currentOpp.buyerVerified) {
      setFeedback({
        tone: 'bad',
        text: `禁止放行：${currentOpp.missingBlockingDescription ?? '缺少买单人角色确认依据'}，请先补充证据后再申请素材放行。`,
      });
      return;
    }

    if (
      !checkServiceName ||
      !checkRequiredInputs ||
      !checkDeliverableScope ||
      !checkExpiry
    ) {
      setFeedback({
        tone: 'warn',
        text: '必须逐项勾选服务名称、所需输入、交付范围与有效期复核，漏选任一项不可签发许可。',
      });
      return;
    }

    if (singlePersonMode) {
      if (!singlePersonOptInAt || !stage1ConfirmedAt || !stage2ConfirmedAt) {
        setFeedback({
          tone: 'warn',
          text: '小微单人自审模式须先勾选显式开启，并依次完成第一阶段与第二阶段独立确认。',
        });
        return;
      }
      if (Date.parse(stage2ConfirmedAt) <= Date.parse(stage1ConfirmedAt)) {
        setFeedback({
          tone: 'bad',
          text: '第二阶段确认时间必须严格晚于第一阶段确认时间。',
        });
        return;
      }
    }

    const newRelId = `rel_${currentOpp.opportunityId.replace(/^opp_/, '')}_v${currentOpp.evidenceVersion}_${Date.now().toString(36)}`;
    const rendered = renderOnePagerPreview({
      serviceName,
      requiredInputs:
        requiredInputsList.length > 0 ? requiredInputsList : ['脱敏台账摘要'],
      deliverableScope,
      releaseId: newRelId,
      threeFieldDigest,
      version: 1,
    });
    const renderedSha256 = await computeBrowserSha256Hex(rendered.markdown);
    const now = new Date().toISOString();

    const draftV1: DeliverableDraftView = {
      draftId: `drf_${currentOpp.opportunityId.replace(/^opp_/, '')}_v1_${Date.now().toString(36)}`,
      opportunityId: currentOpp.opportunityId,
      releaseId: newRelId,
      artifactId: `art_${currentOpp.opportunityId.replace(/^opp_/, '')}_v1_${Date.now().toString(36)}`,
      version: 1,
      status: 'draft_pending_review',
      title: rendered.title,
      sections: rendered.sections,
      markdown: rendered.markdown,
      renderedSha256,
      returnReason: null,
      requiredChanges: [],
      approverName: initialModel.approverName,
      reviewerName: singlePersonMode
        ? `${initialModel.approverName}（单人自审）`
        : initialModel.reviewerName,
      sodModeLabel: singlePersonMode ? '小微单人自审（已标记）' : '默认双人分权复核',
      selfReviewMarker: singlePersonMode,
      updatedAt: now,
    };

    setIssuedReleaseId(newRelId);
    setReleaseStatus('active');
    setDraftHistory([draftV1]);
    setActiveDraft(draftV1);
    setDownloadReceipt(null);
    setReopenVerification(null);
    setOpportunities((prev) =>
      prev.map((opp) =>
        opp.opportunityId === currentOpp.opportunityId
          ? {
              ...opp,
              activeReleaseId: newRelId,
              activeReleaseStatus: 'active',
              activeArtifactId: draftV1.artifactId,
              activeArtifactStatus: 'draft_pending_review',
            }
          : opp,
      ),
    );
    setFeedback({
      tone: 'good',
      text: `已签发摘要绑定许可 ${newRelId} 并生成品牌单页 v1（仅依据三字段渲染，进入待独立复核）。`,
    });
  };

  const handleReturnForRevision = () => {
    if (!activeDraft || activeDraft.status === 'invalidated') return;
    if (returnReason.trim().length < 4) {
      setFeedback({ tone: 'warn', text: '退回修订必须填写明确的退回原因。' });
      return;
    }
    const updated: DeliverableDraftView = {
      ...activeDraft,
      status: 'returned_for_revision',
      returnReason: returnReason.trim(),
      requiredChanges: [revisionNote.trim() || '补充内部审阅与边界声明'],
      updatedAt: new Date().toISOString(),
    };
    setActiveDraft(updated);
    setDraftHistory((prev) =>
      prev.map((d) => (d.draftId === updated.draftId ? updated : d)),
    );
    setDownloadReceipt(null);
    setFeedback({
      tone: 'warn',
      text: `已退回 v${updated.version} 修订；该旧版本下载已禁止，请选择受控修订意图重新起稿。`,
    });
  };

  const handleRedraftNextVersion = async () => {
    if (!activeDraft || activeDraft.status !== 'returned_for_revision') return;
    const nextVersion = activeDraft.version + 1;
    const rendered = renderOnePagerPreview({
      serviceName,
      requiredInputs:
        requiredInputsList.length > 0 ? requiredInputsList : ['脱敏台账摘要'],
      deliverableScope,
      releaseId: activeDraft.releaseId,
      threeFieldDigest,
      version: nextVersion,
      revisionIntent,
      revisionNote,
    });
    const renderedSha256 = await computeBrowserSha256Hex(rendered.markdown);
    const nextDraft: DeliverableDraftView = {
      ...activeDraft,
      draftId: `drf_${currentOpp.opportunityId.replace(/^opp_/, '')}_v${nextVersion}_${Date.now().toString(36)}`,
      artifactId: `art_${currentOpp.opportunityId.replace(/^opp_/, '')}_v${nextVersion}_${Date.now().toString(36)}`,
      version: nextVersion,
      status: 'draft_pending_review',
      title: rendered.title,
      sections: rendered.sections,
      markdown: rendered.markdown,
      renderedSha256,
      updatedAt: new Date().toISOString(),
    };

    setDraftHistory((prev) => [...prev, nextDraft]);
    setActiveDraft(nextDraft);
    setDownloadReceipt(null);
    setReopenVerification(null);
    setFeedback({
      tone: 'info',
      text: `已生成修订版 v${nextVersion}，可下方对照版本差异并执行独立内部核准。`,
    });
  };

  const handleApproveInternalOnly = () => {
    if (!activeDraft || activeDraft.status !== 'draft_pending_review') return;
    const approved: DeliverableDraftView = {
      ...activeDraft,
      status: 'approved_internal_only',
      updatedAt: new Date().toISOString(),
    };
    setActiveDraft(approved);
    setDraftHistory((prev) =>
      prev.map((d) => (d.draftId === approved.draftId ? approved : d)),
    );
    setOpportunities((prev) =>
      prev.map((opp) =>
        opp.opportunityId === currentOpp.opportunityId
          ? { ...opp, activeArtifactStatus: 'approved_internal_only' }
          : opp,
      ),
    );
    setFeedback({
      tone: 'good',
      text: `已完成独立内部核准（v${approved.version}，仅限内部签收，零客户消息发出）。现在可放行下载并执行本地重开校验。`,
    });
  };

  const handleDownloadAndIssueReceipt = () => {
    if (!activeDraft || activeDraft.status !== 'approved_internal_only') {
      setFeedback({
        tone: 'bad',
        text: '仅已内部核准的最新有效版本允许放行下载；未核准、已退回或已失效版本不可下载。',
      });
      return;
    }
    const bytes = new TextEncoder().encode(activeDraft.markdown);
    const receiptId = `rcpt_${Date.now().toString(36)}`;
    setDownloadReceipt({
      receiptId,
      releasedSha256: activeDraft.renderedSha256,
      byteLength: bytes.byteLength,
      releasedAt: new Date().toISOString(),
      contentUtf8: activeDraft.markdown,
    });
    setReopenVerification(null);

    // Trigger browser file save download if available
    if (typeof window !== 'undefined' && typeof Blob !== 'undefined') {
      const blob = new Blob([bytes], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${activeDraft.draftId}-v${activeDraft.version}.md`;
      anchor.click();
      URL.revokeObjectURL(url);
    }

    setFeedback({
      tone: 'info',
      text: `已签发服务端放行回执 ${receiptId}。注意：服务端回执仅代表文件已放行，请重开本地文件核验 SHA-256 摘要。`,
    });
  };

  const handleVerifyReopenedBytes = async (
    bytes: Uint8Array,
    label: string,
  ) => {
    if (!downloadReceipt) return;
    const localSha256 = await computeBrowserSha256Hex(bytes);
    const verified = localSha256 === downloadReceipt.releasedSha256;
    setReopenVerification({
      verified,
      localSha256,
      byteLength: bytes.byteLength,
      message: verified
        ? `${label}：重开文件 SHA-256 与服务端放行摘要完全一致，本地保存核验通过。`
        : `${label}：重开文件 SHA-256 与服务端放行摘要不一致，禁止标记为已安全保存！`,
    });
  };

  const handleLocalFileInput = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    await handleVerifyReopenedBytes(new Uint8Array(buf), `文件 ${file.name}`);
  };

  const handleInvalidateCurrentOpportunity = () => {
    setReleaseStatus('invalidated');
    if (activeDraft) {
      const inv: DeliverableDraftView = {
        ...activeDraft,
        status: 'invalidated',
        returnReason: '上游商机依据已换版，依赖许可、单页与导出链接已同步失效',
        updatedAt: new Date().toISOString(),
      };
      setActiveDraft(inv);
      setDraftHistory((prev) =>
        prev.map((d) => ({ ...d, status: 'invalidated' })),
      );
    }
    setDownloadReceipt(null);
    setReopenVerification(null);
    setOpportunities((prev) =>
      prev.map((opp) =>
        opp.opportunityId === currentOpp.opportunityId
          ? {
              ...opp,
              evidenceVersion: opp.evidenceVersion + 1,
              policyEpoch: opp.policyEpoch + 1,
              activeReleaseStatus: 'invalidated',
              activeArtifactStatus: 'invalidated',
            }
          : opp,
      ),
    );
    setFeedback({
      tone: 'bad',
      text: `已对「${currentOpp.title}」执行联动失效：相关放行许可、单页草稿与下载链接均已作废，其他商机保持完全有效。已保存本地副本无法远程追回，须手工处置。`,
    });
  };

  const handleAttemptExternalSend = () => {
    setExternalSendAlert(
      '禁止外发（仅内部签收）：系统已拦截对外发送与自动分享请求，未向任何客户发送消息。',
    );
  };

  const previousDraftForDiff =
    draftHistory.length >= 2
      ? draftHistory[draftHistory.length - 2]!
      : null;

  const sectionDiffs = useMemo(() => {
    if (!previousDraftForDiff || !activeDraft) return null;
    if (previousDraftForDiff.draftId === activeDraft.draftId) return null;
    return computeSectionDiffs(previousDraftForDiff, activeDraft);
  }, [previousDraftForDiff, activeDraft]);

  return (
    <div className="orbit-shell" data-testid="deliverables-page">
      {/* 1. Desktop Left Icon Rail */}
      <nav className="rail" aria-label="主导航栏">
        <Link href="/" aria-label="工作台首页">
          <img src="/mark.svg" alt="OpcOrbit" className="logo" />
        </Link>
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`rail-item${item.active ? ' on' : ''}`}
              aria-current={item.active ? 'page' : undefined}
            >
              <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>

      {/* 2. Desktop Secondary Tree */}
      <aside className="tree" aria-label="交付件导航">
        <div className="brand">
          <span>交付件与放行</span>
        </div>
        <small className="caps">商机对照</small>
        {opportunities.map((opp) => (
          <button
            key={opp.opportunityId}
            type="button"
            className={`nav${opp.opportunityId === currentOpp.opportunityId ? ' on' : ''}`}
            onClick={() => handleSelectOpportunity(opp)}
          >
            <FileCheck2 size={15} aria-hidden="true" />
            <span className="cut">{opp.title}</span>
          </button>
        ))}
        <div className="rule" />
        <small className="caps">流程约束</small>
        <div style={{ padding: '4px 10px', fontSize: 12, color: 'var(--mut)' }}>
          仅限内部签收，严禁对外发送或自动分享。
        </div>
      </aside>

      {/* 3. Primary Stage */}
      <StagePane>
        <header className="mast">
          <Button
            variant="ghost"
            className="mobile-menu-trigger"
            aria-label="打开导航菜单"
            onClick={() => setDrawerOpen(true)}
          >
            <Menu size={18} aria-hidden="true" />
          </Button>
          <div className="grow">
            <strong>{initialModel.tenantName}</strong>
            <span className="mast-sub">素材放行 · 品牌单页 · 重开核验</span>
          </div>
          <Badge tone="bad">禁止外发（仅内部签收）</Badge>
          <Button
            variant="ghost"
            aria-label={theme === 'light' ? '切换深色主题' : '切换浅色主题'}
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? (
              <Moon size={16} aria-hidden="true" />
            ) : (
              <Sun size={16} aria-hidden="true" />
            )}
          </Button>
        </header>

        <InternalSelfUseBanner
          executionMode={executionMode}
          onSelectMode={(next) => {
            if (next !== executionMode) setPendingMode(next);
          }}
        />

        {pendingMode && (
          <div className="self-use-banner" role="alert">
            <span>
              切换运行路径需重新确认授权并新建运行，确认切换至 {pendingMode}？
            </span>
            <div className="actionRow">
              <Button
                variant="primary"
                onClick={() => {
                  setExecutionMode(pendingMode);
                  setPendingMode(null);
                }}
              >
                确认切换
              </Button>
              <Button onClick={() => setPendingMode(null)}>取消</Button>
            </div>
          </div>
        )}

        <main className={styles.workspaceBody}>
          {revoked ? (
            <section
              className={`${styles.statusCallout} ${styles.calloutBad}`}
              role="alert"
            >
              <strong>当前会话授权已撤销，已清空页面缓存内容。</strong>
              <span>请重新登录后再查看授权范围内的交付件与放行记录。</span>
            </section>
          ) : (
            <>
              <div>
                <h1>交付件放行与内部签收</h1>
                <p style={{ marginTop: 4 }}>
                  逐项核认三字段摘要并签发素材放行许可，在隔离视图内生成品牌单页、对照版本差异、独立核准并校验重开文件摘要。
                </p>
              </div>

              {/* Persistent External-Send Guard */}
              <div className={styles.guardBanner} role="region" aria-label="外发阻断提示">
                <div className="h" style={{ gap: 8 }}>
                  <Ban size={16} aria-hidden="true" />
                  <strong>禁止外发（仅内部签收）</strong>
                  <span>当前单页与不可变文件仅限内部核准存档，不支持客户外发。</span>
                </div>
                <Button onClick={handleAttemptExternalSend}>
                  测试外发拦截
                </Button>
              </div>

              {externalSendAlert && (
                <div
                  className={`${styles.statusCallout} ${styles.calloutBad}`}
                  role="alert"
                >
                  {externalSendAlert}
                </div>
              )}

              {feedback && (
                <div
                  className={`${styles.statusCallout} ${
                    feedback.tone === 'good'
                      ? styles.calloutGood
                      : feedback.tone === 'warn'
                        ? styles.calloutWarn
                        : feedback.tone === 'bad'
                          ? styles.calloutBad
                          : styles.calloutInfo
                  }`}
                  role="status"
                >
                  {feedback.text}
                </div>
              )}

              {/* Opportunity Selector Strip (Opp A vs Opp B Isolation View) */}
              <section className={styles.oppStrip} aria-label="商机切换">
                {opportunities.map((opp) => (
                  <button
                    key={opp.opportunityId}
                    type="button"
                    className={`${styles.oppTile}${
                      opp.opportunityId === currentOpp.opportunityId
                        ? ` ${styles.oppTileActive}`
                        : ''
                    }`}
                    onClick={() => handleSelectOpportunity(opp)}
                  >
                    <div className="between">
                      <strong>{opp.title}</strong>
                      <Badge
                        tone={
                          opp.activeReleaseStatus === 'active' ? 'good' : 'bad'
                        }
                      >
                        {opp.activeReleaseStatus === 'active'
                          ? '许可有效'
                          : '已失效'}
                      </Badge>
                    </div>
                    <small>
                      依据版本 v{opp.evidenceVersion} · 买单人核验：
                      {opp.buyerVerified ? '已确认角色' : '缺失待补'}
                    </small>
                  </button>
                ))}
              </section>

              {/* Card 1: Material Release Approval Card */}
              <section
                className={styles.sectionCard}
                aria-labelledby="release-card-heading"
              >
                <div className={styles.sectionHeader}>
                  <div>
                    <h2 id="release-card-heading">素材放行审批单</h2>
                    <small>
                      审批人：{initialModel.approverName} · 依据版本：v
                      {currentOpp.evidenceVersion}
                    </small>
                  </div>
                  <Badge tone={currentOpp.buyerVerified ? 'good' : 'bad'}>
                    {currentOpp.buyerVerified ? '买单人角色已证' : '缺买单人依据'}
                  </Badge>
                </div>

                {!currentOpp.buyerVerified && (
                  <div
                    className={`${styles.statusCallout} ${styles.calloutWarn}`}
                  >
                    <div>
                      <strong>当前禁止交接：</strong>
                      {currentOpp.missingBlockingDescription ??
                        '缺少买单人角色确认依据，即使三字段填齐也不可签发许可。'}
                    </div>
                    <div className="actionRow">
                      <Button
                        variant="primary"
                        onClick={handleSupplementBuyerEvidence}
                      >
                        补充买单人角色依据并复查
                      </Button>
                      <Link
                        href={`/opportunities/${currentOpp.opportunityId}`}
                        className="btn"
                      >
                        返回商机查证
                      </Link>
                    </div>
                  </div>
                )}

                <div className={styles.formGrid}>
                  <label className={styles.fieldLabel}>
                    <span>1. 服务名称</span>
                    <input
                      className={styles.textInput}
                      value={serviceName}
                      onChange={(e) => setServiceName(e.target.value)}
                    />
                  </label>
                  <label className={styles.fieldLabel}>
                    <span>3. 交付范围边界</span>
                    <input
                      className={styles.textInput}
                      value={deliverableScope}
                      onChange={(e) => setDeliverableScope(e.target.value)}
                    />
                  </label>
                  <label className={`${styles.fieldLabel} ${styles.fieldFull}`}>
                    <span>2. 所需输入清单（每行一项脱敏材料）</span>
                    <textarea
                      className={styles.textArea}
                      value={requiredInputsText}
                      onChange={(e) => setRequiredInputsText(e.target.value)}
                    />
                  </label>
                </div>

                <div className={styles.checklistGrid}>
                  <label className={styles.checklistRow}>
                    <input
                      type="checkbox"
                      checked={checkServiceName}
                      onChange={(e) => setCheckServiceName(e.target.checked)}
                    />
                    <span>已核验服务名称准确且不含虚构承诺</span>
                  </label>
                  <label className={styles.checklistRow}>
                    <input
                      type="checkbox"
                      checked={checkRequiredInputs}
                      onChange={(e) => setCheckRequiredInputs(e.target.checked)}
                    />
                    <span>已核验所需输入清单均为脱敏材料</span>
                  </label>
                  <label className={styles.checklistRow}>
                    <input
                      type="checkbox"
                      checked={checkDeliverableScope}
                      onChange={(e) =>
                        setCheckDeliverableScope(e.target.checked)
                      }
                    />
                    <span>已核验交付范围限定于内部审阅单页</span>
                  </label>
                  <label className={styles.checklistRow}>
                    <input
                      type="checkbox"
                      checked={checkExpiry}
                      onChange={(e) => setCheckExpiry(e.target.checked)}
                    />
                    <span>已复核放行许可 72 小时有效期与防外发限制</span>
                  </label>
                </div>

                <div className={styles.digestBox}>
                  <small>三字段值摘要（SHA-256 绑定放行许可）</small>
                  <code
                    className={styles.digestCode}
                    data-testid="three-field-digest"
                  >
                    {threeFieldDigest}
                  </code>
                  {issuedReleaseId && (
                    <small>
                      当前放行编号：{issuedReleaseId}（状态：
                      {releaseStatus === 'active' ? '有效' : '已失效'}）
                    </small>
                  )}
                </div>

                {/* SME Separation of Duties Controls */}
                <div className={styles.sodBox}>
                  <div className="between wrap">
                    <div className="h" style={{ gap: 8 }}>
                      <ShieldCheck size={16} aria-hidden="true" />
                      <strong>职责分离与审批模式</strong>
                    </div>
                    <Badge tone={singlePersonMode ? 'warn' : 'info'}>
                      {singlePersonMode ? '单人自审模式（需两步顺序确认）' : '默认双人分权'}
                    </Badge>
                  </div>

                  <label className={styles.checklistRow}>
                    <input
                      type="checkbox"
                      checked={singlePersonMode}
                      onChange={(e) =>
                        handleToggleSinglePersonMode(e.target.checked)
                      }
                    />
                    <span>
                      显式开启小微单人自审模式（强制记录自审标记，并须完成两阶段顺序独立确认）
                    </span>
                  </label>

                  {!singlePersonMode ? (
                    <small>
                      当前模式：批准人（{initialModel.approverName}）与独立复核人（
                      {initialModel.reviewerName}）分权审批，单页起稿方不可自行越权签发。
                    </small>
                  ) : (
                    <div className={styles.sodSteps}>
                      <Button onClick={handleStage1Confirm}>
                        {stage1ConfirmedAt
                          ? '已完成：第一阶段摘要确认'
                          : '第一阶段：核认三字段摘要'}
                      </Button>
                      <Button
                        disabled={!stage1ConfirmedAt}
                        onClick={handleStage2Confirm}
                      >
                        {stage2ConfirmedAt
                          ? '已完成：第二阶段独立确认'
                          : '第二阶段：独立复核并确认'}
                      </Button>
                    </div>
                  )}
                </div>

                <div className={styles.actionRow}>
                  <Button
                    variant="primary"
                    onClick={() => void handleIssueReleaseAndRender()}
                  >
                    签发放行许可并生成品牌单页
                  </Button>
                  <Button onClick={handleInvalidateCurrentOpportunity}>
                    模拟依据换版（联动失效）
                  </Button>
                </div>
              </section>

              {/* Card 2: Brand One-Pager Preview, Return-for-Revision & Diff Viewer */}
              <section
                className={styles.sectionCard}
                aria-labelledby="onepager-heading"
              >
                <div className={styles.sectionHeader}>
                  <div>
                    <h2 id="onepager-heading">品牌单页预览与版本复核</h2>
                    <small>
                      仅接受有效放行许可与三字段输入，严格隔离原始商机台账与历史会话
                    </small>
                  </div>
                  {activeDraft && (
                    <Badge tone={STATUS_TONE_MAP[activeDraft.status]}>
                      v{activeDraft.version} ·{' '}
                      {STATUS_LABEL_MAP[activeDraft.status]}
                    </Badge>
                  )}
                </div>

                {!activeDraft ? (
                  <div className={`${styles.statusCallout} ${styles.calloutInfo}`}>
                    请先完成上方素材放行审批，签发摘要绑定许可后即可生成品牌单页草稿。
                  </div>
                ) : (
                  <>
                    <div className={styles.onePagerFrame}>
                      <div className="between wrap">
                        <h3>{activeDraft.title}</h3>
                        <Badge tone="bad">禁止外发（仅内部签收）</Badge>
                      </div>
                      {activeDraft.sections.map((sec) => (
                        <div
                          key={sec.sectionKey}
                          className={styles.onePagerSection}
                        >
                          <strong>{sec.heading}</strong>
                          <pre className={styles.preBlock}>{sec.bodyMarkdown}</pre>
                        </div>
                      ))}
                      <small className={styles.digestCode}>
                        稿件渲染摘要：{activeDraft.renderedSha256}
                      </small>
                    </div>

                    {/* Side-by-Side Diff Viewer when v2+ exists */}
                    {sectionDiffs && previousDraftForDiff && (
                      <div style={{ display: 'grid', gap: 10 }}>
                        <div className="h" style={{ gap: 8 }}>
                          <FileDiff size={16} aria-hidden="true" />
                          <h3>
                            版本对照差异（v{previousDraftForDiff.version} → v
                            {activeDraft.version}）
                          </h3>
                        </div>
                        {activeDraft.returnReason && (
                          <small>退回依据：{activeDraft.returnReason}</small>
                        )}
                        <div className={styles.diffGrid}>
                          <div className={styles.diffColumn}>
                            <strong>上一版本 v{previousDraftForDiff.version}</strong>
                            {sectionDiffs.map((sec) => (
                              <div key={`prev-${sec.sectionKey}`}>
                                <small>{sec.heading}</small>
                                {sec.lines
                                  .filter((l) => l.kind !== 'added')
                                  .map((line, idx) => (
                                    <div
                                      key={idx}
                                      className={
                                        line.kind === 'removed'
                                          ? styles.diffLineRemoved
                                          : styles.diffLineUnchanged
                                      }
                                    >
                                      {line.text}
                                    </div>
                                  ))}
                              </div>
                            ))}
                          </div>
                          <div className={styles.diffColumn}>
                            <strong>当前版本 v{activeDraft.version}</strong>
                            {sectionDiffs.map((sec) => (
                              <div key={`cur-${sec.sectionKey}`}>
                                <small>{sec.heading}</small>
                                {sec.lines
                                  .filter((l) => l.kind !== 'removed')
                                  .map((line, idx) => (
                                    <div
                                      key={idx}
                                      className={
                                        line.kind === 'added'
                                          ? styles.diffLineAdded
                                          : styles.diffLineUnchanged
                                      }
                                    >
                                      {line.text}
                                    </div>
                                  ))}
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Return-for-Revision & Redraft & Approve Actions */}
                    <div className={styles.formGrid}>
                      <label className={styles.fieldLabel}>
                        <span>退回修订原因</span>
                        <input
                          className={styles.textInput}
                          value={returnReason}
                          onChange={(e) => setReturnReason(e.target.value)}
                          disabled={activeDraft.status === 'invalidated'}
                        />
                      </label>
                      <label className={styles.fieldLabel}>
                        <span>受控修订意图（限三字段内）</span>
                        <select
                          className={styles.selectInput}
                          value={revisionIntent}
                          onChange={(e) =>
                            setRevisionIntent(
                              e.target.value as typeof revisionIntent,
                            )
                          }
                          disabled={activeDraft.status === 'invalidated'}
                        >
                          <option value="clarify_scope_boundary">
                            澄清交付范围边界
                          </option>
                          <option value="refine_internal_watermark">
                            强化内部防外发水印
                          </option>
                          <option value="format_checklist_clarity">
                            优化所需输入清单排版
                          </option>
                          <option value="tighten_wording_within_release">
                            收紧措辞（严格对齐放行原文）
                          </option>
                        </select>
                      </label>
                      <label className={`${styles.fieldLabel} ${styles.fieldFull}`}>
                        <span>修订说明</span>
                        <input
                          className={styles.textInput}
                          value={revisionNote}
                          onChange={(e) => setRevisionNote(e.target.value)}
                          disabled={activeDraft.status === 'invalidated'}
                        />
                      </label>
                    </div>

                    <div className={styles.actionRow}>
                      <Button
                        disabled={activeDraft.status !== 'draft_pending_review'}
                        onClick={handleReturnForRevision}
                      >
                        <RotateCcw size={14} aria-hidden="true" />
                        退回修订
                      </Button>
                      <Button
                        disabled={activeDraft.status !== 'returned_for_revision'}
                        onClick={() => void handleRedraftNextVersion()}
                      >
                        生成修订新版本
                      </Button>
                      <Button
                        variant="primary"
                        disabled={activeDraft.status !== 'draft_pending_review'}
                        onClick={handleApproveInternalOnly}
                      >
                        <CheckCircle2 size={14} aria-hidden="true" />
                        独立内部核准（v{activeDraft.version}）
                      </Button>
                    </div>
                  </>
                )}
              </section>

              {/* Card 3: Immutable Save & Local Reopen SHA-256 Verification Widget */}
              <section
                className={styles.sectionCard}
                aria-labelledby="reopen-heading"
              >
                <div className={styles.sectionHeader}>
                  <div>
                    <h2 id="reopen-heading">不可变文件保存与重开摘要核验</h2>
                    <small>
                      服务端回执仅证明文件已放行，实际本地保存必须重开文件核对 SHA-256
                    </small>
                  </div>
                  <Badge tone="info">禁止自动分享</Badge>
                </div>

                <div className={styles.reopenWidget}>
                  <div className="actionRow">
                    <Button
                      variant="primary"
                      disabled={
                        !activeDraft ||
                        activeDraft.status !== 'approved_internal_only'
                      }
                      onClick={handleDownloadAndIssueReceipt}
                    >
                      <Download size={14} aria-hidden="true" />
                      放行下载并获取服务端回执
                    </Button>
                  </div>

                  {downloadReceipt && (
                    <>
                      <div className={styles.digestBox}>
                        <small>
                          服务端放行回执编号：{downloadReceipt.receiptId}（仅证明服务端放行，不代表本地落盘）
                        </small>
                        <code className={styles.digestCode}>
                          放行摘要：{downloadReceipt.releasedSha256}
                        </code>
                      </div>

                      <label className={styles.fieldLabel}>
                        <span>重开本地已保存文件进行 SHA-256 核验</span>
                        <input
                          type="file"
                          className={styles.fileInput}
                          onChange={(e) => void handleLocalFileInput(e)}
                        />
                      </label>

                      <div className={styles.actionRow}>
                        <Button
                          onClick={() =>
                            void handleVerifyReopenedBytes(
                              new TextEncoder().encode(
                                downloadReceipt.contentUtf8,
                              ),
                              '重开原样文件校验',
                            )
                          }
                        >
                          核验一致文件字节
                        </Button>
                        <Button
                          onClick={() =>
                            void handleVerifyReopenedBytes(
                              new TextEncoder().encode(
                                `${downloadReceipt.contentUtf8}\n[篡改字节]`,
                              ),
                              '重开异常文件校验',
                            )
                          }
                        >
                          模拟篡改字节校验
                        </Button>
                      </div>
                    </>
                  )}

                  {reopenVerification && (
                    <div
                      className={`${styles.statusCallout} ${
                        reopenVerification.verified
                          ? styles.calloutGood
                          : styles.calloutBad
                      }`}
                      role="status"
                    >
                      <strong>{reopenVerification.message}</strong>
                      <code className={styles.digestCode}>
                        重开摘要：{reopenVerification.localSha256}（
                        {reopenVerification.byteLength} 字节）
                      </code>
                    </div>
                  )}
                </div>
              </section>

              <div
                data-testid="deliverables-annotations-engineering-mount"
                style={{ marginTop: 18 }}
              >
                <AnnotationsEngineeringPanel />
              </div>
            </>
          )}
        </main>

        {/* Sticky Bottom Dock */}
        <BottomBar>
          <div className="h" style={{ gap: 8 }}>
            <Lock size={15} aria-hidden="true" />
            <small>禁止外发（仅内部签收）</small>
          </div>
          <div className="actionRow">
            <Button
              variant="primary"
              onClick={() => void handleIssueReleaseAndRender()}
              disabled={revoked}
            >
              签发放行许可
            </Button>
          </div>
        </BottomBar>
      </StagePane>

      {/* 4. Right Inspector Pane */}
      <InspectorPane title="合规与隔离状态">
        <div className="detail">
          <i>当前商机</i>
          <span>{currentOpp.title}</span>
        </div>
        <div className="detail">
          <i>依据版本</i>
          <span>v{currentOpp.evidenceVersion}</span>
        </div>
        <div className="detail">
          <i>策略代次</i>
          <span>{currentOpp.policyEpoch}</span>
        </div>
        <div className="detail">
          <i>外发限制</i>
          <span>禁止外发（仅内部签收）</span>
        </div>
        <div className="detail">
          <i>审批模式</i>
          <span>{singlePersonMode ? '小微单人自审' : '双人分权复核'}</span>
        </div>
        <div className="rule" />
        <div className="notice soft">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>
            任何上游依据换版或撤权都将即时阻断受影响旧链接，不影响其他独立商机的有效交付件。
          </span>
        </div>
      </InspectorPane>

      {/* Mobile Navigation Drawer */}
      <Drawer
        open={drawerOpen}
        title="工作台导航"
        onClose={() => setDrawerOpen(false)}
      >
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`nav${item.active ? ' on' : ''}`}
              onClick={() => setDrawerOpen(false)}
            >
              <Icon size={16} aria-hidden="true" />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </Drawer>
    </div>
  );
}
