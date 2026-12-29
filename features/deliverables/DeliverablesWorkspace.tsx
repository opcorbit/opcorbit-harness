'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
} from 'react';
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
  Maximize2,
  Menu,
  Minimize2,
  Moon,
  RefreshCw,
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
  FocusGuard,
  InspectorPane,
  InternalSelfUseBanner,
  StagePane,
} from '@/ui/harness';
import {
  beginApprovalStage1,
  completeApprovalStage2,
  createClientIdempotencyKey,
  fetchDeliverablesServerSnapshot,
  isApprovalConfirmationReady,
  requestServerDownloadReceipt,
  requestServerJson,
  submitDeliverableApproval,
  submitExternalSendProbe,
  submitGenerateDraftFromRelease,
  submitIssueReleaseAndGenerateDraft,
  submitOpportunityCascadeInvalidation,
  submitRedraftDeliverable,
  submitReturnDeliverableForRevision,
  submitServerReopenVerification,
  submitSupplementBuyerEvidence,
  type ApprovalStageConfirmation,
  type ClientFailure,
  type ServerDeliverablesSnapshot,
} from './approval-client';
import {
  buildCanonicalThreeFieldJson,
  computeBrowserSha256Hex,
  computeSectionDiffs,
  type DeliverableDraftView,
  type DeliverableOpportunityView,
  type DeliverablesInitialModel,
  type ServerDownloadReceiptView,
  type ServerReleaseView,
  type ServerReopenVerificationView,
  type ServerSessionActorView,
} from './model';
import styles from './deliverables.module.css';
import { AnnotationsEngineeringPanel } from './AnnotationsEngineeringPanel';

