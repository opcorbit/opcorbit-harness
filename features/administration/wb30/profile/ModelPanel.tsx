import {
  Activity,
  ChartNoAxesColumn,
  CircleHelp,
  Gauge,
  Layers,
  List as ListIcon,
  MessagesSquare,
  Plug,
  ReceiptText,
  ShieldAlert,
  Wallet,
} from 'lucide-react';
import { useState } from 'react';
import type { SettingsEditor } from './state';
import type {
  ProfileConnection,
  ProfileModel,
  ProfileModelDraft,
  ProfileOption,
  ProfileRead,
  ProfileUsage,
  ProfileUsageRequest,
} from './types';
import { Badge, Choices, Info, List, Modal, Read, Row, SaveBar, Section, SubmitForm } from './ui';
import styles from './profile.module.css';

export type ModelConnectionStatus = 'available' | 'degraded' | 'offline' | 'unavailable';
export type ModelExecutionChannel = 'offline-stub' | 'byok' | 'n1x_vllm' | 'byos_internal_self_use';

export interface ModelConnectionWithStatus extends ProfileConnection {
  readonly status?: ModelConnectionStatus;
  readonly unavailableReason?: string | null;
  readonly executionChannel?: ModelExecutionChannel | string;
}

export interface ModelUsageRequestWithChannel extends ProfileUsageRequest {
  readonly configuredModel?: string;
  readonly actualExecutionChannel?: ModelExecutionChannel | string;
  readonly actualModelVersion?: string;
}

export interface ProfileUsageWithRuntime extends ProfileUsage {
  readonly requests: readonly ModelUsageRequestWithChannel[];
  readonly unknownCostRequestIds?: readonly string[];
}

export interface ModelExecutionSnapshotInfo {
  readonly configuredModelId?: string;
  readonly actualExecutionChannel?: ModelExecutionChannel | string;
  readonly actualModelVersion?: string;
  readonly activeRunModelVersion?: string | null;
  readonly historicalModelVersion?: string | null;
}

export interface ProfileModelWithRuntime extends ProfileModel {
  readonly connectionStatus?: ModelConnectionStatus;
  readonly connectionStatusReason?: string | null;
  readonly executionSnapshot?: ModelExecutionSnapshotInfo;
  readonly connections: readonly ModelConnectionWithStatus[];
  readonly usage: ProfileRead<ProfileUsageWithRuntime>;
}

const SILENT_FALLBACK_POLICY_IDS = new Set([
  'silent_fallback',
  'auto_fallback',
  'auto_reroute',
  'silent_reroute',
]);

const fields = {
  modelId: {
    title: '模型',
    detail: '配置默认模型（仅用于保存后的新对话，不代表历史或进行中运行的实际执行通道）。',
    icon: Layers,
  },
  connectionId: {
    title: '连接方式',
    detail: '沿用工作空间已配置的连接；离线或不可用时严禁静默改路。',
    icon: Plug,
  },
  meteringOwnerId: {
    title: '计量归属',
    detail: '个人订阅和团队账户分别记录，并按归属原子预留预算。',
    icon: Wallet,
  },
  budgetId: {
    title: '单轮预算',
    detail: '超过上限时先停下，等待确认。',
    icon: Gauge,
  },
  unavailablePolicyId: {
    title: '模型不可用时',
    detail: '严禁静默改路；换用其他连接前显示范围和费用差异。',
    icon: CircleHelp,
  },
} satisfies Record<keyof ProfileModelDraft, { title: string; detail: string; icon: typeof Layers }>;

export function isConnectionStatusUnavailable(status?: ModelConnectionStatus): boolean {
  return status === 'offline' || status === 'unavailable';
}

export function isUnavailablePolicySilentFallback(policyId: string): boolean {
  return SILENT_FALLBACK_POLICY_IDS.has(policyId);
}

export function resolveConnectionStatus(
  connection: ModelConnectionWithStatus | undefined,
  data: ProfileModelWithRuntime,
  connectionId: string,
): ModelConnectionStatus {
  if (!connection) return 'unavailable';
  if (connection.status) return connection.status;
  if (connectionId === data.value.connectionId && data.connectionStatus) {
    return data.connectionStatus;
  }
  if (connection.models.length === 0 || connection.meteringOwners.length === 0) {
    return 'unavailable';
  }
  return 'available';
}

