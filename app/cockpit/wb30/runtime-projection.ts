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

export interface RuntimeProjectionThread {
  readonly conversationId: string;
  readonly botId: string;
  readonly title: string;
}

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
  const direct = map?.[id]?.trim();
  if (direct) return direct;
  const src = sources?.[id];
  return src?.status === 'verified' ? src.originalSource.conversationId.trim() || undefined : undefined;
}

export function projectWorkbenchRuntime(input: RuntimeProjectionInput): WorkbenchRuntimeProjection {
  const { state, threads = [], wb30Home, wb30Runs = {}, latestRunIdByConv = {}, wb30DecisionSources, decisionConversationMap, resolveBotName } = input;
  const botNameOf = (id: string) => resolveBotName?.(id) ?? state.bots.find((b) => b.id === id)?.name ?? id;
  const titleByConv = new Map(threads.map((t) => [t.conversationId, t.title]));
  const runningConvs = new Set<string>(), decisionConvs = new Set<string>();
  const seenRuns = new Set<string>(), seenConvs = new Set<string>(), seenBots = new Set<string>();
  const activeTasks: HomeBackgroundTask[] = [];

  for (const run of Object.values(wb30Runs)) {
    if (!run || !ACTIVE_RUN_STATES.has(run.state)) continue;
    const convId = run.ref.conversationId.trim(), botName = botNameOf(run.ref.botId);
    if (convId) { runningConvs.add(convId); seenConvs.add(convId); }
    seenRuns.add(run.runId);
    if (run.ref.botId) seenBots.add(run.ref.botId);
    activeTasks.push({
      id: `run:${run.runId}`, botId: run.ref.botId, botName, runId: run.runId,
      ...(convId ? { conversationId: convId } : {}),
      title: (convId ? titleByConv.get(convId) : undefined) ?? run.steps.find((s) => s.status === 'running')?.title ?? `${botName} 正在执行`,
      status: run.state === 'waiting_input' ? 'waiting_input' : run.state === 'stopping' ? 'stopping' : 'running',
      statusLabel: run.state === 'queued' ? '排队中' : run.state === 'waiting_input' ? '等待补充' : run.state === 'stopping' ? '正在停止' : '运行中',
    });
  }
  for (const [convId, runId] of Object.entries(latestRunIdByConv)) {
    if (!runId) continue;
    const tracked = wb30Runs[runId];
    if ((tracked && ACTIVE_RUN_STATES.has(tracked.state)) || (state.isTurnRunning && state.activeRunId === runId)) runningConvs.add(convId);
  }
  if (state.isTurnRunning) {
    const convId = state.activeSourceScope?.conversationId?.trim() ||
      (state.activeRunId ? Object.entries(latestRunIdByConv).find(([, r]) => r === state.activeRunId)?.[0] : undefined);
    if (convId) runningConvs.add(convId);
    const botId = state.activeSourceScope?.botId ?? state.activeBotId ?? '';
    if (!((state.activeRunId && seenRuns.has(state.activeRunId)) || (convId !== undefined && seenConvs.has(convId))) && (botId || convId || state.activeRunId)) {
      const botName = botId ? botNameOf(botId) : '当前任务';
      if (botId) seenBots.add(botId);
      if (convId) seenConvs.add(convId);
      activeTasks.push({
        id: state.activeRunId ? `run:${state.activeRunId}` : `turn:${convId ?? botId}`, botId, botName,
        ...(convId ? { conversationId: convId } : {}), ...(state.activeRunId ? { runId: state.activeRunId } : {}),
        title: (convId ? titleByConv.get(convId) : undefined) ?? `${botName} 正在执行`, status: 'running', statusLabel: '运行中',
      });
    }
  }
  for (const bot of state.bots) {
    if ((bot.status !== 'running' && bot.status !== 'waiting_human') || seenBots.has(bot.id)) continue;
    const botName = botNameOf(bot.id);
    activeTasks.push({
      id: `bot:${bot.id}`, botId: bot.id, botName, status: bot.status,
      title: bot.status === 'waiting_human' ? `${botName} 等待确认` : `${botName} 正在执行`,
      statusLabel: bot.status === 'waiting_human' ? '待决定' : '运行中',
    });
  }
  // Dual-enum strict pending decision mapping (P1-02): never broadcast by botId.
  for (const card of state.decisions) {
    if (card.state !== 'read' && card.state !== 'answer_pending') continue;
    const convId = decisionConvId(card.id, decisionConversationMap, wb30DecisionSources);
    if (convId) decisionConvs.add(convId);
  }
  for (const item of wb30Home?.decisions ?? []) {
    if (item.deferred || (item.state !== 'pending' && item.state !== 'needs_evidence')) continue;
    const convId = decisionConvId(item.decisionId, decisionConversationMap, wb30DecisionSources);
    if (convId) decisionConvs.add(convId);
  }
  const allConvs = new Set([...threads.map((t) => t.conversationId), ...Object.keys(latestRunIdByConv), ...runningConvs, ...decisionConvs]);
  const indicatorByConversationId: Record<string, NavConversationRunIndicator> = {};
  for (const convId of allConvs) {
    indicatorByConversationId[convId] = runningConvs.has(convId) ? 'running' : decisionConvs.has(convId) ? 'needs_decision' : 'idle';
  }
  return { indicatorByConversationId, activeTasks };
}

export function getConversationRunIndicator(projection: WorkbenchRuntimeProjection, conversationId: string): NavConversationRunIndicator {
  return projection.indicatorByConversationId[conversationId] ?? 'idle';
}
