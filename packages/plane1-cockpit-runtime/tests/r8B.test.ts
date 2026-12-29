/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { HttpCockpitAdapter } from '../src/http-cockpit-adapter.ts';
import type {
  Plane1BrowserPreviewResponse,
  Plane1ClientBotsResponse,
  Plane1ClientDecisionsResponse,
  Plane1ClientQuotaResponse,
  Plane1CockpitClientState,
  Plane1DiffResponse,
  Plane1MessagesResponse,
  Plane1WorktreesResponse,
} from '../src/client-types.ts';

const timestamp = '2026-12-29T00:00:00.000Z';
const bot1 = 'Bot 1/研发';
const bot2 = 'Bot 2/运营';
const tree1 = 'feature/alpha';
const tree2 = 'fix/beta';
const messagesPath = (id: string) => `/messages?botId=${encodeURIComponent(id)}`;
const diffPath = (id: string) => `/diff?worktreeId=${encodeURIComponent(id)}`;
const previewPath = '/browser-ops/cockpit-browser-main/preview';

type Snapshot = 'empty' | 'seed' | 'earlier' | 'later';
const revision = { empty: 0, seed: 1, earlier: 2, later: 3 } satisfies Record<Snapshot, number>;

function chat(botId: string, snapshot: Snapshot): Plane1MessagesResponse {
  const version = revision[snapshot];
  return {
    ok: true,
    botId,
    messages: snapshot === 'empty' ? [] : [{
      id: 'thread-message',
      role: snapshot === 'earlier' ? 'user' : 'assistant',
      senderName: botId,
      content: `${botId} 记录版本 ${version}`,
      timestamp,
    }],
    sessions: snapshot === 'empty' ? [] : [{
      id: 'thread-session',
      botId,
      title: `第 ${version} 次协作`,
      updatedAt: timestamp,
      status: snapshot === 'earlier' ? 'archived' : 'active',
    }],
  };
}

function diff(worktreeId: string, snapshot: Snapshot): Plane1DiffResponse {
  const number = revision[snapshot];
  const filePath = `${worktreeId}/handler.ts`;
  return {
    ok: true,
    worktreeId,
    files: snapshot === 'empty' ? [] : [{
      filePath,
      status: 'modified',
      additions: number,
      deletions: 1,
      hunks: [{
        header: `@@ -1 +1,${number} @@`,
        lines: [{
          type: 'add',
          oldLineNumber: null,
          newLineNumber: number,
          content: `return ${number};`,
        }],
      }],
    }],
    annotations: snapshot === 'empty' ? [] : [{
      id: 'review-comment',
      filePath,
      side: 'new',
      lineNumber: number,
      comment: `请复查第 ${number} 行`,
      createdAt: timestamp,
    }],
  };
}

function quota(snapshot: Snapshot): Plane1ClientQuotaResponse {
  const active = snapshot === 'earlier';
  return {
    ok: true,
    buckets: snapshot === 'empty' ? [] : [{
      channel: 'codex',
      label: 'Codex',
      usedPercent: 31 * revision[snapshot],
      status: snapshot === 'later' ? 'red' : 'green',
    }],
    singleActiveOwnership: {
      active,
      ownerBotId: active ? bot1 : null,
      ownerBotName: active ? '研发' : null,
      runId: active ? 'running-turn' : null,
    },
  };
}

function decisions(botId: string, snapshot: Snapshot): Plane1ClientDecisionsResponse {
  return {
    ok: true,
    controlEpoch: 1,
    policyEpoch: 1,
    decisions: snapshot === 'empty' ? [] : [{
      id: 'change-approval',
      botId,
      botName: botId,
      title: '发布审批',
      summary: `版本 ${revision[snapshot]} 的审批依据`,
      state: snapshot === 'earlier' ? 'pending_verify' : snapshot === 'later' ? 'revoked' : 'read',
      riskLevel: 'high',
      mode: 'single',
      options: [{ id: 'hold', label: '暂缓' }],
      version: revision[snapshot],
      createdAt: timestamp,
    }],
  };
}