export function formatExecutionChannelLabel(channel?: string): string {
  switch (channel) {
    case 'offline-stub':
      return '离线模拟（offline-stub · 未调用真实模型）';
    case 'byok':
      return '企业 BYOK 通道';
    case 'n1x_vllm':
      return 'N1X 私有推理（vLLM）';
    case 'byos_internal_self_use':
      return 'BYOS 内部自用通道';
    default:
      return channel ? `实际通道 ${channel}` : '以实际运行回执快照为准';
  }
}

export interface UniqueUsageSummary {
  readonly requests: readonly ModelUsageRequestWithChannel[];
  readonly conversationCount: number;
  readonly runCount: number;
  readonly knownCostMinorByCurrency: ReadonlyMap<string, number>;
  readonly unknownCostRequestIds: readonly string[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly knownInputCount: number;
  readonly knownOutputCount: number;
  readonly latestActualSnapshot: ModelUsageRequestWithChannel | null;
}

export function summarizeUniqueUsage(
  usage: ProfileUsageWithRuntime,
  botId: string,
): UniqueUsageSummary {
  const unique = new Map<string, ModelUsageRequestWithChannel>();
  for (const request of usage.requests) {
    if (request.botId === botId && !unique.has(request.requestId)) {
      unique.set(request.requestId, request);
    }
  }
  const requests = [...unique.values()];
  const conversations = new Set(requests.map((request) => request.conversationId));
  const runs = new Set(requests.map((request) => request.runId));
  const knownCostMinorByCurrency = new Map<string, number>();
  const unknownSet = new Set<string>();
  let inputTokens = 0;
  let outputTokens = 0;
  let knownInputCount = 0;
  let knownOutputCount = 0;

  for (const request of requests) {
    if (request.inputTokens !== null) {
      inputTokens += request.inputTokens;
      knownInputCount += 1;
    }
    if (request.outputTokens !== null) {
      outputTokens += request.outputTokens;
      knownOutputCount += 1;
    }
    if (request.cost.kind === 'pending') {
      unknownSet.add(request.requestId);
    } else {
      knownCostMinorByCurrency.set(
        request.cost.currency,
        (knownCostMinorByCurrency.get(request.cost.currency) ?? 0) + request.cost.amountMinor,
      );
    }
  }
  for (const id of usage.unknownCostRequestIds ?? []) {
    if (unique.has(id)) unknownSet.add(id);
  }

  return {
    requests,
    conversationCount: conversations.size,
    runCount: runs.size,
    knownCostMinorByCurrency,
    unknownCostRequestIds: [...unknownSet],
    inputTokens,
    outputTokens,
    knownInputCount,
    knownOutputCount,
    latestActualSnapshot: requests.length > 0 ? requests[requests.length - 1] ?? null : null,
  };
}

/**
 * Pure structural mirror of WB30 B3 backend DTOs (zero imports from `packages/plane1-*`).
 */
export interface Wb30BotModelDto {
  readonly botId: string;
  readonly modelRevision: string;
  readonly defaultModelId: string;
  readonly connectionId: string;
  readonly connectionStatus: ModelConnectionStatus;
  readonly connectionStatusReason?: string | null;
  readonly executionChannel?: ModelExecutionChannel | string | null;
  readonly budgetCents: number | null;
  readonly currency: string;
  readonly billingOwner: string;
  readonly unavailablePolicyId: string;
}

export interface Wb30BotUsageDto {
  readonly botId: string;
  readonly modelRevision: string;
  readonly from: string;
  readonly to: string;
  readonly entries: readonly {
    readonly requestId: string;
    readonly runId: string;
    readonly conversationId?: string | null;
    readonly configuredModelId: string;
    readonly actualExecutionChannel: ModelExecutionChannel | string;
    readonly actualModelVersion: string;
    readonly modelRevisionSnapshot?: string;
    readonly connectionId: string;
    readonly billingOwner?: string;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly costCents: number | null;
    readonly currency: string | null;
  }[];
  readonly unknownCostRequestIds: readonly string[];
}

export function mapWb30ModelToProfile(
  modelDto: Wb30BotModelDto,
  options: {
    readonly connections: readonly ModelConnectionWithStatus[];
    readonly budgets: readonly ProfileOption[];
    readonly unavailablePolicies: readonly ProfileOption[];
    readonly usage: ProfileRead<Wb30BotUsageDto>;
    readonly periodLabel?: string;
    readonly resolveBudgetId?: (budgetCents: number | null, currency: string) => string;
    readonly executionSnapshot?: ModelExecutionSnapshotInfo;
  },
): ProfileModelWithRuntime {
  const budgetId = options.resolveBudgetId
    ? options.resolveBudgetId(modelDto.budgetCents, modelDto.currency)
    : modelDto.budgetCents === null
      ? 'unlimited'
      : `budget-${modelDto.currency.toLowerCase()}-${modelDto.budgetCents}`;

  const mappedUsage: ProfileRead<ProfileUsageWithRuntime> =
    options.usage.status === 'ready'
      ? {
          status: 'ready',
          value: {
            periodLabel: options.periodLabel ?? `${options.usage.value.from} 至 ${options.usage.value.to}`,
            unknownCostRequestIds: options.usage.value.unknownCostRequestIds,
            requests: options.usage.value.entries.map((entry) => ({
              botId: options.usage.status === 'ready' ? options.usage.value.botId : modelDto.botId,
              requestId: entry.requestId,
              conversationId: entry.conversationId ?? entry.runId,
              runId: entry.runId,
              model: entry.actualModelVersion,
              modelRevision: entry.modelRevisionSnapshot ?? modelDto.modelRevision,
              configuredModel: entry.configuredModelId,
              actualExecutionChannel: entry.actualExecutionChannel,
              actualModelVersion: entry.actualModelVersion,
              connection:
                options.connections.find((c) => c.id === entry.connectionId)?.label ?? entry.connectionId,
              meteringOwner: entry.billingOwner ?? modelDto.billingOwner,
              inputTokens: entry.inputTokens,
              outputTokens: entry.outputTokens,
              cost:
                entry.costCents !== null && entry.currency !== null
                  ? { kind: 'verified', amountMinor: entry.costCents, currency: entry.currency }
                  : { kind: 'pending' },
            })),
          },
        }
      : options.usage;

  return {
    revision: modelDto.modelRevision,
    connectionStatus: modelDto.connectionStatus,
    connectionStatusReason: modelDto.connectionStatusReason ?? null,
    executionSnapshot: options.executionSnapshot ?? {
      configuredModelId: modelDto.defaultModelId,
      actualExecutionChannel: modelDto.executionChannel ?? undefined,
    },
    value: {
      connectionId: modelDto.connectionId,
      modelId: modelDto.defaultModelId,
      meteringOwnerId: modelDto.billingOwner,
      budgetId,
      unavailablePolicyId: modelDto.unavailablePolicyId,
    },
    connections: options.connections,
    budgets: options.budgets,
    unavailablePolicies: options.unavailablePolicies,
    usage: mappedUsage,
  };
}

export function ModelPanel({ botId, data, editor, editable }: {
  botId: string;
  data: ProfileModelWithRuntime;
  editor: SettingsEditor<ProfileModelDraft>;
  editable: boolean;
}) {
  const [choice, setChoice] = useState<{ field: keyof ProfileModelDraft; selected: string }>();
  const [showUsage, setShowUsage] = useState(false);
  const value = editor.value ?? data.value;
  const connection = data.connections.find((option) => option.id === value.connectionId);
  const connectionStatus = resolveConnectionStatus(connection, data, value.connectionId);
  const connectionUnavailable = isConnectionStatusUnavailable(connectionStatus);
  const connectionReason =
    connection?.unavailableReason ??
    (value.connectionId === data.value.connectionId ? data.connectionStatusReason : null) ??
    null;

  const options: Record<keyof ProfileModelDraft, readonly ProfileOption[]> = {
    connectionId: data.connections,
    modelId: connectionUnavailable ? [] : (connection?.models ?? []),
    meteringOwnerId: connectionUnavailable ? [] : (connection?.meteringOwners ?? []),
    budgetId: data.budgets,
    unavailablePolicyId: data.unavailablePolicies,
  };

  const silentFallbackBlocked = isUnavailablePolicySilentFallback(value.unavailablePolicyId);
  const allFieldsSelected = (Object.keys(options) as Array<keyof ProfileModelDraft>).every((field) =>
    options[field].some((option) => option.id === value[field]));
  const valid = allFieldsSelected && !connectionUnavailable && !silentFallbackBlocked;

  const selectedModalConnection =
    choice?.field === 'connectionId'
      ? data.connections.find((option) => option.id === choice.selected)
      : undefined;
  const selectedModalConnectionStatus =
    choice?.field === 'connectionId'
      ? resolveConnectionStatus(selectedModalConnection, data, choice.selected)
      : undefined;
  const modalConnectionUnavailable =
    choice?.field === 'connectionId' && isConnectionStatusUnavailable(selectedModalConnectionStatus);
  const modalPolicyBlocked =
    choice?.field === 'unavailablePolicyId' && isUnavailablePolicySilentFallback(choice.selected);
  const canApplyChoice =
    !!choice &&
    options[choice.field].some((option) => option.id === choice.selected) &&
    !modalConnectionUnavailable &&
    !modalPolicyBlocked;

  function connectionEndLabel() {
    if (!connection) return editor.value ? '请选择' : '不可用 · 待核实';
    if (connectionStatus === 'offline') return `${connection.label}（离线不可用）`;
    if (connectionStatus === 'unavailable') return `${connection.label}（不可用）`;
    if (connectionStatus === 'degraded') return `${connection.label}（受限）`;
    return connection.label;
  }

  function setting(field: keyof ProfileModelDraft) {
    const { title, detail, icon: Icon } = fields[field];
    const label =
      field === 'connectionId'
        ? connectionEndLabel()
        : options[field].find((option) => option.id === value[field])?.label;
    const fieldBlockedByConnection =
      connectionUnavailable && (field === 'modelId' || field === 'meteringOwnerId');
    const canOpen =
      editable &&
      !editor.busy &&
      !fieldBlockedByConnection &&
      options[field].length > 0;
    return <Row icon={<Icon size={17} />} title={title} detail={detail}
      end={label ?? (editor.value ? '请选择' : '待核')}
      onClick={canOpen ? () => setChoice({ field, selected: value[field] }) : undefined} />;
  }

  function apply() {
    if (!choice || !canApplyChoice) return;
    const next = { ...value, [choice.field]: choice.selected };
    if (choice.field === 'connectionId' && choice.selected !== value.connectionId) {
      const selected = data.connections.find((option) => option.id === choice.selected);
      if (!selected?.models.some((option) => option.id === next.modelId)) next.modelId = '';
      if (!selected?.meteringOwners.some((option) => option.id === next.meteringOwnerId)) next.meteringOwnerId = '';
    }
    if (
      (Object.keys(options) as Array<keyof ProfileModelDraft>).every((field) => next[field] === data.value[field]) &&
      (!editor.expectedRevision || editor.expectedRevision === data.revision)
    ) {
      editor.cancel();
    } else {
      editor.stage(next, data.revision);
    }
    setChoice(undefined);
  }

  const modalOptions: readonly ProfileOption[] =
    choice?.field === 'connectionId'
      ? data.connections.map((option) => {
          const status = resolveConnectionStatus(option, data, option.id);
          if (!isConnectionStatusUnavailable(status)) return option;
          const statusTag = status === 'offline' ? '离线不可用' : '当前不可用';
          const reason = option.unavailableReason ? ` · ${option.unavailableReason}` : '';
          return {
            id: option.id,
            label: `${option.label}（${statusTag}）`,
            description: `${option.description ? `${option.description} ` : ''}连接不可用时严禁静默改路或保存生效${reason}。`,
          };
        })
      : choice
        ? options[choice.field]
        : [];

  const usageSummary =
    data.usage.status === 'ready' ? summarizeUniqueUsage(data.usage.value, botId) : null;
  const configuredModelLabel =
    connection?.models.find((option) => option.id === value.modelId)?.label ??
    data.executionSnapshot?.configuredModelId ??
    (value.modelId || '未指定');
  const actualChannelRaw =
    data.executionSnapshot?.actualExecutionChannel ??
    usageSummary?.latestActualSnapshot?.actualExecutionChannel ??
    connection?.executionChannel;
  const actualModelSnapshotLabel =
    data.executionSnapshot?.actualModelVersion ??
    (usageSummary?.latestActualSnapshot
      ? `${usageSummary.latestActualSnapshot.actualModelVersion ?? usageSummary.latestActualSnapshot.model}（${usageSummary.latestActualSnapshot.modelRevision}）`
      : null);

  return (
    <div className={styles.columns}>
      <div>
        <Section
          title="新对话默认设置"
          action={
            connectionUnavailable ? (
              <Badge tone="amber">连接不可用 · 禁止静默改路</Badge>
            ) : (
              <Badge tone="muted">配置版本 {data.revision}</Badge>
            )
          }
        >
          {connectionUnavailable && (
            <p className={styles.error} role="alert">
              当前所选连接不可用（{connectionStatus}
              {connectionReason ? ` · ${connectionReason}` : ''}
              ），已禁用保存生效，系统严禁静默改路或回退其他连接。请显式切换至可用连接或等待恢复。
            </p>
          )}
          <List>{setting('modelId')}{setting('connectionId')}{setting('meteringOwnerId')}</List>
        </Section>
        <Section title="使用限制">
          <List>{setting('budgetId')}{setting('unavailablePolicyId')}</List>
          <p className={styles.helper}>更改默认设置仅作用于保存后的新对话，不会改动已有回答、历史快照或正在执行的工作。</p>
          {!editable && <p className={styles.helper}>当前为只读，无法保存模型默认设置。</p>}
          {silentFallbackBlocked && (
            <p className={styles.error} role="alert">
              不可用策略禁止静默改路，请明确选择「询问我」或「停止此轮」。
            </p>
          )}
          {editor.value && <>
            {!valid && !connectionUnavailable && !silentFallbackBlocked && (
              <p className={styles.note}>请为所选连接明确选择模型和计量归属，并检查使用限制。</p>
            )}
            <SaveBar dirty busy={editor.busy} valid={valid} cancel={editor.cancel} save={editor.save} />
          </>}
        </Section>
        <Info icon={<ShieldAlert size={16} />} title="配置模型与实际执行通道分离">
          <p>
            <strong>配置默认（仅新对话）：</strong>
            {configuredModelLabel} · {connection?.label ?? '未选择连接'}（{data.revision}）
          </p>
          <p>
            <strong>实际执行通道 / 快照：</strong>
            {formatExecutionChannelLabel(actualChannelRaw)}
            {actualModelSnapshotLabel ? ` · 锁定快照 ${actualModelSnapshotLabel}` : ''}
          </p>
          {data.executionSnapshot?.activeRunModelVersion && (
            <p>
              <strong>进行中运行快照（已锁定）：</strong>
              {data.executionSnapshot.activeRunModelVersion}
            </p>
          )}
          {data.executionSnapshot?.historicalModelVersion && (
            <p>
              <strong>历史运行快照（不可篡改）：</strong>
              {data.executionSnapshot.historicalModelVersion}
            </p>
          )}
        </Info>
      </div>
      <div>
        <Read data={data.usage} render={(usage) =>
          <Usage botId={botId} usage={usage} onDetails={() => setShowUsage(true)} />} />
      </div>
      {choice && <Modal title={fields[choice.field].title} onClose={() => setChoice(undefined)}>
        {choice.field === 'connectionId' && (
          <p className={styles.helper}>
            连接变更仅应用到保存后的新对话。请选择可用连接及适用的模型和计量归属；离线或不可用连接严禁静默改路或保存。
          </p>
        )}
        {modalConnectionUnavailable && (
          <p className={styles.error} role="alert">
            所选连接当前不可用（{selectedModalConnectionStatus}），严禁静默改路或保存生效，请选择可用连接或取消。
          </p>
        )}
        {modalPolicyBlocked && (
          <p className={styles.error} role="alert">
            禁止选择静默改路策略，请选择「询问我」或「停止此轮」。
          </p>
        )}
        <SubmitForm submit={apply}>
          <Choices selected={choice.selected} options={modalOptions}
            onChange={(selected) => setChoice({ ...choice, selected })} />
          <div className={styles.actions}>
            <button className={styles.button} type="button" onClick={() => setChoice(undefined)}>取消</button>
            <button className={styles.primary} type="submit" disabled={!canApplyChoice}>应用到草稿</button>
          </div>
        </SubmitForm>
      </Modal>}
      {showUsage && data.usage.status === 'ready' && <Modal title="调用明细" onClose={() => setShowUsage(false)}>
        <UsageDetails botId={botId} usage={data.usage.value} />
      </Modal>}
    </div>
  );
}

function number(value: number) {
  return value.toLocaleString('zh-CN');
}

function money(amountMinor: number, currency: string) {
  const formatter = new Intl.NumberFormat('zh-CN', { style: 'currency', currency });
  return formatter.format(amountMinor / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2));
}

