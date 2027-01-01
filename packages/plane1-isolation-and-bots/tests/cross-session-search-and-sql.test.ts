import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CrossSessionSearchService,
  PgCrossSessionSearchAdapter,
} from '../src/search/service.js';
import {
  buildCrossSessionSearchSql,
  buildSessionTimelineSql,
  CrossSessionSearchError,
  DEFAULT_MAX_QUERY_LENGTH,
  DEFAULT_MAX_QUERY_TERMS,
  MAX_FILTER_ARRAY_ITEMS,
  MAX_OFFSET,
} from '../src/search/sql-builder.js';
import type { PgQueryable, SessionMessageRecord } from '../src/search/types.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const sqlFilePath = path.resolve(testDir, '../sql/001_plane1_bots_orchestration.sql');

const SAMPLE_MESSAGES: SessionMessageRecord[] = [
  {
    id: 'msg_01',
    sessionId: 'sess_alpha',
    runId: 'run_100',
    taskId: 'task_101',
    botId: 'bot_engineer',
    repoSlug: 'opcorbit/harness-core',
    role: 'assistant',
    content: '已完成 R4-01 编译期双平面隔离校验器，确认商业构建 0 命中 plane1 依赖。',
    toolTrace: [
      {
        toolName: 'verify_plane_isolation',
        callId: 'call_01',
        status: 'ok',
        argsSummary: '--scan plane2',
        durationMs: 142,
        executedAt: '2026-12-28T09:00:05.000Z',
      },
    ],
    screenshotRefs: [
      {
        id: 'shot_01',
        relativePath: 'artifacts/sess_alpha/isolation-pass.png',
        sha256: 'a'.repeat(64),
        caption: 'R4-01 green check output',
        capturedAt: '2026-12-28T09:00:06.000Z',
      },
    ],
    revocationEvents: [],
    policyEpoch: 4,
    occurredAt: '2026-12-28T09:00:10.000Z',
  },
  {
    id: 'msg_02',
    sessionId: 'sess_alpha',
    runId: 'run_100',
    taskId: 'task_102',
    botId: 'bot_release',
    repoSlug: 'opcorbit/harness-core',
    role: 'revocation',
    content: '触发撤权门禁：policy_epoch 升级至 5，阻止过期审批卡落库。',
    toolTrace: [],
    screenshotRefs: [],
    revocationEvents: [
      {
        controlEpoch: 2,
        policyEpoch: 5,
        reason: 'Operator triggered immediate revocation',
        actorId: 'owner_demo',
        revokedAt: '2026-12-28T10:30:00.000Z',
      },
    ],
    policyEpoch: 5,
    occurredAt: '2026-12-28T10:30:00.000Z',
  },
  {
    id: 'msg_03',
    sessionId: 'sess_beta',
    runId: 'run_200',
    taskId: 'task_201',
    botId: 'bot_researcher',
    repoSlug: 'acme/analytics-kit',
    role: 'assistant',
    content: 'Benchmark summary for PostgreSQL 18 GIN simple tsvector latency.',
    toolTrace: [
      {
        toolName: 'sql_explain',
        callId: 'call_02',
        status: 'ok',
        argsSummary: 'EXPLAIN ANALYZE plane1.session_messages',
        durationMs: 38,
        executedAt: '2026-12-27T15:00:00.000Z',
      },
    ],
    screenshotRefs: [],
    revocationEvents: [],
    policyEpoch: 4,
    occurredAt: '2026-12-27T15:00:05.000Z',
  },
];

