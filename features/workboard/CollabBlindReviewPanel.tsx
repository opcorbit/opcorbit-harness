'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  EyeOff,
  Laptop,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Zap,
} from 'lucide-react';
import { Badge, Button, Card } from '@/ui/harness';

interface PanelBranchItem {
  nodeId: string;
  title: string;
  status: 'completed' | 'running' | 'queued' | 'failed';
  priority: 'normal' | 'urgent';
  preservedNote?: string;
}

interface BlindSeatState {
  seatKey: 'RV1' | 'RV2' | 'RV3';
  seatTitle: string;
  modelLabel: string;
  submitted: boolean;
  verdict: 'approve' | 'p0_block' | null;
  summary: string;
}

interface TrustedDeviceItem {
  deviceTrustId: string;
  deviceLabel: string;
  deviceKind: 'mac_web' | 'iphone_safari';
  originUrl: string;
  trustStatus: 'trusted' | 'unbound_revoked';
  controlEpochAtBind: number;
  controlEpochAtRevoke: number | null;
  postUnbindBlockedChecks: string[];
}

export interface CollabBlindReviewPanelProps {
  controlsLocked?: boolean;
  currentControlEpoch: number;
  onControlEpochAdvanced?: (nextEpoch: number) => void;
}

const INITIAL_BRANCHES: PanelBranchItem[] = [
  {
    nodeId: 'branch_quote_done',
    title: '核对历史报价单与签认边界',
    status: 'completed',
    priority: 'normal',
    preservedNote: '已通过，重试缺口时保持原回执不变',
  },
  {
    nodeId: 'branch_scope_active',
    title: '梳理交付范围与内部审阅条款',
    status: 'running',
    priority: 'normal',
  },
  {
    nodeId: 'branch_evidence_gap',
    title: '补核客户设备签收与吞吐附件',
    status: 'failed',
    priority: 'normal',
  },
];

function createInitialSeats(roundNumber: number): BlindSeatState[] {
  return [
    {
      seatKey: 'RV1',
      seatTitle: '业务场景评审',
      modelLabel: '独立评审通道 A',
      submitted: true,
      verdict: 'approve',
      summary:
        roundNumber === 1
          ? '业务边界与客户交付范围清晰，赞成进入下一阶段。'
          : '已核对新版修订差异，业务场景闭环通过。',
    },
    {
      seatKey: 'RV2',
      seatTitle: '运行恢复评审',
      modelLabel: '独立评审通道 B',
      submitted: true,
      verdict: 'approve',
      summary:
        roundNumber === 1
          ? '异常恢复与版本隔离链路完整，赞成通过。'
          : '新版撤权与恢复边界核验通过。',
    },
    {
      seatKey: 'RV3',
      seatTitle: '权限成本评审',
      modelLabel: '独立评审通道 C',
      submitted: false,
      verdict: roundNumber === 1 ? 'p0_block' : 'approve',
      summary:
        roundNumber === 1
          ? '阻断风险：撤权后旧缓存路径仍需补齐零导出校验。'
          : '新版已补齐撤权零导出约束，同意放行方案（不自动执行）。',
    },
  ];
}

const INITIAL_DEVICES: TrustedDeviceItem[] = [
  {
    deviceTrustId: 'devt_mac_primary_01',
    deviceLabel: '负责人 MacBook Pro（办公电脑）',
    deviceKind: 'mac_web',
    originUrl: 'https://workspace.opcorbit.internal',
    trustStatus: 'trusted',
    controlEpochAtBind: 4,
    controlEpochAtRevoke: null,
    postUnbindBlockedChecks: [],
  },
  {
    deviceTrustId: 'devt_iphone_mobile_02',
    deviceLabel: '负责人 iPhone（随身移动审阅）',
    deviceKind: 'iphone_safari',
    originUrl: 'https://workspace.opcorbit.internal',
    trustStatus: 'trusted',
    controlEpochAtBind: 4,
    controlEpochAtRevoke: null,
    postUnbindBlockedChecks: [],
  },
];