function bots(snapshot: Snapshot): Plane1ClientBotsResponse {
  return {
    ok: true,
    bots: [bot1, bot2].map((id) => ({
      id, name: id, status: 'idle', pendingNeedsYouCount: revision[snapshot],
    })),
    engines: [{
      id: 'codex', label: 'Codex', available: true,
      models: [{ id: 'synthetic-model', label: 'Synthetic Model', efforts: ['high', 'low'] }],
    }],
    defaultEngineSelection: { engine: 'codex', model: 'synthetic-model', effort: 'high' },
  };
}

const trees: Plane1WorktreesResponse = {
  ok: true,
  worktrees: [tree1, tree2].map((id) => ({
    id, repoId: 'repo', repoName: 'Synthetic', branch: id, pathLabel: id, dirtyFilesCount: 1,
  })),
  repos: [],
};

const preview: Plane1BrowserPreviewResponse = {
  ok: true,
  sessionId: 'cockpit-browser-main',
  browserOps: { currentUrl: null, status: 'idle', actionTrace: [], pageTitle: '初始工作台' },
};

type Reply = 'success' | 'http' | 'transport' | 'json';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function harness(snapshot: Snapshot = 'seed', withInitialIds = true) {
  const requests: string[] = [];
  const held = new Map<string, ReturnType<typeof deferred<Response>>[]>();

  function hold(path: string) {
    const response = deferred<Response>();
    const queue = held.get(path) ?? [];
    queue.push(response);
    held.set(path, queue);
    const reached = deferred<void>();
    reachedByResponse.set(response, reached);
    return {
      reached: reached.promise,
      respond(body: unknown, outcome: Reply = 'success') {
        if (outcome === 'transport') response.reject(new Error('synthetic transport failure'));
        else if (outcome === 'json') response.resolve(new Response('{broken'));
        else if (outcome === 'http') {
          response.resolve(Response.json({ ok: false, message: 'synthetic HTTP failure' }, { status: 503 }));
        } else response.resolve(Response.json(body));
      },
      send(responseValue: Response) { response.resolve(responseValue); },
    };
  }

  const reachedByResponse = new Map<
    ReturnType<typeof deferred<Response>>, ReturnType<typeof deferred<void>>
  >();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== 'https://cockpit.invalid' || !url.pathname.startsWith('/api/plane1/')) {
      throw new Error(`Unexpected synthetic origin or prefix: ${url}`);
    }
    const route = url.pathname.slice('/api/plane1'.length);
    const path = `${init?.method === 'POST' ? 'POST ' : ''}${route}${url.search}`;
    requests.push(path);
    const pending = held.get(path)?.shift();
    if (pending) {
      reachedByResponse.get(pending)?.resolve();
      return pending.promise;
    }
    switch (route) {
      case '/health': return Response.json({ ok: true, executionMode: 'byok' });
      case '/bots': return Response.json(bots(snapshot));
      case '/quota': return Response.json(quota(snapshot));
      case '/worktrees': return Response.json(trees);
      case '/decisions': return Response.json(decisions(bot1, snapshot));
      case '/messages': return Response.json(chat(url.searchParams.get('botId') ?? '', snapshot));
      case '/diff': return Response.json(diff(url.searchParams.get('worktreeId') ?? '', snapshot));
      case previewPath: return Response.json(preview);
      default: throw new Error(`Unexpected synthetic request: ${path}`);
    }
  };

  return {
    adapter: new HttpCockpitAdapter({
      baseUrl: 'https://cockpit.invalid',
      sessionToken: 'synthetic-header',
      initialBotId: withInitialIds ? bot1 : null,
      initialWorktreeId: withInitialIds ? tree1 : null,
      fetchImpl,
    }),
    hold,
    requests,
  };
}

const outcomeOf = (action: Promise<unknown>) => action.then(
  () => 'fulfilled' as const,
  () => 'rejected' as const,
);

function chatView(state: Plane1CockpitClientState) {
  return [state.activeBotId, state.messages, state.sessions];
}