describe('CrossSessionSearchService (In-Memory + PG18 Parameterized SQL)', () => {
  it('performs multi-dimensional mixed CJK/English search with bot, repo, time, and trace filters', () => {
    const search = new CrossSessionSearchService();
    search.indexBatch(SAMPLE_MESSAGES);

    // Chinese + English combined keyword query + bot + repo + time window
    const hit1 = search.search({
      query: 'R4-01 双平面隔离',
      botId: 'bot_engineer',
      repoSlug: 'opcorbit/harness-core',
      fromTime: '2026-12-28T00:00:00.000Z',
      toTime: '2026-12-28T23:59:59.000Z',
      hasToolTrace: true,
      hasScreenshots: true,
    });
    expect(hit1.total).toBe(1);
    expect(hit1.hits[0]?.message.id).toBe('msg_01');
    expect(hit1.hits[0]?.message.toolTrace).toHaveLength(1);
    expect(hit1.hits[0]?.message.screenshotRefs).toHaveLength(1);

    // Filter strictly for revocation events
    const revHits = search.search({
      query: '撤权',
      hasRevocations: true,
    });
    expect(revHits.total).toBe(1);
    expect(revHits.hits[0]?.message.id).toBe('msg_02');
    expect(revHits.hits[0]?.message.revocationEvents[0]?.policyEpoch).toBe(5);

    // Reconstruct full chronological session timeline
    const timeline = search.getSessionTimeline('sess_alpha');
    expect(timeline.messages.map((m) => m.id)).toEqual(['msg_01', 'msg_02']);
    expect(timeline.toolTraceCount).toBe(1);
    expect(timeline.screenshotCount).toBe(1);
    expect(timeline.revocationEventCount).toBe(1);
    expect(timeline.botIds).toEqual(['bot_engineer', 'bot_release']);
  });

  it('builds strictly parameterized PG18 SQL with GIN tsvector and zero SQL injection interpolation', async () => {
    const maliciousQuery = "隔离'; DROP TABLE plane1.bots; --";
    const built = buildCrossSessionSearchSql({
      query: maliciousQuery,
      botId: 'bot_engineer',
      repoSlug: 'opcorbit/harness-core',
      fromTime: '2026-12-28T00:00:00.000Z',
      toTime: '2026-12-28T23:59:59.000Z',
      hasToolTrace: true,
      limit: 20,
      offset: 0,
    });

    expect(built.text).toContain('FROM plane1.session_messages');
    expect(built.text).toContain("plainto_tsquery('simple'");
    expect(built.text).toContain('bot_id = ANY(');
    expect(built.text).toContain('repo_slug = ANY(');
    expect(built.text).not.toContain('DROP TABLE');
    expect(built.values).toContain(maliciousQuery);

    const timelineSql = buildSessionTimelineSql('sess_alpha');
    expect(timelineSql.text).toContain('WHERE session_id = $1');
    expect(timelineSql.values).toEqual(['sess_alpha']);

    // Verify PG adapter executes built query and maps rows cleanly
    const recordedCalls: Array<{ text: string; values: unknown[] }> = [];
    const mockDb: PgQueryable = {
      async query(text, values = []) {
        recordedCalls.push({ text, values });
        return {
          rows: [
            {
              id: 'msg_pg_1',
              session_id: 'sess_alpha',
              run_id: 'run_100',
              task_id: 'task_101',
              bot_id: 'bot_engineer',
              repo_slug: 'opcorbit/harness-core',
              role: 'assistant',
              content: 'PG18 GIN matched row',
              tool_trace: SAMPLE_MESSAGES[0]!.toolTrace,
              screenshot_refs: SAMPLE_MESSAGES[0]!.screenshotRefs,
              revocation_events: [],
              policy_epoch: 4,
              occurred_at: '2026-12-28T09:00:10.000Z',
              search_rank: 0.75,
            } as unknown as Record<string, unknown>,
          ] as never[],
        };
      },
    };

    const adapter = new PgCrossSessionSearchAdapter(mockDb);
    const pgRes = await adapter.search({ query: 'GIN', botId: 'bot_engineer' });
    expect(recordedCalls).toHaveLength(1);
    expect(pgRes.hits).toHaveLength(1);
    expect(pgRes.hits[0]?.score).toBe(0.75);
    expect(pgRes.hits[0]?.message.toolTrace).toHaveLength(1);
  });

  it('bounds oversized queries, strips NUL/control chars across all filters & timeline, caps array filters, and aligns tsParam when exceeding maxTerms', () => {
    const hugeWords = Array.from({ length: 2000 }, (_, i) => `term${i % 30}\u0000\u0007`).join(' ');
    const manyBots = Array.from({ length: 150 }, (_, i) => `bot_${i}\u0000`);
    const manyRepos = Array.from({ length: 140 }, (_, i) => `org/repo_${i}\u0007`);

    const built = buildCrossSessionSearchSql({
      query: hugeWords,
      botIds: manyBots,
      repoSlugs: manyRepos,
      sessionId: 'sess\u0000_alpha\u0001',
      runId: 'run\u0000_1',
      taskId: 'task\u0000_2',
      role: 'assistant' as const,
      limit: Number.NaN,
      offset: Number.POSITIVE_INFINITY,
    });

    expect(built.text).toContain('COUNT(*) OVER()::int AS total_count');
    // Zero NUL or C0 non-whitespace control chars anywhere in values
    for (const v of built.values) {
      const items = Array.isArray(v) ? v : [v];
      for (const item of items) {
        if (typeof item === 'string') {
          expect(item).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
        }
      }
    }

    // tsParam ($1) is bounded to <= 512 chars and <= 16 deduplicated terms
    const tsParam = String(built.values[0]);
    expect(tsParam.length).toBeLessThanOrEqual(DEFAULT_MAX_QUERY_LENGTH);
    expect(tsParam.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(DEFAULT_MAX_QUERY_TERMS);

    // Array filters capped at <= 100
    const arrays = built.values.filter((v): v is string[] => Array.isArray(v));
    expect(arrays).toHaveLength(2);
    expect(arrays[0]!.length).toBe(MAX_FILTER_ARRAY_ITEMS);
    expect(arrays[1]!.length).toBe(MAX_FILTER_ARRAY_ITEMS);

    // NaN limit -> 50, Infinity offset -> 0; huge offset clamped to MAX_OFFSET
    expect(built.values.slice(-2)).toEqual([50, 0]);
    const hugeOffset = buildCrossSessionSearchSql({ limit: -9, offset: 999_999 });
    expect(hugeOffset.values.slice(-2)).toEqual([1, MAX_OFFSET]);

    // buildSessionTimelineSql strips NUL/control chars
    const tlSql = buildSessionTimelineSql('sess\u0000_beta\u0007');
    expect(tlSql.values).toEqual(['sess_beta']);
  });

  it('validates time range & short-circuits empty/inverted ranges before db.query (never swallowed by fallback), parses PG18 bigint/numeric strings, and handles fallback vs fail-closed', async () => {
    const fallback = new CrossSessionSearchService();
    fallback.indexBatch(SAMPLE_MESSAGES);

    let callCount = 0;
    const okDb: PgQueryable = {
      async query() {
        callCount++;
        return {
          rows: [
            {
              id: 'msg_pg_str',
              session_id: 'sess_alpha',
              run_id: 'run_100',
              task_id: 'task_101',
              bot_id: 'bot_engineer',
              repo_slug: 'opcorbit/harness-core',
              role: 'assistant',
              content: 'PG18 string numeric/bigint row',
              tool_trace: [],
              screenshot_refs: [],
              revocation_events: [],
              policy_epoch: '5',
              occurred_at: '2026-12-28T09:00:10.000Z',
              search_rank: '0.73',
              total_count: '42',
            } as unknown as Record<string, unknown>,
          ] as never[],
        };
      },
    };

    const adapter = new PgCrossSessionSearchAdapter(okDb, { fallbackService: fallback });

    // Invalid time range MUST throw INVALID_TIME_RANGE and MUST NOT be swallowed by fallback
    await expect(adapter.search({ fromTime: 'not-a-timestamp' })).rejects.toSatisfy(
      (err: unknown) => err instanceof CrossSessionSearchError && err.code === 'INVALID_TIME_RANGE',
    );
    expect(callCount).toBe(0);

    // Inverted time range & explicit whitespace/NUL query short-circuit with 0 db.query calls
    const inverted = await adapter.search({
      fromTime: '2026-12-29T00:00:00.000Z',
      toTime: '2026-12-28T00:00:00.000Z',
    });
    expect(inverted).toEqual({ total: 0, hits: [], source: 'pg', degraded: false });

    const blankQuery = await adapter.search({ query: '   \u0000\u0007  ' });
    expect(blankQuery).toEqual({ total: 0, hits: [], source: 'pg', degraded: false });
    expect(callCount).toBe(0);

    // query: undefined executes normally and parses stringified PG18 total_count ("42") and search_rank ("0.73")
    const pgStrRes = await adapter.search({ query: undefined, botId: 'bot_engineer' });
    expect(callCount).toBe(1);
    expect(pgStrRes.total).toBe(42);
    expect(pgStrRes.hits[0]?.score).toBe(0.73);
    expect(pgStrRes.source).toBe('pg');
    expect(pgStrRes.degraded).toBe(false);

    // Failing DB degrades cleanly to fallbackService on both search() and getSessionTimeline()
    const brokenDb: PgQueryable = {
      async query() {
        throw new Error('PG_CONN_RESET');
      },
    };
    const degradedAdapter = new PgCrossSessionSearchAdapter(brokenDb, { fallbackService: fallback });
    const fbSearch = await degradedAdapter.search({ query: '撤权\u0000', hasRevocations: true });
    expect(fbSearch.source).toBe('memory_fallback');
    expect(fbSearch.degraded).toBe(true);
    expect(fbSearch.degradedReason).toContain('PG_CONN_RESET');
    expect(fbSearch.total).toBe(1);
    expect(fbSearch.hits[0]?.message.id).toBe('msg_02');

    const fbTimeline = await degradedAdapter.getSessionTimeline('sess\u0000_alpha');
    expect(fbTimeline.source).toBe('memory_fallback');
    expect(fbTimeline.degraded).toBe(true);
    expect(fbTimeline.messages.map((m) => m.id)).toEqual(['msg_01', 'msg_02']);

    // Neon F-07: control-char-only ID filter on degraded fallback returns 0 hits (matching PG WHERE col = '')
    const fbControlSession = await degradedAdapter.search({ sessionId: '\u0000' });
    expect(fbControlSession).toEqual({
      total: 0,
      hits: [],
      source: 'memory_fallback',
      degraded: true,
      degradedReason: 'PG_CONN_RESET',
    });

    // Failing DB without fallbackService fails closed with PG_SEARCH_FAILED
    const strictAdapter = new PgCrossSessionSearchAdapter(brokenDb);
    await expect(strictAdapter.search({ query: 'GIN' })).rejects.toSatisfy(
      (err: unknown) => err instanceof CrossSessionSearchError && err.code === 'PG_SEARCH_FAILED',
    );
    await expect(strictAdapter.getSessionTimeline('sess_alpha')).rejects.toSatisfy(
      (err: unknown) => err instanceof CrossSessionSearchError && err.code === 'PG_SEARCH_FAILED',
    );

    // R1-G10 regression: in-memory CrossSessionSearchService keeps query: undefined full-set behavior and NaN/Infinity safety
    const memAll = fallback.search({ query: undefined, limit: Number.NaN, offset: Number.POSITIVE_INFINITY });
    expect(memAll.total).toBe(3);
    expect(memAll.hits).toHaveLength(3);
  });
});

describe('Plane 1 PG18 SQL Migration Static Integrity & Idempotency', () => {
  const sql = fs.readFileSync(sqlFilePath, 'utf8');

  it('defines isolated schema plane1 with all 7 idempotent tables and zero Plane 2 cross-schema FKs', () => {
    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS plane1;');

    const requiredTables = [
      'plane1.bots',
      'plane1.orchestration_runs',
      'plane1.orchestration_tasks',
      'plane1.orchestration_dispatches',
      'plane1.bot_mailbox',
      'plane1.decision_cards',
      'plane1.session_messages',
    ];
    for (const table of requiredTables) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }

    // Zero references to Plane 2 `public.` tables
    expect(sql).not.toMatch(/REFERENCES\s+public\./i);
    // Every REFERENCES must stay inside schema `plane1.`
    const refs = [...sql.matchAll(/REFERENCES\s+([a-z0-9_.]+)/gi)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref?.startsWith('plane1.')).toBe(true);
    }
  });

  it('enforces all required domain columns, GIN simple tsvector index, and balanced DDL syntax', () => {
    // Key columns & constraints
    expect(sql).toContain('home_dir_rel TEXT NOT NULL');
    expect(sql).toContain('soul_sha256 TEXT NOT NULL');
    expect(sql).toContain('memory_sha256 TEXT NOT NULL');
    expect(sql).toContain('expected_dossier_sha8 TEXT');
    expect(sql).toContain('request_id TEXT NOT NULL');
    expect(sql).toContain("CHECK (status IN ('read', 'pending_verify', 'approved_persisted', 'rejected', 'revoked'))");
    expect(sql).toContain('server_receipt_id TEXT');
    expect(sql).toContain('policy_epoch BIGINT NOT NULL');
    expect(sql).toContain('version INTEGER NOT NULL DEFAULT 1');
    expect(sql).toContain("to_tsvector(\n      'simple',");
    expect(sql).toContain('USING GIN (search_vector)');

    // Every CREATE INDEX must be idempotent (IF NOT EXISTS)
    const createIndexes = [...sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF NOT EXISTS)/gi)];
    expect(createIndexes).toHaveLength(0);

    // Balanced parentheses & single quotes (excluding SQL comments)
    const stripped = sql
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n');

    let parenDepth = 0;
    let inSingleQuote = false;
    for (let i = 0; i < stripped.length; i++) {
      const ch = stripped[i];
      if (ch === "'") {
        if (inSingleQuote && stripped[i + 1] === "'") {
          i += 1; // escaped single quote
          continue;
        }
        inSingleQuote = !inSingleQuote;
      } else if (!inSingleQuote) {
        if (ch === '(') parenDepth += 1;
        else if (ch === ')') parenDepth -= 1;
        expect(parenDepth).toBeGreaterThanOrEqual(0);
      }
    }
    expect(inSingleQuote).toBe(false);
    expect(parenDepth).toBe(0);
  });
});