export interface DeliverablesWorkspaceProps {
  initialModel: DeliverablesInitialModel;
  hasLiveSession?: boolean;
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
  approved_internal_only: '已落库核准',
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

interface ArrivalTarget {
  opportunityId: string;
  evidenceVersion: number;
}

type ArrivalQuery =
  | { kind: 'unscoped' | 'pending' | 'invalid' }
  | { kind: 'target'; target: ArrivalTarget };

type ArrivalSource =
  | { kind: 'rehearsal'; opportunities: DeliverableOpportunityView[] }
  | { kind: 'live'; snapshot: ServerDeliverablesSnapshot };

const ARRIVAL_MESSAGES = {
  pending: '正在切换或同步当前交付来源，请稍候。',
  invalid: '交付定位参数无效。链接须各包含一个商机编号和正整数依据版本。',
  unavailable: '商机不存在或当前身份无权访问。',
  ambiguous: '当前来源中的商机匹配不唯一，请返回商机查证。',
  wrongVersion: '依据版本已变更，请返回商机查证重新打开当前版本。',
  failed: '交付来源访问失败，未能核实当前交付信息。',
} as const;

interface ReleaseFieldValues {
  serviceName: string;
  requiredInputsText: string;
  deliverableScope: string;
}

type ArrivalProjection =
  | { kind: 'blocked'; reason: keyof typeof ARRIVAL_MESSAGES }
  | {
      kind: 'ready';
      opportunity: DeliverableOpportunityView;
      fields: ReleaseFieldValues;
      drafts: DeliverableDraftView[];
      executionMode: ExecutionMode | null;
    };

function parseArrivalQuery(
  search: Pick<URLSearchParams, 'getAll'> | null,
): ArrivalQuery {
  if (!search) return { kind: 'pending' };

  const ids = search.getAll('opportunityId');
  const versions = search.getAll('evidenceVersion');
  if (ids.length === 0 && versions.length === 0) return { kind: 'unscoped' };

  const [opportunityId] = ids;
  const [rawVersion] = versions;
  if (
    ids.length !== 1 ||
    versions.length !== 1 ||
    !opportunityId ||
    opportunityId !== opportunityId.trim() ||
    !rawVersion ||
    !/^\d+$/.test(rawVersion)
  ) {
    return { kind: 'invalid' };
  }

  const evidenceVersion = Number(rawVersion);
  if (!Number.isSafeInteger(evidenceVersion) || evidenceVersion <= 0) {
    return { kind: 'invalid' };
  }

  return { kind: 'target', target: { opportunityId, evidenceVersion } };
}

function compareDrafts(a: DeliverableDraftView, b: DeliverableDraftView) {
  return a.version - b.version || a.updatedAt.localeCompare(b.updatedAt);
}

function projectArrival(
  target: ArrivalTarget,
  source: ArrivalSource,
): ArrivalProjection {
  const opportunities =
    source.kind === 'live' ? source.snapshot.opportunities : source.opportunities;
  const matching = opportunities.filter(
    (opp) => opp.opportunityId === target.opportunityId,
  );
  const [opportunity] = matching;
  if (
    !opportunity ||
    (source.kind === 'live' &&
      matching.some(
        (opp) => !source.snapshot.actor.allowedProjectIds.includes(opp.projectId),
      ))
  ) {
    return { kind: 'blocked', reason: 'unavailable' };
  }
  if (matching.length !== 1) return { kind: 'blocked', reason: 'ambiguous' };
  if (opportunity.evidenceVersion !== target.evidenceVersion) {
    return { kind: 'blocked', reason: 'wrongVersion' };
  }

  if (source.kind === 'rehearsal') {
    return {
      kind: 'ready',
      opportunity,
      fields: {
        serviceName: opportunity.defaultServiceName,
        requiredInputsText: opportunity.defaultRequiredInputs.join('\n'),
        deliverableScope: opportunity.defaultDeliverableScope,
      },
      drafts: [],
      executionMode: null,
    };
  }

  const matchesEvidence = (record: ArrivalTarget & { projectId: string }) =>
    record.opportunityId === opportunity.opportunityId &&
    record.projectId === opportunity.projectId &&
    record.evidenceVersion === target.evidenceVersion;
  const releases = source.snapshot.releases.filter(
    (release) =>
      release.tenantId === source.snapshot.actor.tenantId && matchesEvidence(release),
  );
  const release =
    releases.find((item) => item.status === 'active') ?? releases.at(-1);

  return {
    kind: 'ready',
    opportunity,
    fields: {
      // The snapshot's default fields may come from a release on an earlier evidence version.
      serviceName: release?.serviceName ?? `${opportunity.title} · 内部核对服务`,
      requiredInputsText: (
        release?.requiredInputs ?? ['脱敏台账摘要', '范围核对清单']
      ).join('\n'),
      deliverableScope:
        release?.deliverableScope ?? '内部品牌单页草稿（仅限内部审阅）',
    },
    drafts: source.snapshot.drafts.filter(matchesEvidence).sort(compareDrafts),
    executionMode: source.snapshot.executionMode,
  };
}

export function DeliverablesWorkspace(props: DeliverablesWorkspaceProps) {
  const query = parseArrivalQuery(useSearchParams());
  // Keep session loss blocked for the lifetime of this page.
  const [hasSeenLiveSession, setHasSeenLiveSession] = useState(
    Boolean(props.hasLiveSession),
  );
  if (props.hasLiveSession && !hasSeenLiveSession) setHasSeenLiveSession(true);

  if (query.kind === 'unscoped') return <DeliverablesWorkbench {...props} />;
  if (query.kind !== 'target') {
    return <ArrivalView arrival={{ kind: 'blocked', reason: query.kind }} />;
  }

  const { target } = query;
  const targetKey = JSON.stringify([target.opportunityId, target.evidenceVersion]);
  if (props.hasLiveSession) {
    return <LiveArrival key={targetKey} target={target} />;
  }
  if (hasSeenLiveSession) {
    return <ArrivalView arrival={{ kind: 'blocked', reason: 'unavailable' }} />;
  }

  const arrival = projectArrival(target, {
    kind: 'rehearsal',
    opportunities: props.initialModel.opportunities,
  });
  return <ArrivalView key={targetKey} arrival={arrival} />;
}

function LiveArrival({ target }: { target: ArrivalTarget }) {
  const { opportunityId, evidenceVersion } = target;
  const [arrival, setArrival] = useState<ArrivalProjection>({
    kind: 'blocked',
    reason: 'pending',
  });
  const [startingGeneration] = useState(() => defaultScopedCache.generation);

  useEffect(() => {
    let current = true;
    const revoke = () => {
      current = false;
      setArrival({ kind: 'blocked', reason: 'unavailable' });
    };
    const unsubscribe = defaultScopedCache.subscribeRevocation(revoke);

    async function loadArrival() {
      try {
        const result = await fetchDeliverablesServerSnapshot({
          fetchImpl: (input, init) => fetch(input, { ...init, cache: 'no-store' }),
        });
        if (!current) return;
        if (result.ok) {
          setArrival(
            projectArrival(
              { opportunityId, evidenceVersion },
              { kind: 'live', snapshot: result.data },
            ),
          );
        } else if (result.clearClientCache || result.kind === 'revoked') {
          defaultScopedCache.clearAllOnRevocation();
        } else {
          setArrival({
            kind: 'blocked',
            reason: result.kind === 'forbidden' ? 'unavailable' : 'failed',
          });
        }
      } catch {
        if (current) setArrival({ kind: 'blocked', reason: 'failed' });
      }
    }

    if (defaultScopedCache.generation === startingGeneration) {
      void loadArrival();
    } else {
      revoke();
    }
    return () => {
      current = false;
      unsubscribe();
    };
  }, [opportunityId, evidenceVersion, startingGeneration]);

  return <ArrivalView arrival={arrival} />;
}

function ArrivalView({ arrival }: { arrival: ArrivalProjection }) {
  const [selectedDraftId, setSelectedDraftId] = useState<string | null>(null);
  if (arrival.kind === 'blocked') {
    const pending = arrival.reason === 'pending';
    return (
      <main className={styles.workspaceBody} data-testid="deliverables-page">
        <section
          className={`${styles.statusCallout} ${pending ? styles.calloutInfo : styles.calloutBad}`}
          role={pending ? 'status' : 'alert'}
        >
          <h1>{pending ? '正在定位交付件' : '交付定位已阻断'}</h1>
          <p>{ARRIVAL_MESSAGES[arrival.reason]}</p>
          <Link href="/opportunities" className="btn">
            返回商机查证
          </Link>
        </section>
      </main>
    );
  }

  const { opportunity, fields, drafts, executionMode } = arrival;
  const draft =
    drafts.find((item) => item.draftId === selectedDraftId) ?? drafts.at(-1);
  return (
    <main className={styles.workspaceBody} data-testid="deliverables-page">
      <div className={styles.sectionHeader}>
        <div>
          <h1>{opportunity.title}</h1>
          <p>依据版本 v{opportunity.evidenceVersion} · 只读定位</p>
        </div>
        <div className={styles.actionRow}>
          <Link href="/opportunities" className="btn">
            返回商机查证
          </Link>
          <Link href="/deliverables" className="btn">
            交付件工作台
          </Link>
        </div>
      </div>
      {executionMode ? (
        <InternalSelfUseBanner executionMode={executionMode} />
      ) : (
        <div
          className={`${styles.statusCallout} ${styles.calloutInfo}`}
          role="status"
        >
          离线合成演练，仅供查看示例。
        </div>
      )}
      <section
        className={styles.sectionCard}
        aria-labelledby="arrival-release-heading"
      >
        <h2 id="arrival-release-heading">素材放行审批单</h2>
        <ReleaseFields values={fields} />
      </section>
      <section
        className={styles.sectionCard}
        aria-labelledby="arrival-draft-heading"
      >
        <h2 id="arrival-draft-heading">品牌单页预览</h2>
        <DraftVersionStrip
          drafts={drafts}
          activeDraftId={draft?.draftId}
          onSelect={setSelectedDraftId}
        />
        {draft ? (
          <>
            <Badge tone={STATUS_TONE_MAP[draft.status]}>
              v{draft.version} · {STATUS_LABEL_MAP[draft.status]}
            </Badge>
            <DraftPreview draft={draft} />
          </>
        ) : (
          <p className={`${styles.statusCallout} ${styles.calloutInfo}`}>
            当前依据版本暂无已同步的品牌单页草稿。
          </p>
        )}
      </section>
    </main>
  );
}

function ReleaseFields({
  values,
  onChange,
}: {
  values: ReleaseFieldValues;
  onChange?: Record<keyof ReleaseFieldValues, (value: string) => void>;
}) {
  return (
    <div className={styles.formGrid}>
      <label className={styles.fieldLabel}>
        <span>1. 服务名称</span>
        <input
          className={styles.textInput}
          value={values.serviceName}
          readOnly={!onChange}
          onChange={(e) => onChange?.serviceName(e.target.value)}
        />
      </label>
      <label className={styles.fieldLabel}>
        <span>3. 交付范围边界</span>
        <input
          className={styles.textInput}
          value={values.deliverableScope}
          readOnly={!onChange}
          onChange={(e) => onChange?.deliverableScope(e.target.value)}
        />
      </label>
      <label className={`${styles.fieldLabel} ${styles.fieldFull}`}>
        <span>2. 所需输入清单（每行一项脱敏材料）</span>
        <textarea
          className={styles.textArea}
          value={values.requiredInputsText}
          readOnly={!onChange}
          onChange={(e) => onChange?.requiredInputsText(e.target.value)}
        />
      </label>
    </div>
  );
}

function DraftVersionStrip({
  drafts,
  activeDraftId,
  onSelect,
}: {
  drafts: DeliverableDraftView[];
  activeDraftId: string | undefined;
  onSelect: (draftId: string) => void;
}) {
  if (drafts.length < 2) return null;
  return (
    <div className={styles.draftVersionStrip} aria-label="服务端稿件版本切换">
      <small>已落库草稿版本：</small>
      {drafts.map((draft) => (
        <Button
          key={draft.draftId}
          variant={draft.draftId === activeDraftId ? 'primary' : 'default'}
          data-testid={`draft-select-${draft.draftId}`}
          onClick={() => onSelect(draft.draftId)}
        >
          v{draft.version} · {STATUS_LABEL_MAP[draft.status]}
        </Button>
      ))}
    </div>
  );
}

function DraftPreview({ draft }: { draft: DeliverableDraftView }) {
  return (
    <div
      className={styles.onePagerFrame}
      data-testid="active-draft-card"
      data-draft-id={draft.draftId}
      data-draft-status={draft.status}
      data-draft-version={draft.version}
    >
      <div className="between wrap">
        <h3>{draft.title}</h3>
        <Badge tone="bad">禁止外发（仅内部签收）</Badge>
      </div>
      {draft.sections.map((section) => (
        <div key={section.sectionKey} className={styles.onePagerSection}>
          <strong>{section.heading}</strong>
          <pre className={styles.preBlock}>{section.bodyMarkdown}</pre>
        </div>
      ))}
      <small className={styles.digestCode}>
        草稿编号：{draft.draftId} · 渲染摘要：{draft.renderedSha256}
      </small>
    </div>
  );
}

function DeliverablesWorkbench({
  initialModel,
  hasLiveSession = false,
}: DeliverablesWorkspaceProps) {
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    initialModel.initialExecutionMode,
  );
  const [pendingMode, setPendingMode] = useState<ExecutionMode | null>(null);
  const [modeSubmitting, setModeSubmitting] = useState(false);
  const [sessionPolicyEpoch, setSessionPolicyEpoch] = useState<number>(1);
  const [controlEpoch, setControlEpoch] = useState<number>(1);
  const [currentActor, setCurrentActor] =
    useState<ServerSessionActorView | null>(null);
  const [serverSynced, setServerSynced] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [focusMode, setFocusMode] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [revoked, setRevoked] = useState(false);

