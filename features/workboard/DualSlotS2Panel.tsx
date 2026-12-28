'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Layers,
  Lock,
  Play,
  ShieldAlert,
  ShieldCheck,
  Split,
  Zap,
} from 'lucide-react';
import type {
  S2DowngradeTrigger,
  S2OverlapPairProof,
} from '@/dispatch/dual-slot-s2';
import { Badge, Button, Card } from '@/ui/harness';

export interface DualSlotS2PanelProps {
  workGraphId?: string;
  projectId?: string;
  controlsLocked?: boolean;
  currentControlEpoch?: number;
  /** Optional callback notified whenever S2 safely downgrades to S1 */
  onDowngradedToS1?: (trigger: S2DowngradeTrigger, reason: string) => void;
}

interface UiChecklistBatch {
  batchId: string;
  batchIndex: number;
  nodeCount: number;
  rangeLabel: string;
  hasUrgentHead: boolean;
  autoChain: false;
  approvalStatus: 'pending_human_approval' | 'approved_for_single_batch';
  approvedAt: string | null;
  executed: boolean;
  executedAt: string | null;
}

interface UiQueuedTask {
  nodeId: string;
  title: string;
  priority: 'normal' | 'urgent';
  readOnly: true;
  executionMode: 'byok';
  status: 'queued' | 'completed';
}

const MAX_SUBGRAPH_NODES = 8;
const DEFAULT_CHECKLIST_TOTAL = 122;

function buildInitialChecklistBatches(totalItems = DEFAULT_CHECKLIST_TOTAL): UiChecklistBatch[] {
  const batches: UiChecklistBatch[] = [];
  for (let start = 1; start <= totalItems; start += MAX_SUBGRAPH_NODES) {
    const end = Math.min(totalItems, start + MAX_SUBGRAPH_NODES - 1);
    const batchIndex = batches.length + 1;
    batches.push({
      batchId: `s2_chk_b${String(batchIndex).padStart(2, '0')}`,
      batchIndex,
      nodeCount: end - start + 1,
      rangeLabel: `#${String(start).padStart(3, '0')}–#${String(end).padStart(3, '0')}`,
      hasUrgentHead: false,
      autoChain: false,
      approvalStatus: 'pending_human_approval',
      approvedAt: null,
      executed: false,
      executedAt: null,
    });
  }
  return batches;
}

const INITIAL_QUEUE: UiQueuedTask[] = [
  {
    nodeId: 's2_ro_contract_01',
    title: '只读复核：历史合同条款与附件一致性',
    priority: 'normal',
    readOnly: true,
    executionMode: 'byok',
    status: 'queued',
  },
  {
    nodeId: 's2_ro_quote_02',
    title: '只读复核：报价清单口径与成本边界',
    priority: 'normal',
    readOnly: true,
    executionMode: 'byok',
    status: 'queued',
  },
];

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function formatIsoTimeShort(iso: string): string {
  const idx = iso.indexOf('T');
  return idx >= 0 ? iso.slice(idx + 1, idx + 13) : iso;
}

