import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CrossSessionSearchService,
  PgCrossSessionSearchAdapter,
} from '../src/search/service.js';
import { buildCrossSessionSearchSql, buildSessionTimelineSql } from '../src/search/sql-builder.js';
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
