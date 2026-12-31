/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure runtime projection for left-nav indicators and H01 active background tasks.
 * Strictly `import type` for `@opcorbit/plane1-*` (0 runtime value imports).
 */
import type { NavConversationRunIndicator } from './host-contract';
import type {
  GetDecisionSourceResult, GetHomeResult, GetRunResult, Plane1CockpitClientState, Wb30RunState,
} from '@opcorbit/plane1-cockpit-runtime/client-types';

const ACTIVE_RUN_STATES: ReadonlySet<Wb30RunState> = new Set(['queued', 'running', 'waiting_input', 'stopping']);
const LEGACY_PENDING_STATES = new Set<string>(['read', 'answer_pending']);
const HOME_PENDING_STATES = new Set<string>(['pending', 'needs_evidence']);
const trimId = (value?: string | null): string => value?.trim() ?? '';

export interface RuntimeProjectionThread { readonly conversationId: string; readonly botId: string; readonly title: string; }

export interface RuntimeProjectionInput {
  readonly state: Pick<Plane1CockpitClientState, 'isTurnRunning' | 'activeRunId' | 'activeBotId' | 'activeSourceScope' | 'bots' | 'decisions'>;
  readonly threads?: readonly RuntimeProjectionThread[];
  readonly wb30Home?: Pick<GetHomeResult, 'decisions'> | null;
  readonly wb30Runs?: Readonly<Record<string, GetRunResult | undefined>>;
  readonly latestRunIdByConv?: Readonly<Record<string, string | undefined>>;
  readonly wb30DecisionSources?: Readonly<Record<string, GetDecisionSourceResult | undefined>>;
  readonly decisionConversationMap?: Readonly<Record<string, string | undefined>>;
  readonly resolveBotName?: (botId: string) => string;
}

export interface HomeBackgroundTask {
  readonly id: string;
  readonly title: string;
  readonly botId: string;
  readonly botName: string;
  readonly conversationId?: string;
  readonly runId?: string;
  readonly status: 'running' | 'waiting_input' | 'stopping' | 'waiting_human';
  readonly statusLabel: string;
}

export interface WorkbenchRuntimeProjection {
  readonly indicatorByConversationId: Readonly<Record<string, NavConversationRunIndicator>>;
  readonly activeTasks: readonly HomeBackgroundTask[];
}

function decisionConvId(
  id: string,
  map?: Readonly<Record<string, string | undefined>>,
  sources?: Readonly<Record<string, GetDecisionSourceResult | undefined>>,
): string | undefined {
  const direct = trimId(map?.[id]);
  if (direct) return direct;
  const src = sources?.[id];
  return src?.status === 'verified' ? trimId(src.originalSource.conversationId) || undefined : undefined;
}