function Usage({ botId, usage, onDetails }: {
  botId: string;
  usage: ProfileUsageWithRuntime;
  onDetails: () => void;
}) {
  const summary = summarizeUniqueUsage(usage, botId);
  const totals = [...summary.knownCostMinorByCurrency]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, value]) => money(value, currency))
    .join(' / ');
  const tokens =
    summary.knownInputCount || summary.knownOutputCount
      ? `${number(summary.inputTokens + summary.outputTokens)} Tokens`
      : '待核实';
  const pendingCount = summary.unknownCostRequestIds.length;
  const pendingPreview =
    summary.unknownCostRequestIds.length <= 3
      ? summary.unknownCostRequestIds.join('、')
      : `${summary.unknownCostRequestIds.slice(0, 3).join('、')} 等 ${pendingCount} 笔`;

  return (
    <Section title={usage.periodLabel}>
      <List empty="本期暂无调用">
        {summary.requests.length > 0 && <>
          <Row compact icon={<MessagesSquare size={17} />} title="对话" end={`${summary.conversationCount} 段`} />
          <Row icon={<Activity size={17} />} title="运行次数" detail="按唯一 requestId 去重统计，包括停止和重答。" end={`${summary.runCount} 次`} />
          <Row icon={<ChartNoAxesColumn size={17} />} title="已知用量"
            detail={`输入 ${summary.knownInputCount ? number(summary.inputTokens) : '待核实'} · 输出 ${summary.knownOutputCount ? number(summary.outputTokens) : '待核实'}`}
            end={tokens} />
          <Row icon={<ReceiptText size={17} />} title="已核费用"
            detail={pendingCount ? `另有 ${pendingCount} 笔待核。` : undefined}
            end={totals || '待核实'} onClick={onDetails} />
          {pendingCount > 0 && (
            <Row compact icon={<CircleHelp size={17} />} title="待核实费用"
              detail={`唯一请求 ${pendingPreview} 缺实计回执，绝不按配置下拉框填账。`}
              end={`${pendingCount} 笔待核实`} onClick={onDetails} />
          )}
        </>}
      </List>
      <button className={`${styles.button} ${styles.blockButton}`} onClick={onDetails}><ListIcon size={16} />查看调用明细</button>
    </Section>
  );
}

