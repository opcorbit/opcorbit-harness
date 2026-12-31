import type {
  BotDirectoryBot,
  BotDirectoryBotRef,
  BotDirectoryCounts,
  BotDirectoryFailure,
  BotDirectoryLifecycle,
  BotDirectoryRuntime,
} from './types';

const VALID_LIFECYCLES: ReadonlySet<string> = new Set<BotDirectoryLifecycle>([
  'active',
  'draft',
  'paused',
  'deactivated',
  'unknown',
]);

const VALID_RUNTIMES: ReadonlySet<string> = new Set<BotDirectoryRuntime>([
  'idle',
  'running',
  'waiting_human',
  'offline',
  'error',
  'blocked',
  'unknown',
]);

const STARTABLE_RUNTIMES: ReadonlySet<BotDirectoryRuntime> = new Set<BotDirectoryRuntime>([
  'idle',
  'running',
  'waiting_human',
]);

export function normalizeDirectoryLifecycle(raw: unknown): BotDirectoryLifecycle {
  if (typeof raw === 'string' && VALID_LIFECYCLES.has(raw)) {
    return raw as BotDirectoryLifecycle;
  }
  return 'unknown';
}

export function normalizeDirectoryRuntime(raw: unknown): BotDirectoryRuntime | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === 'string' && VALID_RUNTIMES.has(raw)) {
    return raw as BotDirectoryRuntime;
  }
  return 'unknown';
}

export interface ResolvedBotDirectoryState {
  readonly lifecycle: BotDirectoryLifecycle;
  readonly runtime: BotDirectoryRuntime | undefined;
  readonly canStart: boolean;
  readonly canEdit: boolean;
  readonly canPause: boolean;
  readonly canResume: boolean;
  readonly canCopy: boolean;
  readonly unavailableReason: string | null;
}

/**
 * F4 state separation resolver:
 * - Unrecognized lifecycle/runtime maps to `'unknown'` (never `'active'`/`'idle'`).
 * - `active` + `offline | blocked | error | unknown` stays `lifecycle === 'active'` with `canStart === false`.
 * - `unknown` lifecycle fails closed on all 5 capabilities.
 */
export function resolveBotDirectoryState(bot: BotDirectoryBot): ResolvedBotDirectoryState {
  const lifecycle =
    bot.lifecycle !== undefined
      ? normalizeDirectoryLifecycle(bot.lifecycle)
      : normalizeDirectoryLifecycle(bot.status);
  const runtime = normalizeDirectoryRuntime(bot.runtime);
  const runtimeAllowsStart = runtime === undefined || STARTABLE_RUNTIMES.has(runtime);

  const explicitCaps = bot.capabilities;
  const rawCanStart = explicitCaps ? explicitCaps.canStart : Boolean(bot.canChat);
  const rawCanEdit = explicitCaps ? explicitCaps.canEdit : Boolean(bot.canEdit);
  const rawCanPause = explicitCaps ? explicitCaps.canPause : Boolean(bot.canPause);
  const rawCanResume = explicitCaps ? explicitCaps.canResume : Boolean(bot.canResume);
  const rawCanCopy = explicitCaps ? explicitCaps.canCopy : Boolean(bot.canCopy);

  const canStart = lifecycle === 'active' && runtimeAllowsStart && rawCanStart;
  const canEdit = lifecycle !== 'deactivated' && lifecycle !== 'unknown' && rawCanEdit;
  const canPause = lifecycle === 'active' && rawCanPause;
  const canResume = lifecycle === 'paused' && rawCanResume;
  const canCopy = lifecycle !== 'unknown' && rawCanCopy;

  const explicitReason = explicitCaps?.unavailableReason ?? bot.unavailableReason;
  let unavailableReason: string | null =
    typeof explicitReason === 'string' && explicitReason.trim().length > 0
      ? explicitReason.trim()
      : null;

  if (unavailableReason === null) {
    if (lifecycle === 'unknown') {
      unavailableReason = 'lifecycle_unknown_pending_verification';
    } else if (lifecycle === 'draft') {
      unavailableReason = 'lifecycle_draft_requires_authorization';
    } else if (lifecycle === 'paused') {
      unavailableReason = 'lifecycle_paused';
    } else if (lifecycle === 'deactivated') {
      unavailableReason = 'lifecycle_deactivated';
    } else if (runtime === 'offline') {
      unavailableReason = 'runtime_offline';
    } else if (runtime === 'blocked') {
      unavailableReason = 'runtime_blocked';
    } else if (runtime === 'error') {
      unavailableReason = 'runtime_error';
    } else if (runtime === 'unknown') {
      unavailableReason = 'runtime_unknown_pending_verification';
    }
  }

  return {
    lifecycle,
    runtime,
    canStart,
    canEdit,
    canPause,
    canResume,
    canCopy,
    unavailableReason,
  };
}