  const [opportunities, setOpportunities] = useState<
    DeliverableOpportunityView[]
  >(initialModel.opportunities);
  const [serverReleases, setServerReleases] = useState<ServerReleaseView[]>([]);
  const [allServerDrafts, setAllServerDrafts] = useState<
    DeliverableDraftView[]
  >([]);
  const [selectedOppId, setSelectedOppId] = useState<string>(
    initialModel.opportunities[0]?.opportunityId ?? 'opp_alpha_001',
  );
  const [selectedDraftId, setSelectedDraftId] = useState<string | null>(null);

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

  // Separation of Duties & release two-stage confirmation state
  const [singlePersonMode, setSinglePersonMode] = useState(false);
  const [singlePersonOptInAt, setSinglePersonOptInAt] = useState<string | null>(
    null,
  );
  const [releaseStage1At, setReleaseStage1At] = useState<string | null>(null);
  const [releaseStage2At, setReleaseStage2At] = useState<string | null>(null);

  // Deliverable internal approval two-stage confirmation state (non-skippable)
  const [approveStage1, setApproveStage1] =
    useState<ApprovalStageConfirmation | null>(null);
  const [approveStage2, setApproveStage2] =
    useState<ApprovalStageConfirmation | null>(null);
  const [approvalSuccessReceipt, setApprovalSuccessReceipt] = useState<{
    draftId: string;
    version: number;
    receiptId: string;
    requestId: string | null;
    approvedAt: string;
  } | null>(null);
  const [approvalError, setApprovalError] = useState<{
    code: string;
    status: number;
    message: string;
  } | null>(null);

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

  // Server-backed download receipt & reopen SHA-256 verification state
  const [downloadReceipt, setDownloadReceipt] =
    useState<ServerDownloadReceiptView | null>(null);
  const [reopenVerification, setReopenVerification] =
    useState<ServerReopenVerificationView | null>(null);