function diffView(state: Plane1CockpitClientState) {
  return [state.activeWorktreeId, state.diffFiles, state.diffAnnotations];
}

describe('R8B original normal controls', () => {
  it('hydrates defaults and renders ordinary sequential selections and explicit refreshes', async () => {
    const { adapter, hold, requests } = harness('seed', false);
    const state = await adapter.hydrateAll();
    expect(chatView(state)).toEqual([bot1, chat(bot1, 'seed').messages, chat(bot1, 'seed').sessions]);
    expect(diffView(state)).toEqual([tree1, diff(tree1, 'seed').files, diff(tree1, 'seed').annotations]);
    expect(state).toMatchObject({
      executionMode: 'byok',
      bots: bots('seed').bots,
      engines: bots('seed').engines,
      engineSelection: bots('seed').defaultEngineSelection,
      worktrees: trees.worktrees,
      browserOps: preview.browserOps,
      quotas: quota('seed').buckets,
      singleActiveOwnership: quota('seed').singleActiveOwnership,
      decisions: decisions(bot1, 'seed').decisions,
    });

    const card = hold('/decisions');
    const selection = adapter.onSelectBot(bot2);
    card.respond(decisions(bot2, 'later'));
    await selection;
    await adapter.onSelectWorktree(tree2);
    expect(chatView(adapter.getState())).toEqual([bot2, chat(bot2, 'seed').messages, chat(bot2, 'seed').sessions]);
    expect(diffView(adapter.getState())).toEqual([tree2, diff(tree2, 'seed').files, diff(tree2, 'seed').annotations]);
    expect(adapter.getState().decisions).toEqual(decisions(bot2, 'later').decisions);

    const refreshedQuota = hold('/quota?refresh=1');
    const quotaRefresh = adapter.refreshQuota();
    refreshedQuota.respond(quota('earlier'));
    await quotaRefresh;
    const refreshedCards = hold('/decisions');
    const refreshedBots = hold('/bots');
    const cardsRefresh = adapter.refreshDecisions();
    refreshedCards.respond(decisions(bot2, 'seed'));
    refreshedBots.respond(bots('later'));
    await cardsRefresh;
    expect(adapter.getState()).toMatchObject({
      quotas: quota('earlier').buckets,
      singleActiveOwnership: quota('earlier').singleActiveOwnership,
      decisions: decisions(bot2, 'seed').decisions,
      bots: bots('later').bots,
    });
    expect(requests).toContain(messagesPath(bot2));
    expect(requests).toContain(diffPath(tree2));
  });

  it('keeps the same-target snapshot on HTTP errors and rejects current transport errors', async () => {
    const { adapter, hold } = harness();
    await adapter.hydrateAll();
    const seed = adapter.getState();
    const read = hold(diffPath(tree1));
    const fetching = adapter.refreshDiff();
    read.respond(null, 'http');
    await fetching;
    expect(diffView(adapter.getState())).toEqual(diffView(seed));

    const broken = hold('/quota?refresh=1');
    const refreshing = adapter.refreshQuota();
    broken.respond(null, 'transport');
    await expect(refreshing).rejects.toThrow('synthetic transport failure');
    expect(adapter.getState().quotas).toEqual(seed.quotas);
  });

  it('loads persisted messages and quota when a turn completes in its selected Bot', async () => {
    const { adapter, hold } = harness();
    await adapter.hydrateAll();
    const turn = hold('POST /turns');
    const persisted = hold(messagesPath(bot1));
    const quotaAfterTurn = hold('/quota?refresh=1');
    const sending = adapter.onSendMessage({ text: '运行合成任务', attachments: [], mentions: [] });
    expect(adapter.getState().isTurnRunning).toBe(true);
    turn.send(new Response('event: turn_started\ndata: {"runId":"scripted-turn"}\n\n'));
    await Promise.all([persisted.reached, quotaAfterTurn.reached]);
    persisted.respond(chat(bot1, 'later'));
    quotaAfterTurn.respond(quota('later'));
    await sending;
    expect(chatView(adapter.getState())).toEqual([bot1, chat(bot1, 'later').messages, chat(bot1, 'later').sessions]);
    expect(adapter.getState()).toMatchObject({ isTurnRunning: false, activeRunId: null, quotas: quota('later').buckets });
  });
  it('can load the default Bot during a pending badge refresh on first hydration', async () => {
    const { adapter, hold } = harness('seed', false);
    const bootstrapCatalog = hold('/bots');
    const hydrating = adapter.hydrateAll();
    const newerBadges = hold('/bots');
    const refreshing = adapter.refreshDecisions();
    bootstrapCatalog.respond(bots('seed'));
    await hydrating;
    const duringRefresh = chatView(adapter.getState());
    newerBadges.respond(bots('later'));
    await refreshing;
    expect(duringRefresh).toEqual([bot1, chat(bot1, 'seed').messages, chat(bot1, 'seed').sessions]);
    expect(adapter.getState().bots).toEqual(bots('later').bots);
  });

  it('refreshes annotations and selects a newly created Worktree on the ordinary path', async () => {
    const { adapter, hold } = harness();
    await adapter.hydrateAll();
    const comment = hold('POST /diff/comments');
    const updated = hold(diffPath(tree1));
    const posting = adapter.onSendDiffAnnotations([...diff(tree1, 'seed').annotations]);
    comment.respond({ ok: true });
    updated.respond(diff(tree1, 'later'));
    await posting;
    expect(adapter.getState().diffAnnotations).toEqual(diff(tree1, 'later').annotations);

    const newTree = 'release/new';
    const create = hold('POST /worktrees');
    const list = hold('/worktrees');
    const newDiff = hold(diffPath(newTree));
    const creating = adapter.onCreateWorktreeSession('repo');
    create.respond({ ok: true, worktree: { id: newTree } });
    list.respond({ ...trees, worktrees: [...trees.worktrees, {
      id: newTree, name: 'Release', repoId: 'repo', repoName: 'Synthetic',
      branch: newTree, pathLabel: newTree, dirtyFilesCount: 0,
    }] });
    newDiff.respond(diff(newTree, 'empty'));
    await creating;
    expect(diffView(adapter.getState())).toEqual([newTree, [], []]);
    expect(adapter.getState().worktrees.map((tree) => tree.id)).toContain(newTree);
  });

});