export function CollabBlindReviewPanel({
  controlsLocked = false,
  currentControlEpoch,
  onControlEpochAdvanced,
}: CollabBlindReviewPanelProps) {
  // 1. S1 Multi-Assistant Collaboration state
  const [planOnlyMode, setPlanOnlyMode] = useState<boolean>(true);
  const [executionSideEffects, setExecutionSideEffects] = useState<number>(0);
  const [branches, setBranches] = useState<PanelBranchItem[]>(INITIAL_BRANCHES);
  const [urgentTitle, setUrgentTitle] = useState<string>(
    '紧急补核：先补充前置需求清单后再汇总',
  );
  const [collabNotice, setCollabNotice] = useState<string | null>(null);

  // 2. Three-seat isolated blind review state
  const [reviewRound, setReviewRound] = useState<number>(1);
  const [artifactVersion, setArtifactVersion] = useState<number>(1);
  const [artifactSha8, setArtifactSha8] = useState<string>('a94f3c1e');
  const [seats, setSeats] = useState<BlindSeatState[]>(() =>
    createInitialSeats(1),
  );
  const [reviewNotice, setReviewNotice] = useState<string | null>(null);

  // 3. Controlled device trust & instant unbind state
  const [devices, setDevices] = useState<TrustedDeviceItem[]>(INITIAL_DEVICES);
  const [deviceNotice, setDeviceNotice] = useState<string | null>(null);

  const effectivePlanOnly = planOnlyMode || controlsLocked;
  const activeCount = branches.filter((b) => b.status === 'running').length;
  const failedCount = branches.filter((b) => b.status === 'failed').length;

  const allThreeSubmitted = seats.every((s) => s.submitted);
  const p0Blocked =
    allThreeSubmitted && seats.some((s) => s.verdict === 'p0_block');
  const unanimousApproved =
    allThreeSubmitted && seats.every((s) => s.verdict === 'approve');

  const handleTogglePlanOnly = () => {
    if (controlsLocked) return;
    const next = !planOnlyMode;
    setPlanOnlyMode(next);
    setCollabNotice(
      next
        ? '已切换为「只规划模式」，仅更新方案拆解，执行副作用保持为 0。'
        : '已切回「受控单活执行模式」，仍须单活排队与人工确认。',
    );
  };

  const handleInsertUrgent = () => {
    if (controlsLocked) return;
    const cleanTitle = urgentTitle.trim();
    if (!cleanTitle) return;
    const id = `branch_urgent_${branches.length + 1}`;
    setBranches((prev) => [
      {
        nodeId: id,
        title: cleanTitle,
        status: 'queued',
        priority: 'urgent',
      },
      ...prev,
    ]);
    setUrgentTitle('');
    setCollabNotice(
      activeCount >= 1
        ? '紧急任务已排入单活队列首位，等待当前活动分支释放槽位，不触发并发双跑。'
        : '紧急任务已排入单活队列首位，等待受控派发。',
    );
  };

  const handleRetryMissingBranches = () => {
    if (controlsLocked) return;
    const retriedIds: string[] = [];
    const preservedIds: string[] = [];
    setBranches((prev) =>
      prev.map((item) => {
        if (item.status === 'failed') {
          retriedIds.push(item.nodeId);
          return { ...item, status: 'queued' };
        }
        if (item.status === 'completed') {
          preservedIds.push(item.nodeId);
        }
        return item;
      }),
    );
    if (retriedIds.length === 0) {
      setCollabNotice('当前没有缺失或失败分支需要重试。');
    } else {
      setCollabNotice(
        `已仅重排缺失/失败分支（${retriedIds.length} 项），已通过分支（${preservedIds.length} 项）原样保留不重跑。`,
      );
    }
  };

  const handleDispatchNext = () => {
    if (effectivePlanOnly) {
      setCollabNotice('当前处于只规划或撤权锁定状态，已拦截派发（零执行副作用）。');
      return;
    }
    if (activeCount >= 1) {
      setCollabNotice('单活槽位已被占用，其余分支保持排队等待，禁止并发双跑。');
      return;
    }
    const nextQueued = branches.find((b) => b.status === 'queued');
    if (!nextQueued) {
      setCollabNotice('当前暂无待派发排队分支。');
      return;
    }
    setBranches((prev) =>
      prev.map((b) =>
        b.nodeId === nextQueued.nodeId ? { ...b, status: 'running' } : b,
      ),
    );
    setExecutionSideEffects((c) => c + 1);
    setCollabNotice(`已按单活顺序派发「${nextQueued.title}」。`);
  };

  const handleSubmitRemainingSeat = () => {
    setSeats((prev) =>
      prev.map((seat) =>
        seat.submitted
          ? seat
          : {
              ...seat,
              submitted: true,
            },
      ),
    );
    setReviewNotice(
      reviewRound === 1
        ? '三席均已独立提交并统一揭晓：虽然有 2 席赞成，但第 3 席发现阻断风险，严禁按多数票合并。'
        : '新一轮三席均已独立提交并揭晓：全部核验通过，但仍保持方案态不自动执行。',
    );
  };

  const handleLaunchFreshRevisionRound = () => {
    const nextRound = reviewRound + 1;
    const nextVersion = artifactVersion + 1;
    const nextSha8 = nextVersion === 2 ? 'd71b80ef' : `e${nextVersion}9c41ab`;
    setReviewRound(nextRound);
    setArtifactVersion(nextVersion);
    setArtifactSha8(nextSha8);
    setSeats(createInitialSeats(nextRound));
    setReviewNotice(
      `草案已修订至 v${nextVersion}（指纹 ${nextSha8}），旧版意见已作废，第 ${nextRound} 轮三席盲审已重新封存启动。`,
    );
  };

  const handleUnbindDevice = (deviceTrustId: string) => {
    const nextEpoch = currentControlEpoch + 1;
    setDevices((prev) =>
      prev.map((d) =>
        d.deviceTrustId === deviceTrustId
          ? {
              ...d,
              trustStatus: 'unbound_revoked',
              controlEpochAtRevoke: nextEpoch,
              postUnbindBlockedChecks: [
                '深链回看：已拦截（401 清屏）',
                '本地缓存回执：已清空并拒绝',
                '通知与角标计数：已隐藏并拒绝',
              ],
            }
          : d,
      ),
    );
    onControlEpochAdvanced?.(nextEpoch);
    setDeviceNotice(
      `目标设备已即时解绑并推进控制代次至 #${nextEpoch}，本机缓存与受限视图已发送清屏信号；其余已授权设备不受影响。`,
    );
  };

  return (
    <div
      data-testid="collab-blind-review-panel"
      style={{
        display: 'grid',
        gap: 16,
        minWidth: 0,
      }}
    >
      {/* 1. Multi-Assistant Collaboration Controls */}
      <Card
        title="多助手协作编排与分支重试"
        subtitle="全局单活排队 · 只规划零副作用 · 缺口精准重试"
      >
        <div
          className="h wrap"
          style={{ gap: 8, marginBottom: 12, fontVariantNumeric: 'tabular-nums' }}
        >
          <Badge tone={effectivePlanOnly ? 'warn' : 'good'}>
            <Lock size={12} aria-hidden="true" />
            <span>
              {effectivePlanOnly ? '只规划模式（零执行副作用）' : '受控单活执行模式'}
            </span>
          </Badge>
          <Badge tone="neutral">
            <span>执行副作用 {executionSideEffects} 次</span>
          </Badge>
          <Badge tone={activeCount <= 1 ? 'info' : 'bad'}>
            <span>单活运行 {activeCount} / 1</span>
          </Badge>
          <Badge tone={failedCount > 0 ? 'warn' : 'good'}>
            <span>待补缺口 {failedCount} 项</span>
          </Badge>
        </div>

        <div className="h wrap" style={{ gap: 10, marginBottom: 12 }}>
          <Button
            data-testid="toggle-plan-only-btn"
            disabled={controlsLocked}
            onClick={handleTogglePlanOnly}
            style={{ minHeight: 44 }}
          >
            <Sparkles size={14} aria-hidden="true" />
            <span>
              {effectivePlanOnly ? '切回受控执行模式' : '切换为只规划模式'}
            </span>
          </Button>

          <Button
            data-testid="retry-missing-branch-btn"
            disabled={controlsLocked || failedCount === 0}
            onClick={handleRetryMissingBranches}
            style={{ minHeight: 44 }}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>仅重试缺失/失败分支</span>
          </Button>

          <Button
            data-testid="dispatch-next-branch-btn"
            disabled={effectivePlanOnly}
            onClick={handleDispatchNext}
            style={{ minHeight: 44 }}
          >
            <Zap size={14} aria-hidden="true" />
            <span>单活派发下一分支</span>
          </Button>
        </div>

        {/* Urgent task insertion */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 8,
            marginBottom: 12,
            minWidth: 0,
          }}
        >
          <input
            type="text"
            aria-label="紧急插队任务内容"
            data-testid="urgent-insert-input"
            value={urgentTitle}
            disabled={controlsLocked}
            onChange={(e) => setUrgentTitle(e.target.value)}
            placeholder="输入需要紧急插队的前置任务..."
            style={{
              flex: '1 1 220px',
              minHeight: 44,
              minWidth: 0,
              padding: '8px 12px',
              borderRadius: 9,
              border: '1px solid var(--stroke)',
              background: 'var(--bg)',
              color: 'var(--fg)',
              fontSize: 13,
            }}
          />
          <Button
            variant="primary"
            data-testid="urgent-insert-btn"
            disabled={controlsLocked || urgentTitle.trim().length === 0}
            onClick={handleInsertUrgent}
            style={{ minHeight: 44 }}
          >
            <Zap size={14} aria-hidden="true" />
            <span>紧急任务插队</span>
          </Button>
        </div>

        {collabNotice && (
          <div
            className="notice soft"
            role="status"
            data-testid="collab-status-notice"
            style={{ marginBottom: 12, fontSize: 12.5 }}
          >
            <span>{collabNotice}</span>
          </div>
        )}

        <div style={{ display: 'grid', gap: 8 }}>
          {branches.map((branch) => (
            <div
              key={branch.nodeId}
              data-testid={`collab-branch-${branch.nodeId}`}
              className="rowbox"
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                <strong style={{ display: 'block', overflowWrap: 'anywhere' }}>
                  {branch.title}
                </strong>
                {branch.preservedNote && (
                  <small style={{ color: 'var(--mut)' }}>
                    {branch.preservedNote}
                  </small>
                )}
              </div>
              <div className="h wrap" style={{ gap: 6 }}>
                {branch.priority === 'urgent' && (
                  <Badge tone="warn">紧急队首</Badge>
                )}
                <Badge
                  tone={
                    branch.status === 'completed'
                      ? 'good'
                      : branch.status === 'running'
                        ? 'ai'
                        : branch.status === 'failed'
                          ? 'bad'
                          : 'info'
                  }
                >
                  {branch.status === 'completed'
                    ? '已通过（保留）'
                    : branch.status === 'running'
                      ? '运行中（单活）'
                      : branch.status === 'failed'
                        ? '缺失/失败待补'
                        : '排队等待'}
                </Badge>
              </div>
            </div>
          ))}
        </div>
      </Card>

      {/* 2. Three-Seat Isolated Blind Review Sealed/Revealed Matrix */}
      <Card
        title="三席独立盲审矩阵"
        subtitle={`第 ${reviewRound} 轮 · 锁定草案 v${artifactVersion} · 指纹 ${artifactSha8}`}
      >
        <div
          className="h wrap"
          style={{ gap: 8, marginBottom: 12, fontVariantNumeric: 'tabular-nums' }}
        >
          <Badge tone={allThreeSubmitted ? 'info' : 'warn'}>
            {allThreeSubmitted ? (
              <ShieldCheck size={12} aria-hidden="true" />
            ) : (
              <EyeOff size={12} aria-hidden="true" />
            )}
            <span>
              {allThreeSubmitted
                ? '三席均已提交 · 统一揭晓'
                : '盲审封存中 · 提交前互不可见'}
            </span>
          </Badge>
          <Badge tone={p0Blocked ? 'bad' : unanimousApproved ? 'good' : 'neutral'}>
            <span>
              {p0Blocked
                ? '存在重大阻断风险 · 禁止多数票合并'
                : unanimousApproved
                  ? '三席通过 · 仅方案确认不自动执行'
                  : '等待全员独立回执'}
            </span>
          </Badge>
        </div>

        <div
          data-testid="blind-review-matrix"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: 10,
            marginBottom: 12,
            minWidth: 0,
          }}
        >
          {seats.map((seat) => {
            const sealedForPeers = !allThreeSubmitted;
            return (
              <div
                key={seat.seatKey}
                data-testid={`blind-seat-${seat.seatKey}`}
                style={{
                  border: '1px solid var(--line)',
                  borderRadius: 10,
                  padding: 12,
                  background: 'var(--panel)',
                  display: 'grid',
                  gap: 6,
                  minWidth: 0,
                }}
              >
                <div className="between wrap" style={{ gap: 6 }}>
                  <strong>{seat.seatTitle}</strong>
                  <Badge
                    tone={
                      sealedForPeers
                        ? seat.submitted
                          ? 'info'
                          : 'neutral'
                        : seat.verdict === 'p0_block'
                          ? 'bad'
                          : 'good'
                    }
                  >
                    {sealedForPeers
                      ? seat.submitted
                        ? '已封存提交'
                        : '待提交'
                      : seat.verdict === 'p0_block'
                        ? '阻断风险'
                        : '独立赞成'}
                  </Badge>
                </div>

                <small style={{ color: 'var(--mut)' }}>
                  {seat.modelLabel} · 同版指纹 <code className="mono">{artifactSha8}</code>
                </small>

                {sealedForPeers ? (
                  <div
                    className="notice soft"
                    style={{ fontSize: 12, padding: '6px 8px' }}
                  >
                    <EyeOff size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
                    <span>
                      {seat.submitted
                        ? '回执已封存，待第三席提交后统一揭晓。'
                        : '尚未提交，不可查看其他评审结论。'}
                    </span>
                  </div>
                ) : (
                  <p style={{ fontSize: 12.5, lineHeight: 1.5, margin: 0 }}>
                    {seat.summary}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        {p0Blocked && (
          <div
            className="notice warn"
            role="alert"
            data-testid="blind-review-p0-banner"
            style={{ marginBottom: 12, fontSize: 12.5 }}
          >
            <AlertTriangle size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
            <span>
              <strong>两票赞成不可消除重大阻断风险：</strong>
              须先修订草案进入下一轮全新盲审，旧版意见不计入新版签收。
            </span>
          </div>
        )}

        {reviewNotice && (
          <div
            className="notice soft"
            role="status"
            data-testid="blind-review-notice"
            style={{ marginBottom: 12, fontSize: 12.5 }}
          >
            <span>{reviewNotice}</span>
          </div>
        )}

        <div className="h wrap" style={{ gap: 10 }}>
          {!allThreeSubmitted ? (
            <Button
              variant="primary"
              data-testid="blind-review-reveal-btn"
              onClick={handleSubmitRemainingSeat}
              style={{ minHeight: 44 }}
            >
              <CheckCircle2 size={14} aria-hidden="true" />
              <span>提交最后一席并统一揭晓</span>
            </Button>
          ) : (
            <Button
              variant="primary"
              data-testid="blind-review-new-round-btn"
              onClick={handleLaunchFreshRevisionRound}
              style={{ minHeight: 44 }}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>修订草案并开启新一轮盲审</span>
            </Button>
          )}
        </div>
      </Card>

      {/* 3. Controlled Device Trust & Instant Unbind Panel */}
      <Card
        title="受控设备信任与即时解绑"
        subtitle={`当前控制代次 #${currentControlEpoch} · 非本地来源强制加密传输 · 设备独立凭证`}
      >
        <div style={{ display: 'grid', gap: 10 }}>
          {devices.map((device) => {
            const isTrusted = device.trustStatus === 'trusted';
            return (
              <div
                key={device.deviceTrustId}
                data-testid={`trusted-device-${device.deviceTrustId}`}
                data-trust-status={device.trustStatus}
                className="rowbox"
                style={{
                  display: 'grid',
                  gap: 8,
                }}
              >
                <div className="between wrap" style={{ gap: 8 }}>
                  <div className="h" style={{ gap: 8, minWidth: 0 }}>
                    {device.deviceKind === 'iphone_safari' ? (
                      <Smartphone size={16} aria-hidden="true" />
                    ) : (
                      <Laptop size={16} aria-hidden="true" />
                    )}
                    <div style={{ minWidth: 0 }}>
                      <strong style={{ display: 'block' }}>
                        {device.deviceLabel}
                      </strong>
                      <small style={{ color: 'var(--mut)', overflowWrap: 'anywhere' }}>
                        受控加密来源：{device.originUrl} · 独立身份已校验
                      </small>
                    </div>
                  </div>

                  <div className="h wrap" style={{ gap: 8 }}>
                    <Badge tone={isTrusted ? 'good' : 'bad'}>
                      {isTrusted ? '受控已信任' : '已解绑并清屏'}
                    </Badge>
                    {isTrusted && (
                      <Button
                        data-testid={`unbind-device-${device.deviceTrustId}`}
                        onClick={() => handleUnbindDevice(device.deviceTrustId)}
                        style={{ minHeight: 44 }}
                      >
                        <ShieldAlert size={14} aria-hidden="true" />
                        <span>立即解绑设备</span>
                      </Button>
                    )}
                  </div>
                </div>

                {!isTrusted && device.postUnbindBlockedChecks.length > 0 && (
                  <div
                    className="notice warn"
                    data-testid={`unbind-blocked-summary-${device.deviceTrustId}`}
                    style={{ fontSize: 12 }}
                  >
                    <Lock size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
                    <div>
                      <strong>
                        解绑代次 #{device.controlEpochAtRevoke} 已生效（无法自行恢复权限）：
                      </strong>
                      <div>{device.postUnbindBlockedChecks.join(' · ')}</div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {deviceNotice && (
          <div
            className="notice warn"
            role="status"
            data-testid="device-unbind-notice"
            style={{ marginTop: 12, fontSize: 12.5 }}
          >
            <ShieldAlert size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
            <span>{deviceNotice}</span>
          </div>
        )}
      </Card>
    </div>
  );
}