describe('Search scope and input boundaries', () => {
  it('keeps literal LIKE escapes, identity filters and bounded pagination parameterized', () => {
    const keyword = String.raw`a%_\b'c`;
    const filters = { query: keyword, sessionId: '', botId: 'bot-local', repoSlug: 'org/local' };
    const sql = buildCrossSessionSearchSql({ ...filters, limit: 900, offset: -1 });
    expect(sql.values).toEqual([
      keyword, keyword, String.raw`%a\%\_\\b'c%`, ['bot-local'], ['org/local'], '', 200, 0,
    ]);
    expect(sql.text).toContain('AND session_id = $6');
    expect(sql.text).toContain('LIMIT $7 OFFSET $8');
    expect(sql.text).not.toContain(keyword);
  });

  it('rejects invalid dates and keeps explicitly empty filters narrow in memory', () => {
    const search = new CrossSessionSearchService();
    search.indexBatch(SAMPLE_MESSAGES);
    expect(() => search.search({ fromTime: 'invalid' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_TIME_RANGE' }),
    );
    for (const filters of [{ sessionId: '' }, { runId: '' }, { taskId: '' }, { repoSlug: '' }, { botId: '' }, { query: ' ' }]) {
      expect(search.search(filters)).toEqual({ total: 0, hits: [] });
    }
  });

  it('ANDs caller filters with an authorized session scope in SQL and degraded memory search', async () => {
    const fallback = new CrossSessionSearchService();
    fallback.indexBatch(SAMPLE_MESSAGES);
    const calls: ReturnType<typeof buildCrossSessionSearchSql>[] = [];
    const db: PgQueryable = {
      async query(text, values = []) {
        calls.push({ text, values });
        throw new Error('database unavailable');
      },
    };
    const allowedSessionIds = ['sess_alpha'];
    const adapter = new PgCrossSessionSearchAdapter(db, { allowedSessionIds, fallbackService: fallback });
    allowedSessionIds.push('sess_beta');

    const result = await adapter.search({ limit: 1 });
    expect(result).toMatchObject({ source: 'memory_fallback', total: 2 });
    expect(result.hits.map(({ message }) => message.sessionId)).toEqual(['sess_alpha']);
    expect(calls[0]?.text).toContain('WHERE session_id = ANY($1::text[])');
    expect(calls[0]?.values).toEqual([['sess_alpha'], 1, 0]);

    expect(await adapter.search({ sessionId: 'sess_beta' })).toMatchObject({ total: 0, hits: [] });
    expect(calls[1]?.text).toContain('session_id = ANY($1::text[]) AND session_id = $2');
    expect(await adapter.getSessionTimeline('sess_beta')).toMatchObject({ messages: [] });
    expect(calls).toHaveLength(2);

    const emptyScope = new PgCrossSessionSearchAdapter(db, { allowedSessionIds: [], fallbackService: fallback });
    expect(await emptyScope.search({})).toMatchObject({ total: 0, hits: [] });
  });
});

it('fails closed when a legacy fallback cannot apply the authorized search scope', async () => {
  const fallback = new CrossSessionSearchService();
  fallback.indexBatch(SAMPLE_MESSAGES);
  const db: PgQueryable = { async query() { throw new Error('database unavailable'); } };
  const adapter = new PgCrossSessionSearchAdapter(db, {
    allowedSessionIds: ['sess_alpha'],
    fallbackService: { search: (query) => fallback.search(query), getSessionTimeline: (id) => fallback.getSessionTimeline(id) },
  });
  await expect(adapter.search({})).rejects.toMatchObject({ code: 'PG_SEARCH_FAILED' });
});

describe('R1 search and timeline fallback scope', () => {
  const brokenDb: PgQueryable = { async query() { throw new Error('database unavailable'); } };

  it('rejects a legacy fallback for an authorized timeline without calling it', async () => {
    const memory = new CrossSessionSearchService();
    memory.indexBatch(SAMPLE_MESSAGES);
    let timelineCalls = 0;
    const adapter = new PgCrossSessionSearchAdapter(brokenDb, {
      allowedSessionIds: ['sess_alpha'],
      fallbackService: {
        search: memory.search.bind(memory),
        getSessionTimeline: (id) => {
          timelineCalls += 1;
          return memory.getSessionTimeline(id);
        },
      },
    });
    await expect(adapter.getSessionTimeline('sess_alpha')).rejects.toMatchObject({ code: 'PG_SEARCH_FAILED' });
    expect(timelineCalls).toBe(0);
  });

  it.each(['wrong timeline', 'foreign message', 'other allowed session'] as const)('rejects a fallback timeline with %s', async (scenario) => {
    const memory = new CrossSessionSearchService();
    memory.indexBatch(SAMPLE_MESSAGES);
    const own = memory.getSessionTimeline('sess_alpha');
    const other = memory.getSessionTimeline('sess_beta');
    const adapter = new PgCrossSessionSearchAdapter(brokenDb, {
      allowedSessionIds: scenario === 'other allowed session' ? ['sess_alpha', 'sess_beta'] : ['sess_alpha'],
      fallbackService: {
        search: memory.search.bind(memory),
        searchInSessions: memory.searchInSessions.bind(memory),
        getSessionTimeline: () => scenario === 'wrong timeline'
          ? { ...own, sessionId: other.sessionId }
          : { ...own, messages: [...own.messages, ...other.messages] },
      },
    });
    await expect(adapter.getSessionTimeline('sess_alpha')).rejects.toMatchObject({ code: 'PG_SEARCH_FAILED' });
  });

  it('retains a scoped fallback timeline for the requested session', async () => {
    const memory = new CrossSessionSearchService();
    memory.indexBatch(SAMPLE_MESSAGES);
    const adapter = new PgCrossSessionSearchAdapter(brokenDb, { allowedSessionIds: ['sess_alpha'], fallbackService: memory });
    const timeline = await adapter.getSessionTimeline('sess_alpha');
    expect(timeline).toMatchObject({ source: 'memory_fallback', degraded: true, sessionId: 'sess_alpha' });
    expect(timeline.messages.map(({ id }) => id)).toEqual(['msg_01', 'msg_02']);
  });

  it.each([
    { offset: 1, ids: ['msg_01'] },
    { offset: 2, ids: [] },
    { offset: 3, ids: [] },
  ])('preserves the scoped fallback total at offset $offset', async ({ offset, ids }) => {
    const memory = new CrossSessionSearchService();
    memory.indexBatch(SAMPLE_MESSAGES);
    const adapter = new PgCrossSessionSearchAdapter(brokenDb, {
      allowedSessionIds: ['sess_alpha'], fallbackService: memory,
    });
    const page = await adapter.search({ limit: 1, offset });
    expect(page).toMatchObject({ source: 'memory_fallback', degraded: true, total: 2 });
    expect(page.hits.map(({ message }) => message.id)).toEqual(ids);
  });

  it.each([
    { total: 2, count: 0 },
    { total: 1, count: 1 },
    { total: -1, count: 0 },
  ])('rejects a scoped fallback page with count $count at offset 1 and total $total', async ({ total, count }) => {
    const memory = new CrossSessionSearchService();
    memory.indexBatch(SAMPLE_MESSAGES);
    const { hits } = memory.search({ sessionId: 'sess_alpha', limit: 1 });
    const adapter = new PgCrossSessionSearchAdapter(brokenDb, {
      allowedSessionIds: ['sess_alpha'],
      fallbackService: {
        search: memory.search.bind(memory),
        getSessionTimeline: memory.getSessionTimeline.bind(memory),
        searchInSessions: () => ({ total, hits: hits.slice(0, count) }),
      },
    });
    await expect(adapter.search({ limit: 1, offset: 1 })).rejects.toMatchObject({ code: 'PG_SEARCH_FAILED' });
  });

  it.each([0, 1])('rejects inconsistent fallback totals (case %i)', async (scenario) => {
    const memory = new CrossSessionSearchService();
    memory.indexBatch(SAMPLE_MESSAGES);
    const own = memory.search({ sessionId: 'sess_alpha', limit: 1 });
    const adapter = new PgCrossSessionSearchAdapter(brokenDb, {
      allowedSessionIds: ['sess_alpha'],
      fallbackService: {
        search: memory.search.bind(memory),
        getSessionTimeline: memory.getSessionTimeline.bind(memory),
        searchInSessions: () => scenario === 0 ? { hits: [], total: 1 } : { hits: own.hits, total: 0 },
      },
    });
    await expect(adapter.search({})).rejects.toMatchObject({ code: 'PG_SEARCH_FAILED' });
  });

  it('keeps the same capped and valid session scope in SQL and fallback', async () => {
    const allowedSessionIds = [
      'sess_alpha\u0000', '', ...Array.from({ length: MAX_FILTER_ARRAY_ITEMS }, (_, i) => `other_${i}`), 'sess_alpha',
    ];
    const sql = buildCrossSessionSearchSql({}, { allowedSessionIds });
    const bounded = allowedSessionIds.slice(2, -1);
    expect(sql.values[0]).toEqual(bounded);
    const memory = new CrossSessionSearchService();
    memory.indexBatch(SAMPLE_MESSAGES);
    const adapter = new PgCrossSessionSearchAdapter(brokenDb, {
      allowedSessionIds, fallbackService: memory,
    });
    await expect(adapter.search({})).resolves.toMatchObject({ total: 0, hits: [], degraded: true });
    await expect(adapter.getSessionTimeline('sess_alpha')).resolves.toMatchObject({ messages: [], degraded: false });
  });
});
