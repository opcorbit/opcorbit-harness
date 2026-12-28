import type {
  AgentAuthorizationStatus,
  AgentExecutionReadiness,
  BotInstanceAggregate,
  BotTemplateCatalogEntry,
  ConnectedCapabilityChannel,
} from '@/domain/agents';
import type { ExecutionMode } from '@contracts/identity';
import type { BadgeTone } from '@/ui/harness';

export interface AdminInitialData {
  tenantId: string;
  tenantDisplayName: string;
  actorId: string;
  allowedProjects: Array<{ projectId: string; label: string }>;
  bots: BotInstanceAggregate[];
  templates: BotTemplateCatalogEntry[];
  channels: ConnectedCapabilityChannel[];
}

export interface LabelMeta {
  label: string;
  tone: BadgeTone;
}

export const LIFECYCLE_LABELS: Record<
  BotInstanceAggregate['bot']['lifecycleStatus'],
  LabelMeta
> = {
  draft: { label: '配置草稿', tone: 'info' },
  active: { label: '已启用', tone: 'good' },
  paused: { label: '已暂停', tone: 'warn' },
  deactivated: { label: '已停用留档', tone: 'bad' },
};

export const AUTH_STATUS_LABELS: Record<AgentAuthorizationStatus, LabelMeta> = {
  unauthorized: { label: '未授权', tone: 'warn' },
  pending_reauthorization: { label: '待重新授权', tone: 'warn' },
  authorized: { label: '已显式授权', tone: 'good' },
};

export const READINESS_LABELS: Record<AgentExecutionReadiness, LabelMeta> = {
  not_ready: { label: '未就绪', tone: 'neutral' },
  needs_authorization: { label: '待完成授权', tone: 'warn' },
  needs_channel_config: { label: '待配置运行路径', tone: 'warn' },
  ready_internal_only: { label: '就绪（仅限内部自用）', tone: 'info' },
  ready_controlled_production: { label: '就绪（正式受控路径）', tone: 'good' },
  blocked_paused_or_deactivated: { label: '已阻断新运行', tone: 'bad' },
  blocked_by_policy: { label: '策略阻断待核验', tone: 'bad' },
};

export const EXECUTION_MODE_LABELS: Record<ExecutionMode, string> = {
  byos_internal_self_use: '内部自用订阅路径',
  byok: '企业自有密钥路径',
  n1x_vllm: '内网私有算力路径',
};

export const CHANNEL_STATUS_LABELS: Record<
  ConnectedCapabilityChannel['connectionStatus'],
  LabelMeta
> = {
  connected: { label: '已连接（须显式确认）', tone: 'good' },
  ready_to_configure: { label: '待手动配置（禁止自动连接）', tone: 'info' },
  unavailable: { label: '当前不可用（不自动回落）', tone: 'bad' },
};

export const TEMPLATE_CATEGORY_LABELS: Record<
  BotTemplateCatalogEntry['category'],
  string
> = {
  opportunity_verify: '商机查证',
  deliverable_draft: '品牌交付起草',
  workboard_planner: '工作项规划',
  daily_check: '日常核对',
  general_assistant: '通用日常办公',
};

export function summarizeAdminStats(bots: readonly BotInstanceAggregate[]) {
  let activeAuthorized = 0;
  let pendingAuth = 0;
  let pausedOrDeactivated = 0;

  for (const item of bots) {
    if (
      item.bot.lifecycleStatus === 'paused' ||
      item.bot.lifecycleStatus === 'deactivated'
    ) {
      pausedOrDeactivated += 1;
    } else if (item.stateSeparation.authorizationStatus === 'authorized') {
      activeAuthorized += 1;
    } else {
      pendingAuth += 1;
    }
  }

  return {
    totalBots: bots.length,
    activeAuthorized,
    pendingAuth,
    pausedOrDeactivated,
  };
}

export function shortDigest(sha256: string): string {
  return sha256.slice(0, 12);
}

export function formatIsoShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().replace('T', ' ').slice(0, 16);
}