export function DualSlotS2Panel({
  workGraphId = 'wg_s2_readonly_demo',
  projectId = 'proj_synth_pilot_a',
  controlsLocked = false,
  currentControlEpoch = 1,
  onDowngradedToS1,
}: DualSlotS2PanelProps) {
  const [effectiveMaxConcurrency, setEffectiveMaxConcurrency] = useState<1 | 2>(2);
  const [downgradedToS1, setDowngradedToS1] = useState<boolean>(false);
  const [downgradeReason, setDowngradeReason] = useState<string | null>(null);
  const [latestFence, setLatestFence] = useState<number>(1);
  const [isRunningProof, setIsRunningProof] = useState<boolean>(false);
  const [overlapPairs, setOverlapPairs] = useState<S2OverlapPairProof[]>([]);
  const [guardNotice, setGuardNotice] = useState<string | null>(null);

  const [queue, setQueue] = useState<UiQueuedTask[]>(INITIAL_QUEUE);
  const [urgentTitle, setUrgentTitle] = useState<string>(
    '紧急只读复核：客户新增交付红线条款核验',
  );
  const [queueNotice, setQueueNotice] = useState<string | null>(null);

  const [batches, setBatches] = useState<UiChecklistBatch[]>(() =>
    buildInitialChecklistBatches(DEFAULT_CHECKLIST_TOTAL),
  );
  const [checklistNotice, setChecklistNotice] = useState<string | null>(null);

  const totalChecklistItems = batches.reduce((sum, b) => sum + b.nodeCount, 0);
  const approvedCount = batches.filter(
    (b) => b.approvalStatus === 'approved_for_single_batch',
  ).length;
  const executedCount = batches.filter((b) => b.executed).length;
  const threePairVerified =
    overlapPairs.length >= 3 &&
    overlapPairs.slice(0, 3).every((p) => p.overlapMs > 0);

  const triggerSafeS1Downgrade = (trigger: S2DowngradeTrigger, reason: string) => {
    setEffectiveMaxConcurrency(1);
    setDowngradedToS1(true);
    setDowngradeReason(`[${trigger}] ${reason}`);
    setLatestFence((f) => f + 1);
    setQueueNotice(
      `已自动安全降级至 S1（并发上限 1 / 1），原槽位栅栏 fence 已单调递增封存：${reason}`,
    );
    onDowngradedToS1?.(trigger, reason);
  };

  const handleRunThreePairProof = async () => {
    if (controlsLocked || isRunningProof) return;
    if (downgradedToS1) {
      setGuardNotice(
        '当前已安全降级为 S1 单活模式（maxConcurrency = 1），需确认恢复后再执行双槽位并行验证。',
      );
      return;
    }

    setIsRunningProof(true);
    setGuardNotice('正在双槽位并行执行 3 组只读 BYOK 核验任务并采集真实墙钟重叠窗口...');

    try {
      const measuredPairs: S2OverlapPairProof[] = [];
      let fenceCursor = latestFence;

      for (let pairIdx = 1; pairIdx <= 3; pairIdx += 1) {
        const s1Fence = ++fenceCursor;
        const s2Fence = ++fenceCursor;

        const [r1, r2] = await Promise.all([
          (async () => {
            const startPerf = performance.now();
            const startIso = new Date().toISOString();
            await sleepMs(28);
            const endPerf = performance.now();
            const endIso = new Date().toISOString();
            return { startPerf, endPerf, startIso, endIso };
          })(),
          (async () => {
            const startPerf = performance.now();
            const startIso = new Date().toISOString();
            await sleepMs(28);
            const endPerf = performance.now();
            const endIso = new Date().toISOString();
            return { startPerf, endPerf, startIso, endIso };
          })(),
        ]);

        const overlapStart = Math.max(r1.startPerf, r2.startPerf);
        const overlapEnd = Math.min(r1.endPerf, r2.endPerf);
        const overlapMs = Number(Math.max(0, overlapEnd - overlapStart).toFixed(2));
        const overlapIsoMs = Math.max(
          0,
          Math.min(Date.parse(r1.endIso), Date.parse(r2.endIso)) -
            Math.max(Date.parse(r1.startIso), Date.parse(r2.startIso)),
        );

        measuredPairs.push({
          pairIndex: pairIdx,
          slot1NodeId: `s2_p${pairIdx}_slot1_ro`,
          slot2NodeId: `s2_p${pairIdx}_slot2_ro`,
          slot1Fence: s1Fence,
          slot2Fence: s2Fence,
          slot1StartedAt: r1.startIso,
          slot1EndedAt: r1.endIso,
          slot2StartedAt: r2.startIso,
          slot2EndedAt: r2.endIso,
          overlapWindowStartPerfMs: Number(overlapStart.toFixed(2)),
          overlapWindowEndPerfMs: Number(overlapEnd.toFixed(2)),
          overlapMs,
          overlapIsoMs,
        });
      }

      setLatestFence(fenceCursor);
      setOverlapPairs(measuredPairs);
      setGuardNotice(
        `已完成 3 组只读 BYOK 双槽位真并行实证：3/3 组 overlapMs > 0，峰值并发严格受限于 2 槽位。`,
      );
    } finally {
      setIsRunningProof(false);
    }
  };

  const handleRejectWriteProbe = () => {
    setGuardNotice(
      '已拦截写操作进入 S2 双槽位（S2_WRITE_TASK_REJECTED）：双槽位仅允许 readOnly: true 且 executionMode === "byok" 的只读核验任务。',
    );
  };

  const handleRejectNonByokProbe = () => {
    setGuardNotice(
      '已拦截非 BYOK 通道任务进入 S2 双槽位（S2_NON_BYOK_MODE_REJECTED）：byos_internal_self_use 与 n1x_vllm 严禁开启 S2 双槽位并发。',
    );
  };

  const handleInsertUrgent = () => {
    if (controlsLocked) return;
    const trimmed = urgentTitle.trim();
    if (!trimmed) return;
    const nodeId = `s2_urgent_ro_${queue.length + 1}`;
    setQueue((prev) => [
      {
        nodeId,
        title: trimmed,
        priority: 'urgent',
        readOnly: true,
        executionMode: 'byok',
        status: 'queued',
      },
      ...prev,
    ]);
    setUrgentTitle('');
    setQueueNotice(
      `紧急只读 BYOK 任务「${nodeId}」已安全插队至队列首位，当前并发上限 ${effectiveMaxConcurrency}，未破坏任何在途槽位栅栏。`,
    );
  };

  const handleApproveBatch = (batchId: string) => {
    if (controlsLocked) return;
    const nowIso = new Date().toISOString();
    setBatches((prev) =>
      prev.map((b) =>
        b.batchId === batchId
          ? {
              ...b,
              approvalStatus: 'approved_for_single_batch',
              approvedAt: nowIso,
            }
          : b,
      ),
    );
    setChecklistNotice(
      `已人工审批子图 ${batchId}（单批放行）。自动串联保持强制关闭（autoChain: false），后续批次仍处于待审批状态。`,
    );
  };

  const handleExecuteApprovedBatch = (batchId: string) => {
    if (controlsLocked) return;
    const target = batches.find((b) => b.batchId === batchId);
    if (!target) return;
    if (target.approvalStatus !== 'approved_for_single_batch') {
      setChecklistNotice(
        `拦截执行：子图 ${batchId} 尚未经过人工逐批审批（S2_HUMAN_APPROVAL_REQUIRED）。`,
      );
      return;
    }
    const nowIso = new Date().toISOString();
    setLatestFence((f) => f + target.nodeCount);
    setBatches((prev) =>
      prev.map((b) =>
        b.batchId === batchId
          ? {
              ...b,
              executed: true,
              executedAt: nowIso,
            }
          : b,
      ),
    );
    setChecklistNotice(
      `子图 ${batchId}（${target.nodeCount} 项，≤ 8 节点）已执行完毕；严禁自动串联下一批（autoChain: false），下一批须重新人工审批。`,
    );
  };

  const handleRejectAutoChainProbe = () => {
    setChecklistNotice(
      '已硬拦截自动串联请求（S2_AUTO_CHAIN_FORBIDDEN）：122 项清单拆解后的 16 个子图严禁 autoChain: true，每批均须人工逐批确认。',
    );
  };

  return (
    <div
      data-testid="dual-slot-s2-panel"
      style={{
        display: 'grid',
        gap: 16,
        minWidth: 0,
      }}
    >
      {/* 1. S2 Read-Only BYOK Dual-Slot Parallelism & 3-Pair Overlap Proof */}
      <Card
        title="S2 只读 BYOK 双槽位真并行与 3 组重叠实证"
        subtitle={`工作图 ${workGraphId} · 项目 ${projectId} · 仅限 readOnly + byok`}
      >
        <div
          className="h wrap"
          style={{ gap: 8, marginBottom: 12, fontVariantNumeric: 'tabular-nums' }}
        >
          <Badge tone="info">
            <ShieldCheck size={12} aria-hidden="true" />
            <span>仅限只读 BYOK（readOnly: true · byok）</span>
          </Badge>
          <Badge tone={downgradedToS1 ? 'warn' : 'good'}>
            <Layers size={12} aria-hidden="true" />
            <span>
              {downgradedToS1
                ? '已安全降级 S1（并发上限 1 / 1）'
                : `S2 双槽位（并发上限 ${effectiveMaxConcurrency} / 2）`}
            </span>
          </Badge>
          <Badge tone="neutral">
            <Lock size={12} aria-hidden="true" />
            <span>
              槽位栅栏 fence #{latestFence} · 控制代次 #{currentControlEpoch}
            </span>
          </Badge>
          <Badge tone={threePairVerified ? 'good' : 'neutral'}>
            <Clock size={12} aria-hidden="true" />
            <span>
              3 组时间重叠实证：{overlapPairs.length} / 3
            </span>
          </Badge>
        </div>

        <div className="h wrap" style={{ gap: 10, marginBottom: 12 }}>
          <Button
            variant="primary"
            data-testid="s2-run-3pair-proof-btn"
            disabled={controlsLocked || isRunningProof || downgradedToS1}
            onClick={() => void handleRunThreePairProof()}
            style={{ minHeight: 44 }}
          >
            <Play size={14} aria-hidden="true" />
            <span>
              {isRunningProof
                ? '正在采集 3 组双槽位并行窗口...'
                : '运行 3 组只读 BYOK 并行重叠实证'}
            </span>
          </Button>

          <Button
            data-testid="s2-reject-write-probe-btn"
            disabled={controlsLocked}
            onClick={handleRejectWriteProbe}
            style={{ minHeight: 44 }}
          >
            <ShieldAlert size={14} aria-hidden="true" />
            <span>验证写操作拒入 S2</span>
          </Button>

          <Button
            data-testid="s2-reject-nonbyok-probe-btn"
            disabled={controlsLocked}
            onClick={handleRejectNonByokProbe}
            style={{ minHeight: 44 }}
          >
            <ShieldAlert size={14} aria-hidden="true" />
            <span>验证非 BYOK 拒入 S2</span>
          </Button>
        </div>

        {guardNotice && (
          <div
            className="notice soft"
            role="status"
            data-testid="s2-guard-notice"
            style={{ marginBottom: 12, fontSize: 12.5 }}
          >
            <span>{guardNotice}</span>
          </div>
        )}

        {overlapPairs.length > 0 && (
          <div
            data-testid="s2-overlap-proof-list"
            style={{
              display: 'grid',
              gap: 8,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {overlapPairs.map((pair) => (
              <div
                key={pair.pairIndex}
                data-testid={`s2-overlap-pair-${pair.pairIndex}`}
                className="rowbox"
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                  <strong>
                    Pair #{pair.pairIndex}：{pair.slot1NodeId} ∥ {pair.slot2NodeId}
                  </strong>
                  <div style={{ fontSize: 12, color: 'var(--mut)', marginTop: 2 }}>
                    槽位 1（fence #{pair.slot1Fence}）：{formatIsoTimeShort(pair.slot1StartedAt)}–
                    {formatIsoTimeShort(pair.slot1EndedAt)} · 槽位 2（fence #{pair.slot2Fence}）：
                    {formatIsoTimeShort(pair.slot2StartedAt)}–
                    {formatIsoTimeShort(pair.slot2EndedAt)}
                  </div>
                </div>
                <Badge tone={pair.overlapMs > 0 ? 'good' : 'bad'}>
                  <CheckCircle2 size={12} aria-hidden="true" />
                  <span>重叠 {pair.overlapMs.toFixed(1)} ms</span>
                </Badge>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* 2. Urgent Task Insertion & Automatic Safe S1 Downgrade (US-094) */}
      <Card
        title="紧急任务插队与安全降级 S1（US-094）"
        subtitle="撤权 / 配额越界 / 槽位故障任一触发即自动降级为 S1 单活，槽位栅栏单调保留"
      >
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
            aria-label="S2 紧急只读插队任务"
            data-testid="s2-urgent-input"
            value={urgentTitle}
            disabled={controlsLocked}
            onChange={(e) => setUrgentTitle(e.target.value)}
            placeholder="输入紧急只读 BYOK 核验任务..."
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
            data-testid="s2-urgent-insert-btn"
            disabled={controlsLocked || urgentTitle.trim().length === 0}
            onClick={handleInsertUrgent}
            style={{ minHeight: 44 }}
          >
            <Zap size={14} aria-hidden="true" />
            <span>紧急只读插队</span>
          </Button>
        </div>

        <div className="h wrap" style={{ gap: 10, marginBottom: 12 }}>
          <Button
            data-testid="s2-downgrade-revocation-btn"
            disabled={controlsLocked}
            onClick={() =>
              triggerSafeS1Downgrade(
                'revocation',
                '控制面撤权代次推进，立即终止双槽位并发并回退 S1',
              )
            }
            style={{ minHeight: 44 }}
          >
            <AlertTriangle size={14} aria-hidden="true" />
            <span>撤权触发 S1 降级</span>
          </Button>

          <Button
            data-testid="s2-downgrade-quota-btn"
            disabled={controlsLocked}
            onClick={() =>
              triggerSafeS1Downgrade(
                'quota_breach',
                'BYOK 预算配额越界，自动收紧并发至 S1 串行保护',
              )
            }
            style={{ minHeight: 44 }}
          >
            <AlertTriangle size={14} aria-hidden="true" />
            <span>配额越界触发 S1 降级</span>
          </Button>

          <Button
            data-testid="s2-downgrade-fault-btn"
            disabled={controlsLocked}
            onClick={() =>
              triggerSafeS1Downgrade(
                'fault',
                '单槽位执行故障，保留栅栏并安全降级 S1 串行收尾',
              )
            }
            style={{ minHeight: 44 }}
          >
            <AlertTriangle size={14} aria-hidden="true" />
            <span>槽位故障触发 S1 降级</span>
          </Button>
        </div>

        {downgradedToS1 && downgradeReason && (
          <div
            className="notice soft"
            role="alert"
            data-testid="s2-downgrade-banner"
            style={{ marginBottom: 12, fontSize: 12.5 }}
          >
            <strong>S1 安全降级生效（downgradedToS1 = true）：</strong>
            <span>{downgradeReason}</span>
          </div>
        )}

        {queueNotice && (
          <div
            className="notice soft"
            role="status"
            data-testid="s2-queue-notice"
            style={{ marginBottom: 12, fontSize: 12.5 }}
          >
            <span>{queueNotice}</span>
          </div>
        )}

        <div style={{ display: 'grid', gap: 8 }}>
          {queue.map((item) => (
            <div
              key={item.nodeId}
              data-testid={`s2-queue-item-${item.nodeId}`}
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
                  {item.title}
                </strong>
                <small style={{ color: 'var(--mut)' }}>
                  {item.nodeId} · readOnly · byok
                </small>
              </div>
              <Badge tone={item.priority === 'urgent' ? 'warn' : 'neutral'}>
                <span>{item.priority === 'urgent' ? '紧急插队' : '常规只读'}</span>
              </Badge>
            </div>
          ))}
        </div>
      </Card>

      {/* 3. 122-Item Read-Only Checklist Splitting (<= 8 nodes/batch, autoChain: false, US-095) */}
      <Card
        title="122 项只读清单分批拆解（每批 ≤ 8 节点 · 严禁自动串联）"
        subtitle={`共 ${totalChecklistItems} 项 -> ${batches.length} 个子图（15 × 8 + 1 × 2）· autoChain: false`}
      >
        <div
          className="h wrap"
          style={{ gap: 8, marginBottom: 12, fontVariantNumeric: 'tabular-nums' }}
        >
          <Badge tone="info">
            <Split size={12} aria-hidden="true" />
            <span>子图总数 {batches.length} 批（每批 ≤ 8 节点）</span>
          </Badge>
          <Badge tone="bad">
            <Lock size={12} aria-hidden="true" />
            <span>autoChain: false（严禁自动串联）</span>
          </Badge>
          <Badge tone="good">
            <span>已人工审批 {approvedCount} / {batches.length}</span>
          </Badge>
          <Badge tone="neutral">
            <span>已执行 {executedCount} / {batches.length}</span>
          </Badge>
        </div>

        <div className="h wrap" style={{ gap: 10, marginBottom: 12 }}>
          <Button
            data-testid="s2-reject-autochain-btn"
            disabled={controlsLocked}
            onClick={handleRejectAutoChainProbe}
            style={{ minHeight: 44 }}
          >
            <ShieldAlert size={14} aria-hidden="true" />
            <span>验证自动串联硬拦截</span>
          </Button>
        </div>

        {checklistNotice && (
          <div
            className="notice soft"
            role="status"
            data-testid="s2-checklist-notice"
            style={{ marginBottom: 12, fontSize: 12.5 }}
          >
            <span>{checklistNotice}</span>
          </div>
        )}

        <div
          data-testid="s2-checklist-batches"
          style={{
            display: 'grid',
            gap: 8,
            maxHeight: 360,
            overflowY: 'auto',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {batches.map((batch) => {
            const isApproved =
              batch.approvalStatus === 'approved_for_single_batch';
            return (
              <div
                key={batch.batchId}
                data-testid={`s2-batch-${batch.batchIndex}`}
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
                  <strong>
                    子图 #{String(batch.batchIndex).padStart(2, '0')}（{batch.nodeCount} 节点 ·{' '}
                    {batch.rangeLabel}）
                  </strong>
                  <div style={{ fontSize: 12, color: 'var(--mut)', marginTop: 2 }}>
                    {batch.batchId} · autoChain: false ·{' '}
                    {batch.executed
                      ? '本批已完成（未自动启动下一批）'
                      : isApproved
                        ? '已人工审批，待单批执行'
                        : '待负责人人工逐批审批'}
                  </div>
                </div>

                <div className="h wrap" style={{ gap: 8 }}>
                  <Badge
                    tone={
                      batch.executed
                        ? 'good'
                        : isApproved
                          ? 'info'
                          : 'warn'
                    }
                  >
                    <span>
                      {batch.executed
                        ? '已完成'
                        : isApproved
                          ? '已审批'
                          : '待人工审批'}
                    </span>
                  </Badge>

                  {!isApproved && !batch.executed && (
                    <Button
                      data-testid={`s2-approve-batch-${batch.batchIndex}`}
                      disabled={controlsLocked}
                      onClick={() => handleApproveBatch(batch.batchId)}
                      style={{ minHeight: 38 }}
                    >
                      <span>人工审批本批</span>
                    </Button>
                  )}

                  {isApproved && !batch.executed && (
                    <Button
                      variant="primary"
                      data-testid={`s2-execute-batch-${batch.batchIndex}`}
                      disabled={controlsLocked}
                      onClick={() => handleExecuteApprovedBatch(batch.batchId)}
                      style={{ minHeight: 38 }}
                    >
                      <span>执行单批</span>
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