export function projectWorkbenchRuntime(input: RuntimeProjectionInput): WorkbenchRuntimeProjection {
  const { state, threads = [], wb30Home, wb30Runs = {}, latestRunIdByConv = {}, wb30DecisionSources, decisionConversationMap, resolveBotName } = input;
  const botNameOf = (id: string) => resolveBotName?.(id) ?? state.bots.find((b) => trimId(b.id) === id)?.name ?? id;
  const titleByConv = new Map<string, string>();
  for (const t of threads) { const cid = trimId(t.conversationId); if (cid) titleByConv.set(cid, t.title); }
  const runsById = new Map<string, GetRunResult>();
  for (const r of Object.values(wb30Runs)) { const rid = trimId(r?.runId); if (r && rid && !runsById.has(rid)) runsById.set(rid, r); }
  const findRun = (rid: string) => wb30Runs[rid] ?? runsById.get(rid);
  const runningConvs = new Set<string>(), decisionConvs = new Set<string>();
  const seenRuns = new Set<string>(), seenConvs = new Set<string>(), seenBots = new Set<string>();
  const activeTasks: HomeBackgroundTask[] = [];

  for (const [runId, run] of runsById) {
    if (!ACTIVE_RUN_STATES.has(run.state)) continue;
    const convId = trimId(run.ref.conversationId), botId = trimId(run.ref.botId), botName = botId ? botNameOf(botId) : '当前任务';
    if (convId) { runningConvs.add(convId); seenConvs.add(convId); }
    seenRuns.add(runId); if (botId) seenBots.add(botId);
    activeTasks.push({
      id: `run:${runId}`, botId, botName, runId, ...(convId ? { conversationId: convId } : {}),
      title: (convId ? titleByConv.get(convId) : undefined) ?? run.steps.find((s) => s.status === 'running')?.title ?? `${botName} 正在执行`,
      status: run.state === 'waiting_input' ? 'waiting_input' : run.state === 'stopping' ? 'stopping' : 'running',
      statusLabel: run.state === 'queued' ? '排队中' : run.state === 'waiting_input' ? '等待补充' : run.state === 'stopping' ? '正在停止' : '运行中',
    });
  }
  const activeRunId = trimId(state.activeRunId);
  const latestPairs: Array<[string, string]> = [];
  for (const [rawConv, rawRun] of Object.entries(latestRunIdByConv)) {
    const convId = trimId(rawConv), runId = trimId(rawRun);
    if (!convId || !runId) continue;
    latestPairs.push([convId, runId]);
    const tracked = findRun(runId);
    if (tracked ? ACTIVE_RUN_STATES.has(tracked.state) : state.isTurnRunning && activeRunId === runId) runningConvs.add(convId);
  }
  const trackedActive = activeRunId ? findRun(activeRunId) : undefined;
  if (state.isTurnRunning && (!trackedActive || ACTIVE_RUN_STATES.has(trackedActive.state))) {
    const convId = trimId(state.activeSourceScope?.conversationId) || (activeRunId ? latestPairs.find(([, r]) => r === activeRunId)?.[0] ?? '' : '');
    if (convId) runningConvs.add(convId);
    const botId = trimId(state.activeSourceScope?.botId) || trimId(state.activeBotId);
    const dup = (activeRunId !== '' && seenRuns.has(activeRunId)) || (convId !== '' && seenConvs.has(convId)) || (!activeRunId && !convId && botId !== '' && seenBots.has(botId));
    if (!dup && (botId || convId || activeRunId)) {
      const botName = botId ? botNameOf(botId) : '当前任务';
      if (botId) seenBots.add(botId); if (convId) seenConvs.add(convId); if (activeRunId) seenRuns.add(activeRunId);
      activeTasks.push({
        id: activeRunId ? `run:${activeRunId}` : `turn:${convId || botId}`, botId, botName,
        ...(convId ? { conversationId: convId } : {}), ...(activeRunId ? { runId: activeRunId } : {}),
        title: (convId ? titleByConv.get(convId) : undefined) ?? `${botName} 正在执行`, status: 'running', statusLabel: '运行中',
      });
    }
  }
  for (const bot of state.bots) {
    const botId = trimId(bot.id);
    if (!botId || (bot.status !== 'running' && bot.status !== 'waiting_human') || seenBots.has(botId)) continue;
    seenBots.add(botId);
    const botName = botNameOf(botId);
    activeTasks.push({
      id: `bot:${botId}`, botId, botName, status: bot.status,
      title: bot.status === 'waiting_human' ? `${botName} 等待确认` : `${botName} 正在执行`,
      statusLabel: bot.status === 'waiting_human' ? '待决定' : '运行中',
    });
  }
  // Dual-enum strict pending decision reconciliation (P1-02): never broadcast by botId.
  const homeDecisions = wb30Home?.decisions ?? [];
  const wb30DecisionById = new Map(homeDecisions.map((item) => [item.decisionId, item]));
  const legacyDecisionById = new Map(state.decisions.map((card) => [card.id, card]));
  for (const card of state.decisions) {
    if (wb30DecisionById.has(card.id) || !LEGACY_PENDING_STATES.has(card.state)) continue;
    const convId = decisionConvId(card.id, decisionConversationMap, wb30DecisionSources);
    if (convId) decisionConvs.add(convId);
  }
  for (const item of homeDecisions) {
    if (item.deferred || !HOME_PENDING_STATES.has(item.state)) continue;
    const legacy = legacyDecisionById.get(item.decisionId);
    if (legacy && !LEGACY_PENDING_STATES.has(legacy.state)) continue;
    const convId = decisionConvId(item.decisionId, decisionConversationMap, wb30DecisionSources);
    if (convId) decisionConvs.add(convId);
  }
  const allConvs = new Set([...titleByConv.keys(), ...latestPairs.map(([c]) => c), ...runningConvs, ...decisionConvs]);
  const indicatorByConversationId: Record<string, NavConversationRunIndicator> = {};
  for (const convId of allConvs) {
    indicatorByConversationId[convId] = runningConvs.has(convId) ? 'running' : decisionConvs.has(convId) ? 'needs_decision' : 'idle';
  }
  return { indicatorByConversationId, activeTasks };
}

export function getConversationRunIndicator(projection: WorkbenchRuntimeProjection, conversationId: string): NavConversationRunIndicator {
  const key = trimId(conversationId);
  return key && Object.hasOwn(projection.indicatorByConversationId, key) ? projection.indicatorByConversationId[key]! : 'idle';
}