export function computeDirectoryCounts(bots: readonly BotDirectoryBot[]): BotDirectoryCounts {
  let active = 0;
  let draft = 0;
  let paused = 0;
  let deactivated = 0;
  let unknown = 0;
  let startable = 0;

  for (const bot of bots) {
    const resolved = resolveBotDirectoryState(bot);
    switch (resolved.lifecycle) {
      case 'active':
        active += 1;
        break;
      case 'draft':
        draft += 1;
        break;
      case 'paused':
        paused += 1;
        break;
      case 'deactivated':
        deactivated += 1;
        break;
      case 'unknown':
        unknown += 1;
        break;
    }
    if (resolved.canStart) {
      startable += 1;
    }
  }

  return { active, draft, paused, deactivated, unknown, startable };
}

export function formatBotStatusBadge(
  lifecycle: BotDirectoryLifecycle,
  runtime: BotDirectoryRuntime | undefined,
): string {
  switch (lifecycle) {
    case 'draft':
      return '配置草稿';
    case 'paused':
      return '已暂停';
    case 'deactivated':
      return '已停用留档';
    case 'unknown':
      return '状态待核';
    case 'active':
      switch (runtime) {
        case 'offline':
          return '已启用 · 离线暂不可用';
        case 'blocked':
          return '已启用 · 运行受阻';
        case 'error':
          return '已启用 · 运行异常';
        case 'unknown':
          return '已启用 · 运行态待核';
        case 'running':
          return '运行中';
        case 'waiting_human':
          return '等待确认';
        case 'idle':
        case undefined:
          return '';
      }
  }
}

export function formatUnavailableReason(reason: string | null | undefined): string {
  switch (reason) {
    case 'runtime_offline':
      return '已启用但运行态离线，暂不可发起新对话';
    case 'runtime_blocked':
      return '已启用但运行态受阻，暂不可发起新对话';
    case 'runtime_error':
      return '已启用但运行态异常，暂不可发起新对话';
    case 'runtime_unknown_pending_verification':
      return '已启用但运行态待核，暂不可发起新对话';
    case 'lifecycle_unknown_pending_verification':
      return 'Bot 状态待核，请核验后再操作';
    case 'lifecycle_draft_requires_authorization':
      return '配置草稿需显式授权启用后才可发起对话';
    case 'lifecycle_paused':
      return '该 Bot 已停用，需恢复启用后才能发起对话';
    case 'lifecycle_deactivated':
      return '该 Bot 已停用留档，不可发起新对话';
    case 'read_only_role':
      return '当前为只读权限，不可发起新对话';
    case 'actor_not_authorized':
      return '授权不足，不可发起新对话';
    default:
      return reason && reason.trim().length > 0
        ? reason
        : '当前 Bot 无可用的对话权限或入口';
  }
}

export function botObjectKey(
  ref: Pick<BotDirectoryBotRef, 'botId' | 'projectId' | 'space'>,
): string {
  const spacePart = ref.space
    ? ref.space.kind === 'personal'
      ? 'personal'
      : `project:${ref.space.projectId}`
    : ref.projectId !== undefined
      ? `project:${ref.projectId}`
      : 'default';
  return `${spacePart}::${ref.botId}`;
}

export function botRef(bot: BotDirectoryBot): BotDirectoryBotRef {
  const { botId, projectId, revision, policyEpoch, botRevision, space } = bot;
  return {
    botId,
    projectId,
    revision,
    policyEpoch,
    ...(botRevision !== undefined ? { botRevision } : {}),
    ...(space !== undefined ? { space } : {}),
  };
}

export function normalizeSearch(text: string) {
  return text.normalize('NFKC').trim().toLowerCase();
}

function canonicalName(name: string) {
  return normalizeSearch(name.replace(/[\u200B-\u200D\uFEFF]/g, '')).replace(/\s+/g, ' ');
}

export function nameExists(bots: readonly BotDirectoryBot[], name: string) {
  const canonical = canonicalName(name);
  return Boolean(canonical) && bots.some((bot) => canonicalName(bot.name) === canonical);
}

export function matchesReadback(bot: BotDirectoryBot, projectId: string | undefined, name: string) {
  return (
    Boolean(bot.botId) &&
    bot.projectId === projectId &&
    bot.name === name &&
    resolveBotDirectoryState(bot).lifecycle === 'draft'
  );
}

export function failureText(code: BotDirectoryFailure['code'], action: string) {
  switch (code) {
    case 'forbidden': return '授权不足或对象已不可访问。';
    case 'duplicate_name': return '名称冲突，已有同名 Bot。请换一个名称。';
    case 'conflict': return '对象版本已变更，请刷新目录后重试。';
    case 'unavailable': return '部分接入 · 当前服务暂不支持此操作。';
    case 'unverified': return '操作结果未确认。请先刷新目录核对，再决定是否重试。';
    case 'failed': return `${action}失败，请重试。`;
  }
}

export function newOperationId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return `wb30_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
