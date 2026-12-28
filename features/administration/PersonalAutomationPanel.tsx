'use client';

import { useCallback, useMemo, useState } from 'react';
import { z } from 'zod';
import type { ExecutionMode } from '@contracts/identity';
import { defaultScopedCache, opcorbitFetch } from '@/client-runtime';
import {
  Badge,
  Button,
  Card,
  InternalSelfUseBanner,
  type BadgeTone,
} from '@/ui/harness';
import type {
  AutomationCadence,
  PersonalAutomationLifecycleStage,
  PersonalAutomationRecord,
} from '@/orchestration/personal-automation-d3a';
import styles from './administration.module.css';

export interface PersonalAutomationPanelProps {
  actorId: string;
  defaultProjectId: string;
  allowedProjects?: Array<{ projectId: string; label: string }>;
  executionMode?: ExecutionMode;
  initialAutomations?: PersonalAutomationRecord[];
}

interface StageDisplayMeta {
  stepNumber: number;
  label: string;
  shortNote: string;
  tone: BadgeTone;
}

const STAGE_META: Record<PersonalAutomationLifecycleStage, StageDisplayMeta> = {
  draft_saved: {
    stepNumber: 1,
    label: '草稿已保存',
    shortNote: '仅保存配置，绝不自动触发执行',
    tone: 'info',
  },
  dry_run_previewed: {
    stepNumber: 2,
    label: '已完成空跑预演',
    shortNote: '已核对排程（零副作用），等待负责人显式确认启用',
    tone: 'warn',
  },
  activated: {
    stepNumber: 3,
    label: '已确认启用',
    shortNote: '按确认排程仅生成内部待办，可随时立即暂停',
    tone: 'good',
  },
  paused: {
    stepNumber: 4,
    label: '已暂停',
    shortNote: '已立即停止后续触发，历史审计轨迹完整保留',
    tone: 'neutral',
  },
};

const STAGE_ORDER: readonly PersonalAutomationLifecycleStage[] = [
  'draft_saved',
  'dry_run_previewed',
  'activated',
  'paused',
];

const TIMEZONE_OPTIONS = [
  { value: 'Asia/Shanghai', label: '中国标准时间（Asia/Shanghai · UTC+8）' },
  { value: 'Asia/Hong_Kong', label: '香港时间（Asia/Hong_Kong · UTC+8）' },
  { value: 'Asia/Singapore', label: '新加坡时间（Asia/Singapore · UTC+8）' },
  { value: 'UTC', label: '协调世界时（UTC）' },
  { value: 'America/Los_Angeles', label: '美国太平洋时间（America/Los_Angeles）' },
] as const;

const AutomationMutationEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    automation: z.custom<PersonalAutomationRecord>(),
  }),
});

const AutomationListEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    automations: z.array(z.custom<PersonalAutomationRecord>()),
    authorizedTotalCount: z.number().int().nonnegative(),
  }),
});

