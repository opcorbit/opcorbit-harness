/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  Plane1DiffResponse,
  Plane1MessagesResponse,
} from '../src/client-types.ts';
import { HttpCockpitAdapter } from '../src/http-cockpit-adapter.ts';
import { createSelectionStateController } from '../src/selection-state/index.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const timestamp = '2026-01-01T00:00:00.000Z';

function diff(worktreeId: string, revision = worktreeId): Plane1DiffResponse {
  return {
    ok: true,
    worktreeId,
    files: [{
      filePath: `${revision}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      hunks: [],
    }],
    annotations: [{
      id: `annotation-${revision}`,
      filePath: `${revision}.ts`,
      side: 'new',
      lineNumber: 1,
      comment: `Review ${revision}`,
      createdAt: timestamp,
    }],
  };
}

function messages(botId: string, revision = botId): Plane1MessagesResponse {
  return {
    ok: true,
    botId,
    messages: [{
      id: `message-${revision}`,
      role: 'assistant',
      senderName: botId,
      timestamp,
      content: `Reply ${revision}`,
    }],
    sessions: [{
      id: `session-${revision}`,
      botId,
      title: `Session ${revision}`,
      updatedAt: timestamp,
    }],
  };
}

type FetchReply = readonly [path: string, response: Response | Promise<Response>];

function adapterWithReplies(...replies: FetchReply[]) {
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname + url.search;
    const reply = replies[requests.length];
    requests.push(path);
    if (url.origin !== 'https://parity.invalid' || init?.method !== 'GET' || reply?.[0] !== path) {
      throw new Error(`Unexpected synthetic request: ${init?.method} ${url}`);
    }
    return reply[1];
  };
  return {
    adapter: new HttpCockpitAdapter({
      baseUrl: 'https://parity.invalid',
      sessionToken: 'synthetic-fixture-only',
      fetchImpl,
    }),
    requests,
  };
}

function worktreeReplies(a: Response | Promise<Response>, b: Response | Promise<Response>): FetchReply[] {
  return [
    ['/api/plane1/diff?worktreeId=A', a],
    ['/api/plane1/diff?worktreeId=B', b],
  ];
}

function botReplies(a: Response | Promise<Response>, b: Response | Promise<Response>): FetchReply[] {
  const decisions = () => Response.json({ ok: true, policyEpoch: 0, controlEpoch: 0, decisions: [] });
  return [
    ['/api/plane1/messages?botId=A', a],
    ['/api/plane1/decisions', decisions()],
    ['/api/plane1/messages?botId=B', b],
    ['/api/plane1/decisions', decisions()],
  ];
}

function worktreeView(adapter: HttpCockpitAdapter) {
  const { activeWorktreeId, diffFiles, diffAnnotations } = adapter.getState();
  return {
    target: activeWorktreeId,
    files: diffFiles.map(file => file.filePath),
    annotations: diffAnnotations.map(annotation => annotation.id),
  };
}

function botView(adapter: HttpCockpitAdapter) {
  const { activeBotId, messages, sessions } = adapter.getState();
  return {
    target: activeBotId,
    messages: messages.map(message => message.id),
    sessions: sessions.map(session => session.id),
  };
}

const worktreeA = { target: 'A', files: ['A.ts'], annotations: ['annotation-A'] };
const worktreeB = { target: 'B', files: ['B.ts'], annotations: ['annotation-B'] };
const botA = { target: 'A', messages: ['message-A'], sessions: ['session-A'] };
const botB = { target: 'B', messages: ['message-B'], sessions: ['session-B'] };

// Opt in to the desired invariant to replay the original adapter's red cases.
const assertLatestOnOriginal = process.env.R3A_ASSERT_ADAPTER_LATEST === '1';

describe('original HttpCockpitAdapter', () => {
  it('Worktree sequential control', async () => {
    const { adapter } = adapterWithReplies(...worktreeReplies(
      Response.json(diff('A')), Response.json(diff('B')),
    ));

    await adapter.onSelectWorktree('A');
    expect(worktreeView(adapter)).toEqual(worktreeA);
    await adapter.onSelectWorktree('B');
    expect(worktreeView(adapter)).toEqual(worktreeB);
  });

  it('Bot sequential control', async () => {
    const { adapter } = adapterWithReplies(...botReplies(
      Response.json(messages('A')), Response.json(messages('B')),
    ));

    await adapter.onSelectBot('A');
    expect(botView(adapter)).toEqual(botA);
    await adapter.onSelectBot('B');
    expect(botView(adapter)).toEqual(botB);
  });

  it('Worktree out-of-order characterization', async () => {
    const a = deferred<Response>();
    const b = deferred<Response>();
    const replies = worktreeReplies(a.promise, b.promise);
    const { adapter, requests } = adapterWithReplies(...replies);

    const first = adapter.onSelectWorktree('A');
    const second = adapter.onSelectWorktree('B');
    expect(requests).toEqual(replies.map(([path]) => path));
    b.resolve(Response.json(diff('B')));
    await second;
    expect(worktreeView(adapter)).toEqual(worktreeB);
    a.resolve(Response.json(diff('A')));
    await first;

    expect(worktreeView(adapter)).toEqual(assertLatestOnOriginal
      ? worktreeB
      : { ...worktreeA, target: 'B' });
  });

  it('Bot out-of-order characterization', async () => {
    const a = deferred<Response>();
    const b = deferred<Response>();
    const replies = botReplies(a.promise, b.promise);
    const { adapter, requests } = adapterWithReplies(...replies);

    const first = adapter.onSelectBot('A');
    const second = adapter.onSelectBot('B');
    expect(requests).toEqual(replies.map(([path]) => path));
    b.resolve(Response.json(messages('B')));
    await second;
    expect(botView(adapter)).toEqual(botB);
    a.resolve(Response.json(messages('A')));
    await first;

    expect(botView(adapter)).toEqual(assertLatestOnOriginal ? botB : botA);
  });
});

describe('selection state controller', () => {
  it('keeps the latest Worktree Diff and publishes nothing for a late response', async () => {
    const { worktree } = createSelectionStateController();
    const a = deferred<Plane1DiffResponse>();
    const b = deferred<Plane1DiffResponse>();
    const notifications: unknown[] = [];
    worktree.subscribe(() => notifications.push(worktree.getSnapshot()));

    const first = worktree.select('A', () => a.promise);
    const second = worktree.select('B', targetId => {
      expect(targetId).toBe('B');
      return b.promise;
    });
    const latest = { status: 'ready', targetId: 'B', data: diff('B') };

    b.resolve(diff('B'));
    await second;
    expect(worktree.getSnapshot()).toEqual(latest);
    a.resolve(diff('A'));
    await first;

    expect(worktree.getSnapshot()).toEqual(latest);
    expect(notifications).toEqual([
      { status: 'loading', targetId: 'A' },
      { status: 'loading', targetId: 'B' },
      latest,
    ]);
  });

  it('keeps the latest Bot messages and sessions after A returns late', async () => {
    const { bot } = createSelectionStateController();
    const a = deferred<Plane1MessagesResponse>();
    const b = deferred<Plane1MessagesResponse>();
    const first = bot.select('A', () => a.promise);
    const second = bot.select('B', () => b.promise);

    b.resolve(messages('B'));
    await second;
    const latest = bot.getSnapshot();
    expect(latest).toEqual({ status: 'ready', targetId: 'B', data: messages('B') });
    a.resolve(messages('A'));
    await first;

    expect(bot.getSnapshot()).toBe(latest);
  });

  it('clears old Diff files and annotations immediately on selection', async () => {
    const { worktree } = createSelectionStateController();
    await worktree.select('A', async () => diff('A'));
    expect(worktree.getSnapshot()).toEqual({ status: 'ready', targetId: 'A', data: diff('A') });

    const b = deferred<Plane1DiffResponse>();
    const next = worktree.select('B', () => {
      expect(worktree.getSnapshot()).toEqual({ status: 'loading', targetId: 'B' });
      return b.promise;
    });

    expect(worktree.getSnapshot()).toEqual({ status: 'loading', targetId: 'B' });
    b.resolve(diff('B'));
    await next;
    expect(worktree.getSnapshot()).toEqual({ status: 'ready', targetId: 'B', data: diff('B') });
  });

  it('ignores stale rejection both before and after current success', async () => {
    const { bot } = createSelectionStateController();
    const oldA = deferred<Plane1MessagesResponse>();
    const oldB = deferred<Plane1MessagesResponse>();
    const latest = deferred<Plane1MessagesResponse>();
    const first = bot.select('A', () => oldA.promise);
    const second = bot.select('B', () => oldB.promise);
    const third = bot.select('C', () => latest.promise);
    const notifications: unknown[] = [];
    bot.subscribe(() => notifications.push(bot.getSnapshot()));

    oldA.reject(new Error('stale failure while loading'));
    await first;
    expect(bot.getSnapshot()).toEqual({ status: 'loading', targetId: 'C' });

    latest.resolve(messages('C'));
    await third;
    const ready = bot.getSnapshot();
    expect(ready).toEqual({ status: 'ready', targetId: 'C', data: messages('C') });
    oldB.reject(new Error('stale failure after success'));
    await second;
    expect(bot.getSnapshot()).toBe(ready);
    expect(notifications).toEqual([ready]);
  });

  it('keeps the current error when an older request completes', async () => {
    const { worktree } = createSelectionStateController();
    const staleSuccess = deferred<Plane1DiffResponse>();
    const staleError = deferred<Plane1DiffResponse>();
    const first = worktree.select('A', () => staleSuccess.promise);
    const second = worktree.select('B', () => staleError.promise);
    const error = new Error('current failure');
    await worktree.select('C', async () => { throw error; });
    const failed = worktree.getSnapshot();
    expect(failed).toEqual({ status: 'error', targetId: 'C', error });

    staleSuccess.resolve(diff('A'));
    await first;
    staleError.reject(new Error('old failure'));
    await second;
    expect(worktree.getSnapshot()).toBe(failed);
  });

  it('rejects the first A generation after A → B → A', async () => {
    const { worktree } = createSelectionStateController();
    const a1 = deferred<Plane1DiffResponse>();
    const b = deferred<Plane1DiffResponse>();
    const a2 = deferred<Plane1DiffResponse>();
    const first = worktree.select('A', () => a1.promise);
    const middle = worktree.select('B', () => b.promise);
    const last = worktree.select('A', () => a2.promise);

    a1.resolve(diff('A', 'old-A'));
    await first;
    expect(worktree.getSnapshot()).toEqual({ status: 'loading', targetId: 'A' });
    a2.resolve(diff('A', 'new-A'));
    await last;
    b.resolve(diff('B'));
    await middle;
    expect(worktree.getSnapshot()).toEqual({
      status: 'ready', targetId: 'A', data: diff('A', 'new-A'),
    });
  });

  it('keeps concurrent channels independent even when their target IDs are equal', async () => {
    const { worktree, bot } = createSelectionStateController();
    const pendingDiff = deferred<Plane1DiffResponse>();
    const pendingMessages = deferred<Plane1MessagesResponse>();
    const loadDiff = worktree.select('A', () => pendingDiff.promise);
    const loadingDiff = worktree.getSnapshot();
    const loadBot = bot.select('A', () => pendingMessages.promise);
    expect(worktree.getSnapshot()).toBe(loadingDiff);

    pendingDiff.resolve(diff('A'));
    await loadDiff;
    const readyDiff = worktree.getSnapshot();
    expect(readyDiff).toEqual({ status: 'ready', targetId: 'A', data: diff('A') });
    expect(bot.getSnapshot()).toEqual({ status: 'loading', targetId: 'A' });

    pendingMessages.resolve(messages('A'));
    await loadBot;
    const readyBot = bot.getSnapshot();
    expect(readyBot).toEqual({ status: 'ready', targetId: 'A', data: messages('A') });
    expect(worktree.getSnapshot()).toBe(readyDiff);

    const error = new Error('Worktree only');
    await worktree.select('B', async () => { throw error; });
    const failedDiff = worktree.getSnapshot();
    expect(failedDiff).toEqual({ status: 'error', targetId: 'B', error });
    expect(bot.getSnapshot()).toBe(readyBot);

    await bot.select('B', async () => messages('B'));
    expect(bot.getSnapshot()).toEqual({ status: 'ready', targetId: 'B', data: messages('B') });
    expect(worktree.getSnapshot()).toBe(failedDiff);
  });

  it('invalidates pending work on clear and supports unsubscribing', async () => {
    const { worktree } = createSelectionStateController();
    const a = deferred<Plane1DiffResponse>();
    const snapshots: unknown[] = [];
    const unsubscribe = worktree.subscribe(() => snapshots.push(worktree.getSnapshot()));
    const pending = worktree.select('A', () => a.promise);

    unsubscribe();
    worktree.clear();
    const idle = worktree.getSnapshot();
    expect(idle).toEqual({ status: 'idle' });
    a.resolve(diff('A'));
    await pending;

    expect(worktree.getSnapshot()).toBe(idle);
    expect(snapshots).toEqual([{ status: 'loading', targetId: 'A' }]);
  });

  it('rejects current responses with a different or missing target', async () => {
    const { worktree, bot } = createSelectionStateController();
    await worktree.select('A', async () => diff('B'));
    expect(worktree.getSnapshot()).toEqual({
      status: 'error', targetId: 'A', error: expect.any(Error),
    });
    await bot.select('A', async () => ({ ...messages('A'), botId: null }));
    expect(bot.getSnapshot()).toEqual({
      status: 'error', targetId: 'A', error: expect.any(Error),
    });
  });

  it('exposes response data only in ready snapshots', () => {
    const { worktree, bot } = createSelectionStateController();
    type Worktree = ReturnType<typeof worktree.getSnapshot>;
    type Bot = ReturnType<typeof bot.getSnapshot>;
    expectTypeOf<Extract<Worktree, { status: 'idle' }>>().not.toHaveProperty('data');
    expectTypeOf<Extract<Worktree, { status: 'loading' }>>().not.toHaveProperty('data');
    expectTypeOf<Extract<Worktree, { status: 'error' }>>().not.toHaveProperty('data');
    expectTypeOf<Extract<Worktree, { status: 'ready' }>['data']>().toEqualTypeOf<Plane1DiffResponse>();
    expectTypeOf<Extract<Bot, { status: 'ready' }>['data']>().toEqualTypeOf<Plane1MessagesResponse>();
  });
});

describe('R3A v2', () => {
  it('independent reproduction: blank Bot target never loads aggregate messages', async () => {
    const { bot } = createSelectionStateController();
    await bot.select('A', async () => messages('A'));
    const aggregate: Plane1MessagesResponse = {
      ...messages(''),
      messages: [...messages('A').messages, ...messages('B').messages],
      sessions: [...messages('A').sessions, ...messages('B').sessions],
    };
    let loaderCalls = 0;
    await bot.select('', async () => {
      loaderCalls += 1;
      return aggregate;
    });

    expect.soft(bot.getSnapshot()).toEqual({
      status: 'error', targetId: '', error: expect.any(Error),
    });
    expect(loaderCalls).toBe(0);
  });

  it('independent reproduction: late loader cannot mutate a published Diff', async () => {
    const { worktree } = createSelectionStateController();
    const shared = diff('A', 'v2');
    const file = shared.files[0]!;
    const annotation = shared.annotations[0]!;
    const line = {
      type: 'add' as const,
      oldLineNumber: null,
      newLineNumber: 1,
      content: 'v2 added line',
    };
    file.hunks.push({ header: '@@ -0,0 +1 @@', lines: [line] });
    const oldGate = deferred<void>();
    const notifications: unknown[] = [];
    worktree.subscribe(() => notifications.push(worktree.getSnapshot()));

    const older = worktree.select('A', async () => {
      await oldGate.promise;
      file.filePath = 'v1.ts';
      annotation.comment = 'v1 annotation';
      line.content = 'v1 added line';
      return shared;
    });
    await worktree.select('A', async () => shared);
    const published = worktree.getSnapshot();
    const notificationCount = notifications.length;
    expect(published).toMatchObject({
      status: 'ready', targetId: 'A', data: { files: [{ filePath: 'v2.ts' }] },
    });

    oldGate.resolve(undefined);
    await older;

    expect(file.filePath).toBe('v1.ts');
    expect(annotation.comment).toBe('v1 annotation');
    expect(line.content).toBe('v1 added line');
    expect(worktree.getSnapshot()).toBe(published);
    expect(notifications).toHaveLength(notificationCount);
    expect(published).toMatchObject({
      data: {
        files: [{ filePath: 'v2.ts', hunks: [{ lines: [{ content: 'v2 added line' }] }] }],
        annotations: [{ comment: 'Review v2' }],
      },
    });
  });

  it('normal control: preserves nonblank IDs and data values on both channels', async () => {
    const { worktree, bot } = createSelectionStateController();
    const targetId = ' A ';
    const latestDiff = diff(targetId);
    const latestMessages = messages(targetId);

    await worktree.select(targetId, async requestedId => {
      expect(requestedId).toBe(targetId);
      return latestDiff;
    });
    await bot.select(targetId, async requestedId => {
      expect(requestedId).toBe(targetId);
      return latestMessages;
    });

    expect(worktree.getSnapshot()).toEqual({ status: 'ready', targetId, data: latestDiff });
    expect(bot.getSnapshot()).toEqual({ status: 'ready', targetId, data: latestMessages });
  });

  it.each([
    { label: 'empty', targetId: '' },
    { label: 'ASCII whitespace', targetId: ' \t\n' },
    { label: 'Unicode whitespace', targetId: '\u00a0\u3000' },
  ])('blocks $label targets in both channels and invalidates older work', async ({ targetId }) => {
    const { worktree, bot } = createSelectionStateController();
    await worktree.select('A', async () => diff('A'));
    const waiting = deferred<Plane1MessagesResponse>();
    const older = bot.select('A', () => waiting.promise);
    let loaderCalls = 0;

    const invalidWorktree = worktree.select(targetId, async () => {
      loaderCalls += 1;
      return diff(targetId);
    });
    const invalidBot = bot.select(targetId, async () => {
      loaderCalls += 1;
      return messages(targetId);
    });
    const invalid = { status: 'error', targetId, error: expect.any(Error) };
    const worktreeError = worktree.getSnapshot();
    const botError = bot.getSnapshot();

    expect(worktreeError).toEqual(invalid);
    expect(botError).toEqual(invalid);
    expect(loaderCalls).toBe(0);

    await Promise.all([invalidWorktree, invalidBot]);
    waiting.resolve(messages('A'));
    await older;

    expect(worktree.getSnapshot()).toBe(worktreeError);
    expect(bot.getSnapshot()).toBe(botError);
  });

  it('owns Bot messages, nested citations and sessions independently of a reused response', async () => {
    const { bot } = createSelectionStateController();
    const shared = messages('A', 'v2');
    const message = shared.messages[0]!;
    const session = shared.sessions[0]!;
    const citations = ['v2 citation'];
    message.citations = citations;
    const oldGate = deferred<void>();
    const notifications: unknown[] = [];
    bot.subscribe(() => notifications.push(bot.getSnapshot()));

    const older = bot.select('A', async () => {
      await oldGate.promise;
      message.content = 'Reply v1';
      citations.push('late citation');
      session.title = 'Session v1';
      return shared;
    });
    await bot.select('A', async () => shared);
    const published = bot.getSnapshot();
    const notificationCount = notifications.length;

    oldGate.resolve(undefined);
    await older;
    expect(Object.isFrozen(shared)).toBe(false);
    expect(Object.isFrozen(shared.messages)).toBe(false);
    expect(message.content).toBe('Reply v1');
    expect(citations).toEqual(['v2 citation', 'late citation']);
    expect(session.title).toBe('Session v1');
    expect(bot.getSnapshot()).toBe(published);
    expect(notifications).toHaveLength(notificationCount);
    expect(published).toMatchObject({
      status: 'ready', targetId: 'A',
      data: {
        messages: [{ content: 'Reply v2', citations: ['v2 citation'] }],
        sessions: [{ title: 'Session v2' }],
      },
    });
  });
});