describe('R8B concurrency regressions', () => {
  it('keeps Bot 2 messages, sessions and decisions after Bot 1 responds last', async () => {
    const { adapter, hold } = harness();
    await adapter.hydrateAll();
    const firstChat = hold(messagesPath(bot1));
    const firstCards = hold('/decisions');
    const first = adapter.onSelectBot(bot1);
    const secondChat = hold(messagesPath(bot2));
    const secondCards = hold('/decisions');
    const second = adapter.onSelectBot(bot2);
    secondChat.respond(chat(bot2, 'later'));
    secondCards.respond(decisions(bot2, 'later'));
    await second;
    firstChat.respond(chat(bot1, 'earlier'));
    firstCards.respond(decisions(bot1, 'earlier'));
    await first;
    expect(chatView(adapter.getState())).toEqual([bot2, chat(bot2, 'later').messages, chat(bot2, 'later').sessions]);
    expect(adapter.getState().decisions).toEqual(decisions(bot2, 'later').decisions);
  });

  it('never publishes old Bot or Worktree content underneath a new selection, including HTTP failure', async () => {
    const { adapter, hold } = harness();
    await adapter.hydrateAll();
    const published: Plane1CockpitClientState[] = [];
    adapter.subscribe((state) => published.push(state));
    const nextChat = hold(messagesPath(bot2));
    const nextDecisions = hold('/decisions');
    const nextDiff = hold(diffPath(tree2));
    const bot = adapter.onSelectBot(bot2);
    const tree = adapter.onSelectWorktree(tree2);
    for (const read of [nextChat, nextDecisions, nextDiff]) read.respond(null, 'http');
    await Promise.all([bot, tree]);
    expect(published[0]).toMatchObject({ activeBotId: bot2, messages: [], sessions: [], decisions: [] });
    expect(published.every((state) => state.activeBotId !== bot2 ||
      (state.messages.length === 0 && state.sessions.length === 0 && state.decisions.length === 0))).toBe(true);
    expect(published.filter((state) => state.activeWorktreeId === tree2)).not.toHaveLength(0);
    expect(published.every((state) => state.activeWorktreeId !== tree2 ||
      (state.diffFiles.length === 0 && state.diffAnnotations.length === 0))).toBe(true);
  });

  it('keeps the selected Worktree Diff files and annotations through A→B→A', async () => {
    const { adapter, hold } = harness();
    await adapter.hydrateAll();
    const earlierA = hold(diffPath(tree1));
    const first = adapter.onSelectWorktree(tree1);
    const pendingB = hold(diffPath(tree2));
    const second = adapter.onSelectWorktree(tree2);
    const currentA = hold(diffPath(tree1));
    const third = adapter.onSelectWorktree(tree1);
    currentA.respond(diff(tree1, 'later'));
    await third;
    pendingB.respond(diff(tree2, 'earlier'));
    await second;
    earlierA.respond(diff(tree1, 'earlier'));
    await first;
    expect(diffView(adapter.getState())).toEqual([tree1, diff(tree1, 'later').files, diff(tree1, 'later').annotations]);
  });

  it('keeps newer quota ownership and decision Bot badges when explicit refreshes settle out of order', async () => {
    const { adapter, hold } = harness();
    const olderQuota = hold('/quota?refresh=1');
    const olderCards = hold('/decisions');
    const olderBots = hold('/bots');
    const older = Promise.all([adapter.refreshQuota(), adapter.refreshDecisions()]);
    const newerQuota = hold('/quota?refresh=1');
    const newerCards = hold('/decisions');
    const newerBots = hold('/bots');
    const newer = Promise.all([adapter.refreshQuota(), adapter.refreshDecisions()]);
    newerQuota.respond(quota('later'));
    newerCards.respond(decisions(bot2, 'later'));
    newerBots.respond(bots('later'));
    await newer;
    olderQuota.respond(quota('earlier'));
    olderCards.respond(decisions(bot1, 'earlier'));
    olderBots.respond(bots('earlier'));
    await older;
    expect(adapter.getState()).toMatchObject({
      quotas: quota('later').buckets,
      singleActiveOwnership: quota('later').singleActiveOwnership,
      decisions: decisions(bot2, 'later').decisions,
      bots: bots('later').bots,
    });
  });

  it('lets independent hydration regions finish after selections and explicit refreshes supersede pending requests', async () => {
    const { adapter, hold } = harness();
    await adapter.hydrateAll();
    const health = hold('/health');
    const oldQuota = hold('/quota');
    const oldCards = hold('/decisions');
    const hydration = adapter.hydrateAll();
    const hydrationOutcome = outcomeOf(hydration);
    const nextChat = hold(messagesPath(bot2));
    const selectedCards = hold('/decisions');
    const selectedDiff = hold(diffPath(tree2));
    const selected = Promise.all([adapter.onSelectBot(bot2), adapter.onSelectWorktree(tree2)]);
    const freshQuota = hold('/quota?refresh=1');
    const freshCards = hold('/decisions');
    const freshBots = hold('/bots');
    const refreshed = Promise.all([adapter.refreshQuota(), adapter.refreshDecisions()]);
    nextChat.respond(chat(bot2, 'later'));
    selectedCards.respond(null, 'transport');
    selectedDiff.respond(diff(tree2, 'later'));
    freshQuota.respond(quota('later'));
    freshCards.respond(decisions(bot2, 'later'));
    freshBots.respond(bots('later'));
    const selectionOutcome = await outcomeOf(selected);
    await refreshed;
    oldQuota.respond(null, 'json');
    oldCards.respond(decisions(bot1, 'earlier'));
    health.respond({ ok: true, executionMode: 'n1x_vllm' });
    expect(await hydrationOutcome).toBe('fulfilled');
    expect(selectionOutcome).toBe('fulfilled');
    expect(adapter.getState()).toMatchObject({
      executionMode: 'n1x_vllm',
      activeBotId: bot2,
      activeWorktreeId: tree2,
      messages: chat(bot2, 'later').messages,
      sessions: chat(bot2, 'later').sessions,
      diffFiles: diff(tree2, 'later').files,
      diffAnnotations: diff(tree2, 'later').annotations,
      decisions: decisions(bot2, 'later').decisions,
      bots: bots('later').bots,
      quotas: quota('later').buckets,
    });
  });

  it('does not dispatch delayed hydration dependents over subsequent selections', async () => {
    const { adapter, hold, requests } = harness('seed', false);
    const catalog = hold('/bots');
    const worktrees = hold('/worktrees');
    const hydration = adapter.hydrateAll();
    const next = hold(messagesPath(bot2));
    const nextDiff = hold(diffPath(tree2));
    const selected = Promise.all([adapter.onSelectBot(bot2), adapter.onSelectWorktree(tree2)]);
    next.respond(chat(bot2, 'later'));
    nextDiff.respond(diff(tree2, 'later'));
    await selected;
    catalog.respond(bots('earlier'));
    worktrees.respond(trees);
    await hydration;
    expect(requests.filter((path) => path.startsWith('/messages?'))).toEqual([messagesPath(bot2)]);
    expect(requests.filter((path) => path.startsWith('/diff?'))).toEqual([diffPath(tree2)]);
    expect(chatView(adapter.getState())).toEqual([bot2, chat(bot2, 'later').messages, chat(bot2, 'later').sessions]);
    expect(diffView(adapter.getState())).toEqual([tree2, diff(tree2, 'later').files, diff(tree2, 'later').annotations]);
  });

  it('keeps explicit choices made while earlier hydration awaits health and preview', async () => {
    const { adapter, hold } = harness();
    const health = hold('/health');
    const oldPreview = hold(previewPath);
    const hydration = adapter.hydrateAll();
    const hydrationOutcome = outcomeOf(hydration);
    const freshPreview = hold(previewPath);
    const refreshing = adapter.refreshBrowserPreview();
    freshPreview.respond({ ...preview, browserOps: { ...preview.browserOps, pageTitle: '新预览' } });
    await refreshing;
    adapter.syncExecutionMode('n1x_vllm');
    adapter.onSwitchEngineSelection({ engine: 'codex', model: 'picked-model', effort: 'low' });
    health.respond({ ok: true, executionMode: 'byok' });
    oldPreview.respond(null, 'transport');
    expect(await hydrationOutcome).toBe('fulfilled');
    expect(adapter.getState()).toMatchObject({
      executionMode: 'n1x_vllm',
      engineSelection: { model: 'picked-model', effort: 'low' },
      browserOps: { pageTitle: '新预览' },
    });
  });

  it('discards a late old Bot turn error and never reselects its Bot on completion', async () => {
    const { adapter, hold, requests } = harness();
    await adapter.hydrateAll();
    const turn = hold('POST /turns');
    const sending = adapter.onSendMessage({ text: '只在 Bot 1 运行', attachments: [], mentions: [] });
    await adapter.onSelectBot(bot2);
    turn.send(new Response('event: turn_error\ndata: {"message":"old turn failure"}\n\n'));
    await sending;
    expect(adapter.getState()).toMatchObject({
      activeBotId: bot2, errorMessage: null, isTurnRunning: false, activeRunId: null,
      messages: chat(bot2, 'seed').messages, sessions: chat(bot2, 'seed').sessions,
    });
    expect(requests.filter((path) => path === messagesPath(bot1))).toHaveLength(1);
  });

  it('does not let a late annotation write or creation reselect or poison a newer Worktree', async () => {
    const { adapter, hold } = harness();
    await adapter.hydrateAll();
    const comment = hold('POST /diff/comments');
    const creation = hold('POST /worktrees');
    const posting = adapter.onSendDiffAnnotations([...diff(tree1, 'seed').annotations]);
    const creating = adapter.onCreateWorktreeSession('repo');
    await adapter.onSelectWorktree(tree2);
    comment.respond({ ok: true });
    creation.respond({ ok: true, worktree: { id: 'created/third' } });
    await Promise.all([posting, creating]);
    expect(diffView(adapter.getState())).toEqual([tree2, diff(tree2, 'seed').files, diff(tree2, 'seed').annotations]);
  });

  it('does not invalidate a current Diff refresh when called for an inactive Worktree', async () => {
    const { adapter, hold, requests } = harness();
    await adapter.hydrateAll();
    const active = hold(diffPath(tree1));
    const refreshing = adapter.refreshDiff();
    await adapter.refreshDiff(tree2);
    active.respond(diff(tree1, 'later'));
    await refreshing;
    expect(requests).not.toContain(diffPath(tree2));
    expect(diffView(adapter.getState())).toEqual([tree1, diff(tree1, 'later').files, diff(tree1, 'later').annotations]);
  });

  it('ignores a superseded JSON decode rejection but still reports active hydration failures', async () => {
    const { adapter, hold } = harness();
    const oldQuota = hold('/quota');
    const decoding = deferred<void>();
    const body = deferred<unknown>();
    class DelayedBody extends Response {
      override json(): Promise<unknown> {
        decoding.resolve();
        return body.promise;
      }
    }
    const hydration = outcomeOf(adapter.hydrateAll());
    oldQuota.send(new DelayedBody());
    await decoding.promise;

    const latestQuota = hold('/quota?refresh=1');
    const refreshing = adapter.refreshQuota();
    latestQuota.respond(quota('later'));
    await refreshing;
    body.reject(new SyntaxError('old response body is damaged'));
    expect(await hydration).toBe('fulfilled');
    expect(adapter.getState().quotas).toEqual(quota('later').buckets);

    const currentQuota = hold('/quota');
    const currentHydration = adapter.hydrateAll();
    currentQuota.respond(null, 'http');
    await expect(currentHydration).rejects.toThrow('HTTP 503');
    expect(adapter.getState().quotas).toEqual(quota('later').buckets);
  });

  it('ignores a late hydration health failure after the mode is synced', async () => {
    const { adapter, hold } = harness();
    const oldHealth = hold('/health');
    const hydrating = outcomeOf(adapter.hydrateAll());
    adapter.syncExecutionMode('n1x_vllm');
    oldHealth.respond(null, 'transport');
    expect(await hydrating).toBe('fulfilled');
    expect(adapter.getState().executionMode).toBe('n1x_vllm');
  });

  it('checks 1024 unique deterministic business schedules against the latest-intent contract', async () => {
    const regions = [
      {
        name: 'chat', explicitPath: messagesPath(bot1), hydratePath: messagesPath(bot1),
        explicit: (adapter: HttpCockpitAdapter) => adapter.onSelectBot(bot1),
        response: (snapshot: Snapshot) => chat(bot1, snapshot),
        actual: (state: Plane1CockpitClientState) => [
          state.activeBotId, state.messages[0]?.content, state.sessions[0]?.title, state.sessions[0]?.status,
        ],
        expected: (snapshot: Snapshot) => {
          if (snapshot === 'empty') return [bot1, undefined, undefined, undefined];
          if (snapshot === 'later') return [bot1, 'Bot 1/研发 记录版本 3', '第 3 次协作', 'active'];
          return [bot1, 'Bot 1/研发 记录版本 1', '第 1 次协作', 'active'];
        },
      },
      {
        name: 'diff', explicitPath: diffPath(tree1), hydratePath: diffPath(tree1),
        explicit: (adapter: HttpCockpitAdapter) => adapter.refreshDiff(),
        response: (snapshot: Snapshot) => diff(tree1, snapshot),
        actual: (state: Plane1CockpitClientState) => [
          state.activeWorktreeId, state.diffFiles[0]?.additions, state.diffAnnotations[0]?.comment,
        ],
        expected: (snapshot: Snapshot) => {
          if (snapshot === 'empty') return [tree1, undefined, undefined];
          if (snapshot === 'later') return [tree1, 3, '请复查第 3 行'];
          return [tree1, 1, '请复查第 1 行'];
        },
      },
      {
        name: 'quota', explicitPath: '/quota?refresh=1', hydratePath: '/quota',
        explicit: (adapter: HttpCockpitAdapter) => adapter.refreshQuota(),
        response: quota,
        actual: (state: Plane1CockpitClientState) => [
          state.quotas[0]?.usedPercent, state.quotas[0]?.status,
          state.singleActiveOwnership.active, state.singleActiveOwnership.ownerBotId,
        ],
        expected: (snapshot: Snapshot) => {
          if (snapshot === 'empty') return [undefined, undefined, false, null];
          if (snapshot === 'later') return [93, 'red', false, null];
          return [31, 'green', false, null];
        },
      },
      {
        name: 'decisions', explicitPath: '/decisions', hydratePath: '/decisions',
        explicit: (adapter: HttpCockpitAdapter) => adapter.refreshDecisions(),
        response: (snapshot: Snapshot) => decisions(bot1, snapshot),
        actual: (state: Plane1CockpitClientState) => [
          state.decisions[0]?.botId, state.decisions[0]?.version, state.decisions[0]?.state,
        ],
        expected: (snapshot: Snapshot) => {
          if (snapshot === 'empty') return [undefined, undefined, undefined];
          if (snapshot === 'later') return [bot1, 3, 'revoked'];
          return [bot1, 1, 'read'];
        },
      },
    ];
    const modes = ['explicit', 'hydrate'] as const;
    const replies: Reply[] = ['success', 'http', 'transport', 'json'];
    const pairs = <T,>(values: readonly T[]) =>
      values.flatMap((first) => values.map((second) => [first, second] as const));
    const modePairs = pairs(modes);
    const replyPairs = pairs(replies);
    const semanticInputs = new Set<string>();
    let executed = 0;

    for (const region of regions)
    for (const [firstMode, secondMode] of modePairs)
    for (const order of ['old-first', 'new-first'] as const)
    for (const [oldReply, newReply] of replyPairs)
    for (const seed of ['empty', 'seed'] as const) {
      const key = JSON.stringify([region.name, firstMode, secondMode, order, oldReply, newReply, seed]);
      semanticInputs.add(key);
      const { adapter, hold } = harness(seed);
      await adapter.hydrateAll();
      const pendingOld = hold(firstMode === 'hydrate' ? region.hydratePath : region.explicitPath);
      const first = outcomeOf(firstMode === 'hydrate' ? adapter.hydrateAll() : region.explicit(adapter));
      await pendingOld.reached;
      const pendingNew = hold(secondMode === 'hydrate' ? region.hydratePath : region.explicitPath);
      const second = outcomeOf(secondMode === 'hydrate' ? adapter.hydrateAll() : region.explicit(adapter));
      await pendingNew.reached;
      const expectedCurrentOutcome = newReply === 'success' ||
        (newReply === 'http' && secondMode === 'explicit') ? 'fulfilled' : 'rejected';

      if (order === 'old-first') {
        pendingOld.respond(region.response('earlier'), oldReply);
        expect(await first, key).toBe('fulfilled');
        expect(region.actual(adapter.getState()), key).toEqual(region.expected(seed));
      }
      pendingNew.respond(region.response('later'), newReply);
      expect(await second, key).toBe(expectedCurrentOutcome);
      const expectedSnapshot = newReply === 'success' ? 'later' : seed;
      expect(region.actual(adapter.getState()), key).toEqual(region.expected(expectedSnapshot));
      if (order === 'new-first') {
        pendingOld.respond(region.response('earlier'), oldReply);
        expect(await first, key).toBe('fulfilled');
        expect(region.actual(adapter.getState()), key).toEqual(region.expected(expectedSnapshot));
      }
      executed += 1;
    }

    expect(executed).toBe(1024);
    expect(semanticInputs.size).toBe(executed);
    process.stdout.write(`R8B_CASES=${executed}\n`);
  });
});