  // Action pending & feedback state
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'good' | 'warn' | 'bad' | 'info';
    text: string;
  } | null>(null);
  const [externalSendAlert, setExternalSendAlert] = useState<string | null>(
    null,
  );

  const releasesById = useMemo(
    () => new Map(serverReleases.map((r) => [r.releaseId, r])),
    [serverReleases],
  );

  const oppReleases = useMemo(
    () =>
      serverReleases.filter((r) => r.opportunityId === currentOpp.opportunityId),
    [serverReleases, currentOpp.opportunityId],
  );

  const activeServerRelease = useMemo(
    () =>
      oppReleases.find((r) => r.status === 'active') ??
      oppReleases[oppReleases.length - 1] ??
      null,
    [oppReleases],
  );

  const draftHistory = useMemo(
    () =>
      allServerDrafts
        .filter((d) => d.opportunityId === currentOpp.opportunityId)
        .sort(compareDrafts),
    [allServerDrafts, currentOpp.opportunityId],
  );

  const activeDraft = useMemo(() => {
    if (draftHistory.length === 0) return null;
    if (selectedDraftId) {
      const matched = draftHistory.find((d) => d.draftId === selectedDraftId);
      if (matched) return matched;
    }
    return draftHistory[draftHistory.length - 1] ?? null;
  }, [draftHistory, selectedDraftId]);

  const handleFailure = useCallback(
    (failure: ClientFailure, target: 'general' | 'approval' = 'general') => {
      if (failure.clearClientCache || failure.kind === 'revoked') {
        defaultScopedCache.clearAllOnRevocation();
        setRevoked(true);
        setAllServerDrafts([]);
        setServerReleases([]);
        setDownloadReceipt(null);
        setReopenVerification(null);
        setApproveStage1(null);
        setApproveStage2(null);
        setApprovalSuccessReceipt(null);
      }

      const statusLabel = failure.status > 0 ? `HTTP ${failure.status}` : failure.code;
      const fullMessage = `${statusLabel}（${failure.code}）：${failure.message}`;

      if (target === 'approval') {
        setApprovalSuccessReceipt(null);
        setApprovalError({
          code: failure.code,
          status: failure.status,
          message: fullMessage,
        });
        if (
          failure.kind === 'conflict' ||
          failure.kind === 'precondition' ||
          failure.kind === 'gone'
        ) {
          setApproveStage1(null);
          setApproveStage2(null);
        }
      }

      setFeedback({
        tone: 'bad',
        text: fullMessage,
      });
    },
    [],
  );

  const hydrateFromServer = useCallback(
    async (opts?: {
      preferOppId?: string;
      preferDraftId?: string;
      silent?: boolean;
    }): Promise<boolean> => {
      setSyncing(true);
      try {
        const snap = await fetchDeliverablesServerSnapshot();
        if (!snap.ok) {
          if (!opts?.silent || snap.clearClientCache) {
            handleFailure(snap);
          }
          return false;
        }

        const data = snap.data;
        setCurrentActor(data.actor);
        setExecutionMode(data.executionMode);
        setSessionPolicyEpoch(data.sessionPolicyEpoch);
        setControlEpoch(data.controlEpoch);
        setServerReleases(data.releases);
        setAllServerDrafts(data.drafts);
        setServerSynced(true);

        if (data.actor.role === 'sme_owner') {
          setSinglePersonMode((prev) => {
            if (!prev) {
              setSinglePersonOptInAt(new Date().toISOString());
            }
            return true;
          });
        }

        if (data.opportunities.length > 0) {
          setOpportunities(data.opportunities);
          const targetOppId = opts?.preferOppId ?? selectedOppId;
          const nextOpp =
            data.opportunities.find((o) => o.opportunityId === targetOppId) ??
            data.opportunities[0]!;
          setSelectedOppId(nextOpp.opportunityId);
          setServiceName(nextOpp.defaultServiceName);
          setRequiredInputsText(nextOpp.defaultRequiredInputs.join('\n'));
          setDeliverableScope(nextOpp.defaultDeliverableScope);

          const oppDrafts = data.drafts.filter(
            (d) => d.opportunityId === nextOpp.opportunityId,
          );
          if (opts?.preferDraftId) {
            setSelectedDraftId(opts.preferDraftId);
          } else if (
            selectedDraftId &&
            oppDrafts.some((d) => d.draftId === selectedDraftId)
          ) {
            setSelectedDraftId(selectedDraftId);
          } else {
            setSelectedDraftId(
              oppDrafts[oppDrafts.length - 1]?.draftId ?? null,
            );
          }
        }
        return true;
      } finally {
        setSyncing(false);
      }
    },
    [handleFailure, selectedDraftId, selectedOppId],
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    return defaultScopedCache.subscribeRevocation(() => {
      setRevoked(true);
      setAllServerDrafts([]);
      setServerReleases([]);
      setDownloadReceipt(null);
      setReopenVerification(null);
      setApproveStage1(null);
      setApproveStage2(null);
      setApprovalSuccessReceipt(null);
    });
  }, []);

  useEffect(() => {
    if (!hasLiveSession) return;
    void hydrateFromServer({ silent: true });
    // Run initial server hydration once on mount when session cookie exists
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasLiveSession]);

  // Reset per-draft approval confirmations whenever active draft/version/digest changes
  useEffect(() => {
    setApproveStage1(null);
    setApproveStage2(null);
    setApprovalError(null);
    setDownloadReceipt(null);
    setReopenVerification(null);
  }, [activeDraft?.draftId, activeDraft?.version, activeDraft?.renderedSha256]);

  const handleSelectOpportunity = (opp: DeliverableOpportunityView) => {
    setSelectedOppId(opp.opportunityId);
    setServiceName(opp.defaultServiceName);
    setRequiredInputsText(opp.defaultRequiredInputs.join('\n'));
    setDeliverableScope(opp.defaultDeliverableScope);
    const oppDrafts = allServerDrafts.filter(
      (d) => d.opportunityId === opp.opportunityId,
    );
    setSelectedDraftId(oppDrafts[oppDrafts.length - 1]?.draftId ?? null);
    setReleaseStage1At(null);
    setReleaseStage2At(null);
    setApproveStage1(null);
    setApproveStage2(null);
    setApprovalSuccessReceipt(null);
    setApprovalError(null);
    setDownloadReceipt(null);
    setReopenVerification(null);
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
    setReleaseStage1At(null);
    setReleaseStage2At(null);
    setApproveStage1(null);
    setApproveStage2(null);
  };

  const handleReleaseStage1Confirm = () => {
    const now = new Date().toISOString();
    setReleaseStage1At(now);
    setReleaseStage2At(null);
    setFeedback({
      tone: 'info',
      text: '已完成放行第一阶段核认，请复核摘要与有效期后再执行第二阶段独立确认。',
    });
  };

  const handleReleaseStage2Confirm = () => {
    if (!releaseStage1At) {
      setFeedback({
        tone: 'warn',
        text: '请先完成放行第一阶段确认，禁止跳步执行第二阶段确认。',
      });
      return;
    }
    const stage1Ms = Date.parse(releaseStage1At);
    const stage2Iso = new Date(
      Math.max(Date.now(), stage1Ms + 1000),
    ).toISOString();
    setReleaseStage2At(stage2Iso);
    setFeedback({
      tone: 'info',
      text: '已完成放行两阶段顺序确认，现在可向服务端提交签发请求。',
    });
  };

  const handleSupplementBuyerEvidence = async () => {
    setBusyAction('supplement_evidence');
    setFeedback(null);
    try {
      const res = await submitSupplementBuyerEvidence({
        opportunity: currentOpp,
      });
      if (!res.ok) {
        handleFailure(res);
        return;
      }
      await hydrateFromServer({ preferOppId: currentOpp.opportunityId });
      setFeedback({
        tone: 'info',
        text: res.data.message,
      });
    } finally {
      setBusyAction(null);
    }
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

    if (!releaseStage1At || !releaseStage2At) {
      setFeedback({
        tone: 'warn',
        text: '请依次完成放行第一阶段与第二阶段顺序确认，不可跳步签发许可。',
      });
      return;
    }

    if (Date.parse(releaseStage2At) <= Date.parse(releaseStage1At)) {
      setFeedback({
        tone: 'bad',
        text: '第二阶段确认时间必须严格晚于第一阶段确认时间。',
      });
      return;
    }

    const actor = currentActor ?? {
      actorId: 'approver_a',
      tenantId: 'tenant_synth_001',
      displayName: initialModel.approverName,
      role: 'opportunity_approver',
      allowedProjectIds: [currentOpp.projectId],
    };

    setBusyAction('issue_release');
    setFeedback(null);
    try {
      const res = await submitIssueReleaseAndGenerateDraft({
        opportunity: currentOpp,
        currentActor: actor,
        reviewerActorId: singlePersonMode ? actor.actorId : 'reviewer_b',
        expectedControlEpoch: currentOpp.controlEpoch ?? controlEpoch,
        fields: {
          serviceName: serviceName.trim() || currentOpp.defaultServiceName,
          requiredInputs:
            requiredInputsList.length > 0
              ? requiredInputsList
              : currentOpp.defaultRequiredInputs,
          deliverableScope:
            deliverableScope.trim() || currentOpp.defaultDeliverableScope,
        },
        checklist: {
          serviceNameApproved: checkServiceName,
          requiredInputsApproved: checkRequiredInputs,
          deliverableScopeApproved: checkDeliverableScope,
          expiresAtReviewed: checkExpiry,
        },
        singlePersonMode,
        singlePersonOptInAt,
        stage1ConfirmedAt: releaseStage1At,
        stage2ConfirmedAt: releaseStage2At,
      });

      if (!res.ok) {
        handleFailure(res);
        return;
      }

      setReleaseStage1At(null);
      setReleaseStage2At(null);
      const synced = await hydrateFromServer({
        preferOppId: currentOpp.opportunityId,
        preferDraftId: res.data.draft.draftId,
      });
      if (!synced) return;

      setFeedback({
        tone: 'good',
        text: `服务端已签发摘要绑定许可 ${res.data.release.releaseId} 并落库生成品牌单页 v${res.data.draft.version}（草稿 ${res.data.draft.draftId}，进入待独立复核）。`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateDraftFromActiveRelease = async () => {
    if (!activeServerRelease || activeServerRelease.status !== 'active') {
      setFeedback({
        tone: 'warn',
        text: '当前商机无有效放行许可，请先签发新的放行许可。',
      });
      return;
    }

    setBusyAction('generate_draft');
    setFeedback(null);
    try {
      const res = await submitGenerateDraftFromRelease({
        release: activeServerRelease,
        requestedByActorId: currentActor?.actorId ?? 'reviewer_b',
      });
      if (!res.ok) {
        handleFailure(res);
        return;
      }

      const synced = await hydrateFromServer({
        preferOppId: currentOpp.opportunityId,
        preferDraftId: res.data.draftId,
      });
      if (!synced) return;

      setFeedback({
        tone: 'good',
        text: `服务端已基于有效许可 ${activeServerRelease.releaseId} 落库生成新草稿 ${res.data.draftId}（v${res.data.version}，待独立复核）。`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReturnForRevision = async () => {
    if (!activeDraft || activeDraft.status === 'invalidated') return;
    if (returnReason.trim().length < 4) {
      setFeedback({ tone: 'warn', text: '退回修订必须填写明确的退回原因。' });
      return;
    }

    setBusyAction('return_revision');
    setFeedback(null);
    try {
      const res = await submitReturnDeliverableForRevision({
        draft: activeDraft,
        returnReason: returnReason.trim(),
        requiredChanges: [revisionNote.trim() || '补充内部审阅与边界声明'],
        releasesById,
      });
      if (!res.ok) {
        handleFailure(res);
        return;
      }

      await hydrateFromServer({
        preferOppId: currentOpp.opportunityId,
        preferDraftId: res.data.draftId,
      });
      setDownloadReceipt(null);
      setApprovalSuccessReceipt(null);
      setFeedback({
        tone: 'warn',
        text: `服务端已将 v${res.data.version} 退回修订；该版本下载已禁止，请选择受控修订意图重新起稿。`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRedraftNextVersion = async () => {
    if (!activeDraft || activeDraft.status !== 'returned_for_revision') return;
    setBusyAction('redraft');
    setFeedback(null);
    try {
      const res = await submitRedraftDeliverable({
        draft: activeDraft,
        revisionIntent,
        revisionNote: revisionNote.trim(),
        releasesById,
      });
      if (!res.ok) {
        handleFailure(res);
        return;
      }

      await hydrateFromServer({
        preferOppId: currentOpp.opportunityId,
        preferDraftId: res.data.draftId,
      });
      setDownloadReceipt(null);
      setReopenVerification(null);
      setApprovalSuccessReceipt(null);
      setFeedback({
        tone: 'info',
        text: `服务端已落库生成修订版 v${res.data.version}（${res.data.draftId}），请对照差异后执行两阶段确认核准。`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleApproveStage1Click = () => {
    if (!activeDraft || activeDraft.status !== 'draft_pending_review') return;
    const step1 = beginApprovalStage1(activeDraft);
    if (!step1) return;
    setApproveStage1(step1);
    setApproveStage2(null);
    setApprovalError(null);
    setFeedback({
      tone: 'info',
      text: `已完成审批第一阶段核认（草稿 ${activeDraft.draftId} v${activeDraft.version}），请点击第二阶段确认解锁服务端落库提交。`,
    });
  };

  const handleApproveStage2Click = () => {
    if (!activeDraft || !approveStage1) {
      setFeedback({
        tone: 'warn',
        text: '请先完成审批第一阶段核认，不可跳步执行第二阶段确认。',
      });
      return;
    }
    const step2 = completeApprovalStage2(activeDraft, approveStage1);
    if (!step2) {
      setFeedback({
        tone: 'warn',
        text: '第一阶段确认与当前草稿版本或摘要不一致，请重新执行第一阶段确认。',
      });
      setApproveStage1(null);
      setApproveStage2(null);
      return;
    }
    setApproveStage2(step2);
    setApprovalError(null);
    setFeedback({
      tone: 'info',
      text: `已完成审批两阶段顺序确认（草稿 v${activeDraft.version}），请点击提交服务端核准落库。`,
    });
  };

  const approvalReady = isApprovalConfirmationReady(
    activeDraft,
    approveStage1,
    approveStage2,
  );

  const handleApproveInternalOnly = async () => {
    if (!activeDraft || activeDraft.status !== 'draft_pending_review') return;
    if (!approvalReady) {
      setApprovalError({
        code: 'TWO_STAGE_CONFIRMATION_REQUIRED',
        status: 422,
        message: '必须依次完成审批第一阶段与第二阶段显式确认（不可跳步）后方可提交服务端落库。',
      });
      return;
    }

    setBusyAction('approve');
    setApprovalError(null);
    setApprovalSuccessReceipt(null);
    setFeedback(null);

    const linkedRelease = releasesById.get(activeDraft.releaseId);
    const releaseApproverActorId =
      linkedRelease?.approverId ?? activeDraft.approverActorId ?? 'approver_a';
    const actorId = currentActor?.actorId ?? 'reviewer_b';

    try {
      const res = await submitDeliverableApproval({
        draft: activeDraft,
        currentActorId: actorId,
        releaseApproverActorId,
        expectedControlEpoch: currentOpp.controlEpoch ?? controlEpoch,
        singlePersonMode,
        singlePersonOptInAt,
        stage1: approveStage1,
        stage2: approveStage2,
        releasesById,
      });

      if (!res.ok) {
        handleFailure(res, 'approval');
        return;
      }

      // Sync full snapshot from server after authoritative single-draft re-read
      const synced = await hydrateFromServer({
        preferOppId: currentOpp.opportunityId,
        preferDraftId: res.data.draft.draftId,
      });
      if (!synced) {
        setApprovalError({
          code: 'POST_APPROVAL_SNAPSHOT_SYNC_FAILED',
          status: 0,
          message: '服务端重读列表状态未完成，请点击重新拉取服务端状态核实落库结果。',
        });
        return;
      }

      setApproveStage1(null);
      setApproveStage2(null);
      setApprovalSuccessReceipt({
        draftId: res.data.draft.draftId,
        version: res.data.draft.version,
        receiptId: res.data.receiptId,
        requestId: res.data.requestId,
        approvedAt: res.data.approvedAt,
      });
      setFeedback({
        tone: 'good',
        text: `已落库批准（v${res.data.draft.version}，服务端真实审批回执号 ${res.data.receiptId}，已重读服务端确认，仅限内部签收，零客户消息发出）。`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadAndIssueReceipt = async () => {
    if (!activeDraft || activeDraft.status !== 'approved_internal_only') {
      setFeedback({
        tone: 'bad',
        text: '仅已在服务端落库核准的最新有效版本允许放行下载；未核准、已退回或已失效版本不可下载。',
      });
      return;
    }

    setBusyAction('download');
    setFeedback(null);
    setDownloadReceipt(null);
    setReopenVerification(null);

    try {
      const res = await requestServerDownloadReceipt({
        artifactId: activeDraft.artifactId,
        releaseId: activeDraft.releaseId,
      });
      if (!res.ok) {
        handleFailure(res);
        return;
      }

      setDownloadReceipt(res.data);

      // Trigger browser file save download of exact server-returned bytes
      if (typeof window !== 'undefined' && typeof Blob !== 'undefined') {
        const bytes = new TextEncoder().encode(res.data.contentUtf8);
        const blob = new Blob([bytes], {
          type: 'text/markdown;charset=utf-8',
        });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${activeDraft.draftId}-v${activeDraft.version}.md`;
        anchor.click();
        URL.revokeObjectURL(url);
      }

      setFeedback({
        tone: 'info',
        text: `已签发服务端真实放行回执 ${res.data.receiptId}。注意：服务端回执仅代表文件已放行，请重开本地文件核验 SHA-256 摘要。`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyReopenedBytes = async (
    bytes: Uint8Array,
    label: string,
  ) => {
    if (!downloadReceipt || !activeDraft) return;
    setBusyAction('verify_reopen');
    setFeedback(null);
    try {
      const res = await submitServerReopenVerification({
        artifactId: downloadReceipt.artifactId,
        releaseId: downloadReceipt.releaseId,
        serverReleaseReceiptId: downloadReceipt.receiptId,
        reopenedBytes: bytes,
        label,
      });
      if (!res.ok) {
        handleFailure(res);
        setReopenVerification(null);
        return;
      }
      setReopenVerification(res.data);
    } finally {
      setBusyAction(null);
    }
  };

  const handleLocalFileInput = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    await handleVerifyReopenedBytes(new Uint8Array(buf), `文件 ${file.name}`);
  };

  const handleInvalidateCurrentOpportunity = async () => {
    setBusyAction('invalidate');
    setFeedback(null);
    try {
      const res = await submitOpportunityCascadeInvalidation({
        opportunity: currentOpp,
        activeRelease: activeServerRelease,
      });
      if (!res.ok) {
        handleFailure(res);
        return;
      }
      setDownloadReceipt(null);
      setReopenVerification(null);
      setApprovalSuccessReceipt(null);
      await hydrateFromServer({ preferOppId: currentOpp.opportunityId });
      setFeedback({
        tone: 'bad',
        text: res.data.message,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleAttemptExternalSend = async () => {
    if (activeDraft) {
      const res = await submitExternalSendProbe({
        draftId: activeDraft.draftId,
      });
      if (res.clearClientCache) {
        defaultScopedCache.clearAllOnRevocation();
        setRevoked(true);
      }
      setExternalSendAlert(res.blockedMessage);
      return;
    }
    setExternalSendAlert(
      '禁止外发（仅内部签收）：系统已拦截对外发送与自动分享请求，未向任何客户发送消息。',
    );
  };

  const handleConfirmExecutionModeSwitch = async () => {
    if (!pendingMode) return;
    setModeSubmitting(true);
    setFeedback(null);
    try {
      const res = await requestServerJson('/api/v1/session', {
        method: 'POST',
        ifMatchVersion: sessionPolicyEpoch,
        idempotencyKey: createClientIdempotencyKey('mode_switch'),
        body: {
          action: 'switch_execution_mode',
          executionMode: pendingMode,
          reauthConfirmed: true,
        },
      });
      if (!res.ok) {
        handleFailure(res);
        return;
      }
      const payload = res.json as {
        ok?: boolean;
        data?: {
          executionMode?: ExecutionMode;
          session?: { policyEpoch?: number; controlEpoch?: number };
        };
      };
      if (!payload?.ok || !payload.data?.executionMode) {
        setFeedback({
          tone: 'bad',
          text: '服务端再授权响应缺少运行路径确认字段，已保持原运行路径不变。',
        });
        return;
      }
      setExecutionMode(payload.data.executionMode);
      if (typeof payload.data.session?.policyEpoch === 'number') {
        setSessionPolicyEpoch(payload.data.session.policyEpoch);
      }
      if (typeof payload.data.session?.controlEpoch === 'number') {
        setControlEpoch(payload.data.session.controlEpoch);
      }
      setPendingMode(null);
      setFeedback({
        tone: 'good',
        text: `服务端已完成显式再授权并切换运行路径至 ${payload.data.executionMode}。`,
      });
    } finally {
      setModeSubmitting(false);
    }
  };

  const activeDraftIndex = activeDraft
    ? draftHistory.findIndex((d) => d.draftId === activeDraft.draftId)
    : -1;
  const previousDraftForDiff =
    activeDraftIndex > 0 ? draftHistory[activeDraftIndex - 1]! : null;

  const sectionDiffs = useMemo(() => {
    if (!previousDraftForDiff || !activeDraft) return null;
    if (previousDraftForDiff.draftId === activeDraft.draftId) return null;
    return computeSectionDiffs(previousDraftForDiff, activeDraft);
  }, [previousDraftForDiff, activeDraft]);

  const effectiveReceiptId =
    activeDraft?.status === 'approved_internal_only'
      ? (activeDraft.approvalDecision?.receiptId ??
          (approvalSuccessReceipt?.draftId === activeDraft.draftId
            ? approvalSuccessReceipt.receiptId
            : null))
      : null;

  return (
    <FocusGuard active={focusMode} onEscape={() => setFocusMode(false)}>
      <div
        className={`orbit-shell${focusMode ? ' focus-mode' : ''}`}
        data-testid="deliverables-page"
      >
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
            <Button
              variant="ghost"
              aria-label={focusMode ? '退出专注视图' : '切换专注视图'}
              aria-pressed={focusMode}
              onClick={() => setFocusMode((prev) => !prev)}
            >
              {focusMode ? (
                <Minimize2 size={16} aria-hidden="true" />
              ) : (
                <Maximize2 size={16} aria-hidden="true" />
              )}
            </Button>
          </header>

          <InternalSelfUseBanner
            executionMode={executionMode}
            stickyTop
            onSelectMode={(next) => {
              if (next !== executionMode) setPendingMode(next);
            }}
          />

          {pendingMode && (
            <div
              className="notice warn"
              role="alertdialog"
              aria-label="运行路径切换再授权确认"
              style={{ margin: '12px 24px 0' }}
            >
              <ShieldAlert size={16} aria-hidden="true" />
              <div className="grow">
                <strong>切换运行路径需经服务端再授权并新建运行</strong>
                <div style={{ fontSize: 12.5 }}>
                  当前保持 <code className="mono">{executionMode}</code>，确认切换至{' '}
                  <code className="mono">{pendingMode}</code>？
                </div>
              </div>
              <div className={styles.actionRow}>
                <Button
                  variant="primary"
                  disabled={modeSubmitting}
                  onClick={() => void handleConfirmExecutionModeSwitch()}
                >
                  {modeSubmitting ? '正在服务端再授权...' : '确认切换'}
                </Button>
                <Button
                  disabled={modeSubmitting}
                  onClick={() => setPendingMode(null)}
                >
                  取消
                </Button>
              </div>
            </div>
          )}

          <main className={styles.workspaceBody}>
            {revoked ? (
              <section
                className={`${styles.statusCallout} ${styles.calloutBad}`}
                role="alert"
                data-testid="deliverables-revoked-alert"
              >
                <strong>当前会话授权已撤销或过期，已清空页面缓存内容。</strong>
                <span>请重新登录后再查看授权范围内的交付件与放行记录。</span>
                <div className={styles.actionRow}>
                  <Link href="/login" className="btn primary">
                    重新验证身份
                  </Link>
                </div>
              </section>
            ) : (
              <>
                <div className="between wrap" style={{ gap: 10 }}>
                  <div>
                    <h1>交付件放行与内部签收</h1>
                    <p style={{ marginTop: 4 }}>
                      逐项核认三字段摘要并经服务端签发素材放行许可，完成两阶段显式确认落库核准并校验重开文件摘要。
                    </p>
                  </div>
                  <div className={styles.actionRow}>
                    <Badge tone={serverSynced ? 'good' : 'warn'}>
                      {serverSynced ? '服务端实时落库' : '待服务端同步'}
                    </Badge>
                    <Button
                      data-testid="reload-server-state-btn"
                      disabled={syncing}
                      onClick={() =>
                        void hydrateFromServer({
                          preferOppId: currentOpp.opportunityId,
                          preferDraftId: activeDraft?.draftId,
                        })
                      }
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      {syncing ? '同步中...' : '重新拉取服务端状态'}
                    </Button>
                  </div>
                </div>

                {/* Persistent External-Send Guard */}
                <div
                  className={styles.guardBanner}
                  role="region"
                  aria-label="外发阻断提示"
                >
                  <div className="h" style={{ gap: 8 }}>
                    <Ban size={16} aria-hidden="true" />
                    <strong>禁止外发（仅内部签收）</strong>
                    <span>
                      当前单页与不可变文件仅限内部核准存档，不支持客户外发。
                    </span>
                  </div>
                  <Button onClick={() => void handleAttemptExternalSend()}>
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
                    role={feedback.tone === 'bad' ? 'alert' : 'status'}
                    data-testid="deliverables-feedback-banner"
                  >
                    {feedback.text}
                  </div>
                )}

                {/* Opportunity Selector Strip */}
                <section className={styles.oppStrip} aria-label="商机切换">
                  {opportunities.map((opp) => (
                    <button
                      key={opp.opportunityId}
                      type="button"
                      data-testid={`opp-tile-${opp.opportunityId}`}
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
                            opp.activeReleaseStatus === 'active'
                              ? 'good'
                              : 'bad'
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
                        当前身份：{currentActor?.displayName ?? initialModel.approverName} ·
                        依据版本：v{currentOpp.evidenceVersion} · 策略代次：
                        {currentOpp.policyEpoch}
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
                        <strong>当前禁止签发新放行许可：</strong>
                        {currentOpp.missingBlockingDescription ??
                          '缺少买单人角色确认依据，即使三字段填齐也不可签发新许可。'}
                      </div>
                      <div className={styles.actionRow}>
                        <Button
                          variant="primary"
                          disabled={busyAction !== null}
                          onClick={() => void handleSupplementBuyerEvidence()}
                        >
                          向服务端提交买单人角色依据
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

                  <ReleaseFields
                    values={{ serviceName, requiredInputsText, deliverableScope }}
                    onChange={{
                      serviceName: setServiceName,
                      requiredInputsText: setRequiredInputsText,
                      deliverableScope: setDeliverableScope,
                    }}
                  />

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
                        onChange={(e) =>
                          setCheckRequiredInputs(e.target.checked)
                        }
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
                    <small>三字段值摘要（SHA-256 绑定服务端放行许可）</small>
                    <code
                      className={styles.digestCode}
                      data-testid="three-field-digest"
                    >
                      {threeFieldDigest}
                    </code>
                    {activeServerRelease && (
                      <small>
                        服务端放行编号：{activeServerRelease.releaseId}（状态：
                        {activeServerRelease.status === 'active'
                          ? '有效'
                          : '已失效'}
                        ）
                      </small>
                    )}
                  </div>

                  {/* Separation of Duties & Release Two-Stage Confirmation */}
                  <div className={styles.sodBox}>
                    <div className="between wrap">
                      <div className="h" style={{ gap: 8 }}>
                        <ShieldCheck size={16} aria-hidden="true" />
                        <strong>职责分离与两阶段确认</strong>
                      </div>
                      <Badge tone={singlePersonMode ? 'warn' : 'info'}>
                        {singlePersonMode
                          ? '单人自审模式（两步顺序确认）'
                          : '默认双人分权'}
                      </Badge>
                    </div>

                    <label className={styles.checklistRow}>
                      <input
                        type="checkbox"
                        data-testid="single-person-mode-checkbox"
                        checked={singlePersonMode}
                        onChange={(e) =>
                          handleToggleSinglePersonMode(e.target.checked)
                        }
                      />
                      <span>
                        显式开启小微单人自审模式（强制记录自审标记，并须完成两阶段顺序独立确认）
                      </span>
                    </label>

                    <div className={styles.sodSteps}>
                      <Button
                        data-testid="release-stage1-btn"
                        onClick={handleReleaseStage1Confirm}
                      >
                        {releaseStage1At
                          ? '已完成：第一阶段三字段摘要确认'
                          : '第一阶段：核认三字段摘要'}
                      </Button>
                      <Button
                        data-testid="release-stage2-btn"
                        disabled={!releaseStage1At}
                        onClick={handleReleaseStage2Confirm}
                      >
                        {releaseStage2At
                          ? '已完成：第二阶段放行确认'
                          : '第二阶段：独立复核并确认'}
                      </Button>
                    </div>
                  </div>

                  <div className={styles.actionRow}>
                    <Button
                      variant="primary"
                      data-testid="issue-release-and-render-btn"
                      disabled={
                        busyAction !== null ||
                        !releaseStage1At ||
                        !releaseStage2At
                      }
                      onClick={() => void handleIssueReleaseAndRender()}
                    >
                      {busyAction === 'issue_release'
                        ? '正在服务端签发放行...'
                        : '签发新放行许可并生成品牌单页'}
                    </Button>
                    {activeServerRelease?.status === 'active' && (
                      <Button
                        data-testid="generate-draft-from-release-btn"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void handleGenerateDraftFromActiveRelease()
                        }
                      >
                        {busyAction === 'generate_draft'
                          ? '正在服务端生成草稿...'
                          : '基于当前有效许可生成新单页草稿'}
                      </Button>
                    )}
                    <Button
                      disabled={busyAction !== null}
                      onClick={() => void handleInvalidateCurrentOpportunity()}
                    >
                      依据换版（服务端联动失效）
                    </Button>
                  </div>
                </section>

                {/* Card 2: Brand One-Pager Preview, Two-Stage Server Approval & Diff Viewer */}
                <section
                  className={styles.sectionCard}
                  aria-labelledby="onepager-heading"
                >
                  <div className={styles.sectionHeader}>
                    <div>
                      <h2 id="onepager-heading">品牌单页预览与服务端落库核准</h2>
                      <small>
                        仅接受服务端有效放行许可渲染；核准须完成两阶段顺序确认并收到服务端真落库回执
                      </small>
                    </div>
                    {activeDraft && (
                      <Badge
                        tone={STATUS_TONE_MAP[activeDraft.status]}
                      >
                        <span data-testid="active-draft-status-badge">
                          v{activeDraft.version} ·{' '}
                          {STATUS_LABEL_MAP[activeDraft.status]}
                        </span>
                      </Badge>
                    )}
                  </div>

                  <DraftVersionStrip
                    drafts={draftHistory}
                    activeDraftId={activeDraft?.draftId}
                    onSelect={setSelectedDraftId}
                  />

                  {!activeDraft ? (
                    <div
                      className={`${styles.statusCallout} ${styles.calloutInfo}`}
                    >
                      当前商机暂无已拉取的品牌单页草稿，请先通过上方按钮由服务端签发放行许可或基于有效许可生成草稿。
                    </div>
                  ) : (
                    <>
                      <DraftPreview draft={activeDraft} />

                      {/* Persisted Server Approval Receipt Card (ONLY when server confirmed approved_internal_only with real serverReceipt.receiptId) */}
                      {activeDraft.status === 'approved_internal_only' && (
                        <div
                          className={styles.receiptCard}
                          role="status"
                          data-testid="approval-success-banner"
                        >
                          <strong>
                            {effectiveReceiptId
                              ? `已落库批准（v${activeDraft.version} · 仅限内部签收，零客户消息发出）`
                              : `状态已标记内部批准但回执未核实（v${activeDraft.version}）`}
                          </strong>
                          <code
                            className={styles.digestCode}
                            data-testid="approval-server-receipt-id"
                          >
                            服务端审批回执号：{effectiveReceiptId ?? '回执未核实'}
                          </code>
                          <small>
                            核准摘要：{activeDraft.renderedSha256} · 核准时间：
                            {activeDraft.approvalDecision?.approvedAt ??
                              approvalSuccessReceipt?.approvedAt ??
                              activeDraft.updatedAt}
                          </small>
                        </div>
                      )}

                      {/* Strict Two-Stage Approval Confirmation Gate (non-skippable) */}
                      {activeDraft.status === 'draft_pending_review' && (
                        <div
                          className={styles.approvalGateBox}
                          data-testid="deliverable-approval-gate"
                        >
                          <div className="between wrap">
                            <div className="h" style={{ gap: 8 }}>
                              <ShieldCheck size={16} aria-hidden="true" />
                              <strong>两阶段显式审批确认（不可跳步 · 真落库）</strong>
                            </div>
                            <Badge tone={approvalReady ? 'good' : 'warn'}>
                              {approvalReady
                                ? '两段确认已齐备，可提交落库'
                                : approveStage1
                                  ? '待完成第二阶段确认'
                                  : '待完成第一阶段核认'}
                            </Badge>
                          </div>

                          <small>
                            待批目标：项目{' '}
                            <code className="mono">{activeDraft.projectId}</code> ·
                            草稿 <code className="mono">{activeDraft.draftId}</code>{' '}
                            v{activeDraft.version} · 依据版本 v
                            {activeDraft.evidenceVersion} · 策略代次{' '}
                            {activeDraft.policyEpoch}
                          </small>

                          <div className={styles.sodSteps}>
                            <Button
                              data-testid="approve-stage1-btn"
                              disabled={busyAction !== null}
                              onClick={handleApproveStage1Click}
                            >
                              {approveStage1
                                ? '已完成第一阶段：已核对版本与 SHA-256 摘要'
                                : '第一阶段：核对稿件版本与 SHA-256 摘要'}
                            </Button>
                            <Button
                              data-testid="approve-stage2-btn"
                              disabled={!approveStage1 || busyAction !== null}
                              onClick={handleApproveStage2Click}
                            >
                              {approveStage2
                                ? '已完成第二阶段：已确认仅内部签收意图'
                                : '第二阶段：确认仅内部签收（禁止外发）'}
                            </Button>
                          </div>

                          {approvalError && (
                            <div
                              className={`${styles.statusCallout} ${styles.calloutBad}`}
                              role="alert"
                              data-testid="approval-error-banner"
                            >
                              <strong>服务端审批未落库（保持未批状态）</strong>
                              <span>{approvalError.message}</span>
                              <div className={styles.actionRow}>
                                <Button
                                  data-testid="approval-error-reload-btn"
                                  disabled={syncing}
                                  onClick={() =>
                                    void hydrateFromServer({
                                      preferOppId: currentOpp.opportunityId,
                                      preferDraftId: activeDraft.draftId,
                                    })
                                  }
                                >
                                  重新拉取服务端最新状态
                                </Button>
                                {approvalReady && (
                                  <Button
                                    data-testid="retry-approval-btn"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      void handleApproveInternalOnly()
                                    }
                                  >
                                    重试服务端审批
                                  </Button>
                                )}
                              </div>
                            </div>
                          )}

                          <div className={styles.actionRow}>
                            <Button
                              variant="primary"
                              data-testid="approve-submit-btn"
                              disabled={!approvalReady || busyAction !== null}
                              onClick={() => void handleApproveInternalOnly()}
                            >
                              <CheckCircle2 size={14} aria-hidden="true" />
                              {busyAction === 'approve'
                                ? '正在服务端审批落库并重读校验...'
                                : `提交服务端核准落库（v${activeDraft.version}）`}
                            </Button>
                          </div>
                        </div>
                      )}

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
                              <strong>
                                上一版本 v{previousDraftForDiff.version}
                              </strong>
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

                      {/* Return-for-Revision & Redraft Actions */}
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
                        <label
                          className={`${styles.fieldLabel} ${styles.fieldFull}`}
                        >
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
                          data-testid="return-revision-btn"
                          disabled={
                            activeDraft.status === 'invalidated' ||
                            busyAction !== null
                          }
                          onClick={() => void handleReturnForRevision()}
                        >
                          <RotateCcw size={14} aria-hidden="true" />
                          退回修订
                        </Button>
                        <Button
                          data-testid="redraft-next-btn"
                          disabled={
                            activeDraft.status !== 'returned_for_revision' ||
                            busyAction !== null
                          }
                          onClick={() => void handleRedraftNextVersion()}
                        >
                          生成修订新版本
                        </Button>
                      </div>
                    </>
                  )}
                </section>

                {/* Card 3: Immutable Save & Server Reopen SHA-256 Verification Widget */}
                <section
                  className={styles.sectionCard}
                  aria-labelledby="reopen-heading"
                >
                  <div className={styles.sectionHeader}>
                    <div>
                      <h2 id="reopen-heading">不可变文件保存与重开摘要核验</h2>
                      <small>
                        服务端放行回执仅由服务端签发并证明文件已放行，实际本地保存必须重开文件核对 SHA-256
                      </small>
                    </div>
                    <Badge tone="info">禁止自动分享</Badge>
                  </div>

                  <div className={styles.reopenWidget}>
                    <div className={styles.actionRow}>
                      <Button
                        variant="primary"
                        data-testid="download-artifact-btn"
                        disabled={
                          !activeDraft ||
                          activeDraft.status !== 'approved_internal_only' ||
                          !activeDraft.artifactId ||
                          busyAction !== null
                        }
                        onClick={() => void handleDownloadAndIssueReceipt()}
                      >
                        <Download size={14} aria-hidden="true" />
                        {busyAction === 'download'
                          ? '正在请求服务端放行回执...'
                          : '放行下载并获取服务端回执'}
                      </Button>
                    </div>

                    {downloadReceipt && (
                      <>
                        <div className={styles.digestBox}>
                          <small data-testid="download-server-receipt-id">
                            服务端放行回执编号：{downloadReceipt.receiptId}（仅证明服务端放行，不代表本地落盘）
                          </small>
                          <code className={styles.digestCode}>
                            放行摘要：{downloadReceipt.releasedSha256}
                          </code>
                        </div>

                        <label className={styles.fieldLabel}>
                          <span>重开本地已保存文件进行服务端 SHA-256 核验</span>
                          <input
                            type="file"
                            className={styles.fileInput}
                            onChange={(e) => void handleLocalFileInput(e)}
                          />
                        </label>

                        <div className={styles.actionRow}>
                          <Button
                            data-testid="verify-reopen-match-btn"
                            disabled={busyAction !== null}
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
                            data-testid="verify-reopen-tamper-btn"
                            disabled={busyAction !== null}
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
                        data-testid="reopen-verification-result"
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
            <div className={styles.actionRow}>
              <Button
                variant="primary"
                onClick={() => void handleIssueReleaseAndRender()}
                disabled={
                  revoked ||
                  busyAction !== null ||
                  !releaseStage1At ||
                  !releaseStage2At
                }
              >
                签发新放行许可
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
            <i>当前身份</i>
            <span>{currentActor?.actorId ?? '未同步会话'}</span>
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
            <i>控制纪元</i>
            <span>v{controlEpoch}</span>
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
    </FocusGuard>
  );
}