function UsageDetails({ botId, usage }: { botId: string; usage: ProfileUsageWithRuntime }) {
  const summary = summarizeUniqueUsage(usage, botId);
  return (
    <>
      <p className={styles.helper}>
        按唯一 requestId 严格去重对账；以下每条记录展示该次运行实际锁定的执行通道与模型版本快照，金额缺失项标示待核实，绝不按配置下拉框填账或二次记账。
      </p>
      <List empty="本期暂无调用">
        {summary.requests.length > 0 && summary.requests.map((request) => {
          const channelPart = request.actualExecutionChannel
            ? `实际通道 ${formatExecutionChannelLabel(request.actualExecutionChannel)} · `
            : '';
          const configuredPart =
            request.configuredModel && request.configuredModel !== request.model
              ? `配置 ${request.configuredModel} · `
              : '';
          return (
            <Row key={request.requestId} title={`${request.model} · ${request.modelRevision}`}
              detail={`${channelPart}${configuredPart}请求 ${request.requestId} · 运行 ${request.runId} · 对话 ${request.conversationId} · ${request.connection} · ${request.meteringOwner} · 输入 ${request.inputTokens ?? '待核实'} / 输出 ${request.outputTokens ?? '待核实'}`}
              end={request.cost.kind === 'verified' ? money(request.cost.amountMinor, request.cost.currency) : '费用待核实'} />
          );
        })}
      </List>
    </>
  );
}