function createClientIdempotencyKey(prefix: string): string {
  const rand =
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}_${rand}`;
}

function defaultExpirationIso(): string {
  const target = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  return target.toISOString();
}

function formatCadenceLabel(cadence: AutomationCadence): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  if (cadence.kind === 'daily') {
    return `每日 ${pad(cadence.hour)}:${pad(cadence.minute)}`;
  }
  if (cadence.kind === 'weekly') {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const labels = cadence.weekdays.map((d) => names[d] ?? `周${d}`).join('、');
    return `每周 ${labels} ${pad(cadence.hour)}:${pad(cadence.minute)}`;
  }
  return `每隔 ${cadence.intervalMinutes} 分钟`;
}

function formatIsoReadable(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export function PersonalAutomationPanel({
  actorId,
  defaultProjectId,
  allowedProjects = [],
  executionMode,
  initialAutomations = [],
}: PersonalAutomationPanelProps) {
  const [automations, setAutomations] =
    useState<PersonalAutomationRecord[]>(initialAutomations);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialAutomations[0]?.automationId ?? null,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'info' | 'good' | 'bad';
    text: string;
  } | null>(null);
  const [sessionCleared, setSessionCleared] = useState(false);

  // Draft creation form state
  const [projectId, setProjectId] = useState(
    allowedProjects[0]?.projectId ?? defaultProjectId,
  );
  const [title, setTitle] = useState('');
  const [todoTitle, setTodoTitle] = useState('');
  const [todoPriority, setTodoPriority] = useState<'low' | 'normal' | 'high'>(
    'normal',
  );
  const [cadenceKind, setCadenceKind] = useState<'daily' | 'interval_minutes'>(
    'daily',
  );
  const [dailyHour, setDailyHour] = useState(9);
  const [dailyMinute, setDailyMinute] = useState(30);
  const [intervalMinutes, setIntervalMinutes] = useState(60);
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [quietStart, setQuietStart] = useState('22:00');
  const [quietEnd, setQuietEnd] = useState('08:00');
  const [maxRuns, setMaxRuns] = useState(14);
  const [expiresAt, setExpiresAt] = useState(defaultExpirationIso);

  // Explicit owner confirmation state for activation & pause reason
  const [ownerConfirmed, setOwnerConfirmed] = useState(false);
  const [pauseReason, setPauseReason] = useState('负责人主动暂停');

  const selected = useMemo(
    () =>
      automations.find((item) => item.automationId === selectedId) ??
      automations[0] ??
      null,
    [automations, selectedId],
  );

  const stats = useMemo(() => {
    let drafts = 0;
    let previewed = 0;
    let active = 0;
    let paused = 0;
    for (const item of automations) {
      if (item.lifecycleStage === 'draft_saved') drafts += 1;
      else if (item.lifecycleStage === 'dry_run_previewed') previewed += 1;
      else if (item.lifecycleStage === 'activated') active += 1;
      else if (item.lifecycleStage === 'paused') paused += 1;
    }
    return { drafts, previewed, active, paused };
  }, [automations]);

  const handleAuthRevoked = useCallback(() => {
    defaultScopedCache.clearAllOnRevocation();
    setAutomations([]);
    setSelectedId(null);
    setSessionCleared(true);
    setFeedback({
      tone: 'bad',
      text: '当前登录会话已失效或被撤销，已立即清空页面缓存，请重新登录后继续操作。',
    });
  }, []);

  const upsertAutomation = useCallback((record: PersonalAutomationRecord) => {
    setAutomations((prev) => {
      const idx = prev.findIndex(
        (item) => item.automationId === record.automationId,
      );
      if (idx === -1) {
        return [record, ...prev];
      }
      const next = [...prev];
      next[idx] = record;
      return next;
    });
    setSelectedId(record.automationId);
  }, []);

  const handleRefreshList = useCallback(async () => {
    setBusyAction('refresh');
    setFeedback(null);
    const result = await opcorbitFetch(
      '/api/v1/automations-draft',
      AutomationListEnvelopeSchema,
      { method: 'GET' },
    );
    setBusyAction(null);
    if (!result.ok) {
      if (result.status === 401 || result.error.clearClientCache) {
        handleAuthRevoked();
        return;
      }
      setFeedback({ tone: 'bad', text: result.error.message });
      return;
    }
    setAutomations(result.data.data.automations);
    setFeedback({ tone: 'info', text: '已刷新个人自动化草稿与状态列表。' });
  }, [handleAuthRevoked]);

  const handleSaveDraft = useCallback(async () => {
    const trimmedTitle = title.trim();
    const trimmedTodo = todoTitle.trim();
    if (!trimmedTitle || !trimmedTodo) {
      setFeedback({
        tone: 'bad',
        text: '请填写自动化名称和待办标题后再保存草稿。',
      });
      return;
    }

    const cadence: AutomationCadence =
      cadenceKind === 'daily'
        ? { kind: 'daily', hour: dailyHour, minute: dailyMinute }
        : { kind: 'interval_minutes', intervalMinutes };

    setBusyAction('save_draft');
    setFeedback(null);
    setOwnerConfirmed(false);

    const result = await opcorbitFetch(
      '/api/v1/automations-draft',
      AutomationMutationEnvelopeSchema,
      {
        method: 'POST',
        idempotencyKey: createClientIdempotencyKey('draft_save'),
        body: {
          projectId,
          title: trimmedTitle,
          targetActionKind: 'internal_todo_only',
          externalSendBlocked: true,
          cadence,
          timezone,
          quietHours: { start: quietStart, end: quietEnd },
          expiresAt,
          maxRuns,
          todoTemplate: {
            title: trimmedTodo,
            priority: todoPriority,
            checklist: [],
            notes: '',
          },
        },
      },
    );

    setBusyAction(null);
    if (!result.ok) {
      if (result.status === 401 || result.error.clearClientCache) {
        handleAuthRevoked();
        return;
      }
      setFeedback({ tone: 'bad', text: result.error.message });
      return;
    }

    upsertAutomation(result.data.data.automation);
    setTitle('');
    setTodoTitle('');
    setFeedback({
      tone: 'good',
      text: '草稿已保存（未启用执行）。请先运行「空跑预演」核对精确排程后再确认启用。',
    });
  }, [
    cadenceKind,
    dailyHour,
    dailyMinute,
    expiresAt,
    handleAuthRevoked,
    intervalMinutes,
    maxRuns,
    projectId,
    quietEnd,
    quietStart,
    timezone,
    title,
    todoPriority,
    todoTitle,
    upsertAutomation,
  ]);

  const handleDryRunPreview = useCallback(async () => {
    if (!selected) return;
    setBusyAction('preview');
    setFeedback(null);
    setOwnerConfirmed(false);

    const result = await opcorbitFetch(
      `/api/v1/automations-draft/${encodeURIComponent(selected.automationId)}/preview`,
      AutomationMutationEnvelopeSchema,
      {
        method: 'POST',
        ifMatchVersion: selected.version,
        idempotencyKey: createClientIdempotencyKey('draft_preview'),
        body: { maxPreviewCount: 10 },
      },
    );

    setBusyAction(null);
    if (!result.ok) {
      if (result.status === 401 || result.error.clearClientCache) {
        handleAuthRevoked();
        return;
      }
      setFeedback({ tone: 'bad', text: result.error.message });
      return;
    }

    upsertAutomation(result.data.data.automation);
    setFeedback({
      tone: 'good',
      text: '空跑预演完成（零外部发送、零待办写入、零模型推理）。核对排程无误后可勾选确认启用。',
    });
  }, [handleAuthRevoked, selected, upsertAutomation]);

  const handleActivate = useCallback(async () => {
    if (!selected) return;
    if (!ownerConfirmed) {
      setFeedback({
        tone: 'bad',
        text: '请先勾选负责人显式确认，再执行启用操作。',
      });
      return;
    }

    setBusyAction('activate');
    setFeedback(null);

    const result = await opcorbitFetch(
      `/api/v1/automations-draft/${encodeURIComponent(selected.automationId)}/activate`,
      AutomationMutationEnvelopeSchema,
      {
        method: 'POST',
        ifMatchVersion: selected.version,
        idempotencyKey: createClientIdempotencyKey('draft_activate'),
        body: {
          ownerConfirmation: true,
          activatedBy: actorId,
          targetActionKind: 'internal_todo_only',
          externalSendBlocked: true,
          timezone: selected.timezone,
          quietHours: selected.quietHours,
          expiresAt: selected.expiresAt,
          maxRuns: selected.maxRuns,
          expectedPreviewDigest: selected.previewDigest ?? undefined,
        },
      },
    );

    setBusyAction(null);
    if (!result.ok) {
      if (result.status === 401 || result.error.clearClientCache) {
        handleAuthRevoked();
        return;
      }
      setFeedback({ tone: 'bad', text: result.error.message });
      return;
    }

    upsertAutomation(result.data.data.automation);
    setOwnerConfirmed(false);
    setFeedback({
      tone: 'good',
      text: '个人自动化已由负责人显式确认启用（仅限生成内部待办）。',
    });
  }, [actorId, handleAuthRevoked, ownerConfirmed, selected, upsertAutomation]);

  const handlePause = useCallback(async () => {
    if (!selected) return;
    setBusyAction('pause');
    setFeedback(null);

    const result = await opcorbitFetch(
      `/api/v1/automations-draft/${encodeURIComponent(selected.automationId)}/pause`,
      AutomationMutationEnvelopeSchema,
      {
        method: 'POST',
        ifMatchVersion: selected.version,
        idempotencyKey: createClientIdempotencyKey('draft_pause'),
        body: {
          reason: pauseReason.trim() || '负责人主动暂停',
        },
      },
    );

    setBusyAction(null);
    if (!result.ok) {
      if (result.status === 401 || result.error.clearClientCache) {
        handleAuthRevoked();
        return;
      }
      setFeedback({ tone: 'bad', text: result.error.message });
      return;
    }

    upsertAutomation(result.data.data.automation);
    setFeedback({
      tone: 'info',
      text: '已立即暂停后续调度触发，全部历史审计记录完整保留。',
    });
  }, [handleAuthRevoked, pauseReason, selected, upsertAutomation]);

  if (sessionCleared) {
    return (
      <div className={styles.root}>
        <Card title="个人日程自动化">
          <p className={styles.fieldError}>
            会话已撤销或过期，页面状态已安全清空，请重新登录后查看个人自动化。
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className={styles.root}>
      {executionMode === 'byos_internal_self_use' && (
        <InternalSelfUseBanner executionMode={executionMode} />
      )}

      <Card
        title="个人日程自动化（草稿 · 预演 · 启用 · 暂停四阶段分离）"
        subtitle="执行范围锁定：仅限内部待办"
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            marginBottom: 12,
          }}
        >
          <div className={styles.badgeRow}>
            <Badge tone="good">仅限内部待办</Badge>
            <Badge tone="bad">禁止外部发消息 / 邮件 / 付款</Badge>
            <Badge tone="bad">禁止模型自主推理</Badge>
          </div>
          <Button
            variant="ghost"
            onClick={() => void handleRefreshList()}
            disabled={busyAction !== null}
          >
            刷新列表
          </Button>
        </div>

        <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--sub)' }}>
          保存草稿不会激活任何定时任务；必须先完成无副作用空跑预演，核对时区、免打扰时段、到期时间与最大运行上限，再由负责人显式确认后方可启用。暂停后会立即中止后续触发并完整保留审计记录。
        </p>

        <div className={styles.kpiGrid}>
          <div className={styles.kpiCard}>
            <span className={styles.kpiValue}>{stats.drafts}</span>
            <span className={styles.kpiLabel}>草稿已保存（未启用）</span>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiValue}>{stats.previewed}</span>
            <span className={styles.kpiLabel}>待确认启用（已空跑预演）</span>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiValue}>{stats.active}</span>
            <span className={styles.kpiLabel}>运行中（仅限内部待办）</span>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiValue}>{stats.paused}</span>
            <span className={styles.kpiLabel}>已暂停（审计保留）</span>
          </div>
        </div>
      </Card>

      {feedback && (
        <div
          role="status"
          style={{
            padding: '10px 14px',
            borderRadius: 10,
            border: '1px solid var(--line)',
            background: 'var(--panel)',
            color:
              feedback.tone === 'bad'
                ? 'var(--bad)'
                : feedback.tone === 'good'
                  ? 'var(--good)'
                  : 'var(--fg)',
            fontSize: 13,
          }}
        >
          {feedback.text}
        </div>
      )}

      <div className={styles.splitLayout}>
        {/* Left column: Draft composer + Owned automations list */}
        <div className={styles.detailStack}>
          <Card title="新建自动化草稿" subtitle="步骤 1 · 保存不激活">
            <div className={styles.formGrid}>
              {allowedProjects.length > 0 && (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>所属项目</span>
                  <select
                    className={styles.select}
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                  >
                    {allowedProjects.map((p) => (
                      <option key={p.projectId} value={p.projectId}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label className={styles.field}>
                <span className={styles.fieldLabel}>自动化名称</span>
                <input
                  className={styles.input}
                  type="text"
                  placeholder="例如：每日晨间盘点待办提醒"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>内部待办标题</span>
                <input
                  className={styles.input}
                  type="text"
                  placeholder="例如：核对昨日商机证据并更新进度"
                  value={todoTitle}
                  onChange={(e) => setTodoTitle(e.target.value)}
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>动作类型（系统安全锁定）</span>
                <input
                  className={styles.input}
                  type="text"
                  value="仅限生成内部待办（禁止外部消息/邮件/付款/自主推理）"
                  readOnly
                  aria-readonly="true"
                />
              </label>

              <div className={styles.stateGrid}>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>频率模式</span>
                  <select
                    className={styles.select}
                    value={cadenceKind}
                    onChange={(e) =>
                      setCadenceKind(
                        e.target.value as 'daily' | 'interval_minutes',
                      )
                    }
                  >
                    <option value="daily">每日定时</option>
                    <option value="interval_minutes">固定分钟间隔</option>
                  </select>
                </label>

                {cadenceKind === 'daily' ? (
                  <>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>触发小时 (0-23)</span>
                      <input
                        className={styles.input}
                        type="number"
                        min={0}
                        max={23}
                        value={dailyHour}
                        onChange={(e) =>
                          setDailyHour(Number.parseInt(e.target.value, 10) || 0)
                        }
                      />
                    </label>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>触发分钟 (0-59)</span>
                      <input
                        className={styles.input}
                        type="number"
                        min={0}
                        max={59}
                        value={dailyMinute}
                        onChange={(e) =>
                          setDailyMinute(
                            Number.parseInt(e.target.value, 10) || 0,
                          )
                        }
                      />
                    </label>
                  </>
                ) : (
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>间隔分钟 (15-1440)</span>
                    <input
                      className={styles.input}
                      type="number"
                      min={15}
                      max={1440}
                      value={intervalMinutes}
                      onChange={(e) =>
                        setIntervalMinutes(
                          Number.parseInt(e.target.value, 10) || 60,
                        )
                      }
                    />
                  </label>
                )}
              </div>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>执行时区</span>
                <select
                  className={styles.select}
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                >
                  {TIMEZONE_OPTIONS.map((tz) => (
                    <option key={tz.value} value={tz.value}>
                      {tz.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className={styles.stateGrid}>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>免打扰开始</span>
                  <input
                    className={styles.input}
                    type="text"
                    value={quietStart}
                    onChange={(e) => setQuietStart(e.target.value)}
                    placeholder="22:00"
                  />
                </label>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>免打扰结束</span>
                  <input
                    className={styles.input}
                    type="text"
                    value={quietEnd}
                    onChange={(e) => setQuietEnd(e.target.value)}
                    placeholder="08:00"
                  />
                </label>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>最大运行次数上限</span>
                  <input
                    className={styles.input}
                    type="number"
                    min={1}
                    max={1000}
                    value={maxRuns}
                    onChange={(e) =>
                      setMaxRuns(Number.parseInt(e.target.value, 10) || 1)
                    }
                  />
                </label>
              </div>

              <div className={styles.stateGrid}>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>待办优先级</span>
                  <select
                    className={styles.select}
                    value={todoPriority}
                    onChange={(e) =>
                      setTodoPriority(
                        e.target.value as 'low' | 'normal' | 'high',
                      )
                    }
                  >
                    <option value="low">低</option>
                    <option value="normal">常规</option>
                    <option value="high">高</option>
                  </select>
                </label>
                <label className={styles.field} style={{ gridColumn: 'span 2' }}>
                  <span className={styles.fieldLabel}>到期时间（ISO UTC）</span>
                  <input
                    className={styles.input}
                    type="text"
                    value={expiresAt}
                    onChange={(e) => setExpiresAt(e.target.value)}
                  />
                </label>
              </div>

              <div className={styles.actionRow}>
                <Button
                  variant="primary"
                  onClick={() => void handleSaveDraft()}
                  disabled={busyAction !== null}
                >
                  {busyAction === 'save_draft'
                    ? '保存中…'
                    : '保存草稿（不激活执行）'}
                </Button>
              </div>
            </div>
          </Card>

          <Card
            title="我的个人自动化"
            subtitle={`共 ${automations.length} 项`}
          >
            {automations.length === 0 ? (
              <p style={{ margin: 0, fontSize: 13, color: 'var(--mut)' }}>
                暂无个人自动化记录。请先在上方保存一条草稿。
              </p>
            ) : (
              <div className={styles.botList}>
                {automations.map((item) => {
                  const meta = STAGE_META[item.lifecycleStage];
                  const isSelected =
                    selected?.automationId === item.automationId;
                  return (
                    <button
                      key={item.automationId}
                      type="button"
                      className={`${styles.botListItem}${
                        isSelected ? ` ${styles.botListItemSelected}` : ''
                      }`}
                      onClick={() => {
                        setSelectedId(item.automationId);
                        setOwnerConfirmed(false);
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: 8,
                          alignItems: 'center',
                        }}
                      >
                        <strong style={{ fontSize: 13.5 }}>{item.title}</strong>
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--sub)' }}>
                        {formatCadenceLabel(item.cadence)} · {item.timezone}
                      </span>
                      <span
                        style={{
                          fontSize: 11.5,
                          color: 'var(--mut)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        已执行 {item.runsExecuted} / {item.maxRuns} 次 · 版本 v
                        {item.version}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </Card>
        </div>

        {/* Right column: Selected automation lifecycle workflow & audit trail */}
        <div className={styles.detailStack}>
          {!selected ? (
            <Card title="四阶段操作台">
              <p style={{ margin: 0, fontSize: 13, color: 'var(--mut)' }}>
                选择左侧一条个人自动化草稿，查看其四阶段状态、空跑预演排程、负责人确认启用或立即暂停控制。
              </p>
            </Card>
          ) : (
            <>
              <Card
                title={selected.title}
                subtitle={`版本 v${selected.version} · 负责人 ${selected.ownerActorId}`}
              >
                {/* 4-Stage Visual Separation Strip */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                    gap: 8,
                    marginBottom: 14,
                  }}
                >
                  {STAGE_ORDER.map((stage) => {
                    const meta = STAGE_META[stage];
                    const isCurrent = selected.lifecycleStage === stage;
                    return (
                      <div
                        key={stage}
                        className={styles.stateBox}
                        style={
                          isCurrent
                            ? {
                                borderColor: 'var(--primary)',
                                background:
                                  'color-mix(in srgb, var(--current) 45%, var(--bg))',
                              }
                            : undefined
                        }
                      >
                        <span className={styles.stateCaption}>
                          阶段 {meta.stepNumber}
                        </span>
                        <strong style={{ fontSize: 12.5 }}>{meta.label}</strong>
                      </div>
                    );
                  })}
                </div>

                <div className={styles.stateGrid}>
                  <div className={styles.stateBox}>
                    <span className={styles.stateCaption}>当前阶段</span>
                    <div className={styles.badgeRow}>
                      <Badge tone={STAGE_META[selected.lifecycleStage].tone}>
                        {STAGE_META[selected.lifecycleStage].label}
                      </Badge>
                    </div>
                    <span className={styles.stateCaption}>
                      {STAGE_META[selected.lifecycleStage].shortNote}
                    </span>
                  </div>
                  <div className={styles.stateBox}>
                    <span className={styles.stateCaption}>排程与免打扰</span>
                    <strong style={{ fontSize: 13 }}>
                      {formatCadenceLabel(selected.cadence)}
                    </strong>
                    <span className={styles.stateCaption}>
                      {selected.timezone} · 免打扰 {selected.quietHours.start}–
                      {selected.quietHours.end}
                    </span>
                  </div>
                  <div className={styles.stateBox}>
                    <span className={styles.stateCaption}>运行上限与到期</span>
                    <strong
                      style={{
                        fontSize: 13,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {selected.runsExecuted} / {selected.maxRuns} 次
                    </strong>
                    <span className={styles.stateCaption}>
                      到期：{formatIsoReadable(selected.expiresAt)}
                    </span>
                  </div>
                </div>

                <div
                  className={styles.actionRow}
                  style={{ marginTop: 14, justifyContent: 'space-between' }}
                >
                  <div className={styles.actionRow}>
                    <Button
                      variant={
                        selected.lifecycleStage === 'draft_saved' ||
                        selected.lifecycleStage === 'paused'
                          ? 'primary'
                          : 'default'
                      }
                      onClick={() => void handleDryRunPreview()}
                      disabled={
                        busyAction !== null ||
                        selected.lifecycleStage === 'activated'
                      }
                    >
                      {busyAction === 'preview'
                        ? '预演计算中…'
                        : '运行空跑预演（零副作用）'}
                    </Button>
                  </div>
                  <Badge tone="good">动作锁定：仅限内部待办</Badge>
                </div>
              </Card>

              {/* Dry-Run Preview Schedule Card */}
              <Card
                title="空跑预演排程清单"
                subtitle={
                  selected.lastPreview
                    ? `零副作用校验通过 · 摘要 ${selected.lastPreview.previewDigest.slice(0, 10)}`
                    : '尚未执行空跑预演'
                }
              >
                {!selected.lastPreview ? (
                  <p style={{ margin: 0, fontSize: 13, color: 'var(--mut)' }}>
                    当前尚未执行空跑预演。点击上方「运行空跑预演（零副作用）」即可预览准确触发时间、免打扰跳过记录、到期截断与最大次数上限。
                  </p>
                ) : (
                  <div className={styles.previewBox}>
                    <div className={styles.badgeRow}>
                      <Badge tone="good">
                        副作用次数：{selected.lastPreview.sideEffectsExecuted}
                      </Badge>
                      <Badge tone="info">
                        预计触发：
                        {selected.lastPreview.plannedOccurrences.length} 次
                      </Badge>
                      <Badge tone="warn">
                        免打扰跳过：
                        {selected.lastPreview.skippedQuietHours.length} 次
                      </Badge>
                      {selected.lastPreview.cappedByMaxRuns && (
                        <Badge tone="neutral">受最大运行上限截断</Badge>
                      )}
                      {selected.lastPreview.stoppedByExpiration && (
                        <Badge tone="neutral">受过期时间截断</Badge>
                      )}
                    </div>

                    <p style={{ margin: 0, fontSize: 12.5, color: 'var(--sub)' }}>
                      {selected.lastPreview.summary}
                    </p>

                    {selected.lastPreview.plannedOccurrences.length > 0 && (
                      <div className={styles.auditList}>
                        {selected.lastPreview.plannedOccurrences.map((occ) => (
                          <div key={occ.runIndex} className={styles.auditRow}>
                            <strong
                              style={{ fontVariantNumeric: 'tabular-nums' }}
                            >
                              第 {occ.runIndex} 次 · {occ.localWallClock} (
                              {occ.timezone})
                            </strong>
                            <div>
                              动作：仅生成内部待办「{occ.todoTitle}」
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </Card>

              {/* Stage 3: Explicit Owner Activation Confirmation */}
              {selected.lifecycleStage === 'dry_run_previewed' && (
                <Card
                  title="负责人显式确认启用"
                  subtitle="步骤 3 · 启用前强制二次确认"
                >
                  <div className={styles.formGrid}>
                    <p style={{ margin: 0, fontSize: 13, color: 'var(--sub)' }}>
                      请核对以下已预演参数：时区{' '}
                      <strong>{selected.timezone}</strong>、免打扰{' '}
                      <strong>
                        {selected.quietHours.start}–{selected.quietHours.end}
                      </strong>
                      、最大上限 <strong>{selected.maxRuns} 次</strong>、到期{' '}
                      <strong>{formatIsoReadable(selected.expiresAt)}</strong>
                      ，且仅允许创建内部待办事项。
                    </p>

                    <label
                      style={{
                        display: 'flex',
                        gap: 8,
                        alignItems: 'flex-start',
                        fontSize: 13,
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={ownerConfirmed}
                        onChange={(e) => setOwnerConfirmed(e.target.checked)}
                        style={{ marginTop: 3 }}
                      />
                      <span>
                        我（负责人 {actorId}
                        ）已审阅空跑预演结果，确认仅限生成内部待办，且不触发任何外部消息、外部邮件、付款或模型自主推理。
                      </span>
                    </label>

                    <div className={styles.actionRow}>
                      <Button
                        variant="primary"
                        onClick={() => void handleActivate()}
                        disabled={!ownerConfirmed || busyAction !== null}
                      >
                        {busyAction === 'activate'
                          ? '启用中…'
                          : '确认启用个人自动化'}
                      </Button>
                    </div>
                  </div>
                </Card>
              )}

              {/* Stage 4: Immediate Pause Control */}
              {selected.lifecycleStage === 'activated' && (
                <Card
                  title="立即暂停自动化"
                  subtitle="步骤 4 · 立即停止后续调度且保留全部审计轨迹"
                >
                  <div className={styles.formGrid}>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>暂停原因说明</span>
                      <input
                        className={styles.input}
                        type="text"
                        value={pauseReason}
                        onChange={(e) => setPauseReason(e.target.value)}
                        placeholder="请输入暂停原因"
                      />
                    </label>
                    <div className={styles.actionRow}>
                      <Button
                        variant="primary"
                        onClick={() => void handlePause()}
                        disabled={busyAction !== null}
                      >
                        {busyAction === 'pause'
                          ? '暂停中…'
                          : '立即暂停（保留审计）'}
                      </Button>
                    </div>
                  </div>
                </Card>
              )}

              {/* Immutable Audit Trail */}
              <Card
                title="不可变审计轨迹"
                subtitle={`共 ${selected.auditTrail.length} 条留痕`}
              >
                <div className={styles.auditList}>
                  {selected.auditTrail.map((entry) => (
                    <div key={entry.auditId} className={styles.auditRow}>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: 8,
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        <strong>
                          v{entry.version} ·{' '}
                          {STAGE_META[entry.stageAfter].label}
                        </strong>
                        <span style={{ color: 'var(--mut)', fontSize: 11.5 }}>
                          {formatIsoReadable(entry.occurredAt)} ·{' '}
                          {entry.actorId}
                        </span>
                      </div>
                      <div>{entry.detail}</div>
                    </div>
                  ))}
                </div>
              </Card>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
