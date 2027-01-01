import {
  buildCrossSessionSearchSql,
  buildSessionTimelineSql,
  CrossSessionSearchError,
  DEFAULT_MAX_QUERY_LENGTH,
  DEFAULT_MAX_QUERY_TERMS,
  MAX_FILTER_ARRAY_ITEMS,
  MAX_OFFSET,
  normalizeAllowedSessionIds,
} from './sql-builder.js';
import type {
  CrossSessionSearchHit,
  CrossSessionSearchQuery,
  CrossSessionSearchResult,
  PgCrossSessionSearchOptions,
  PgQueryable,
  RevocationEventEntry,
  ScreenshotRef,
  SessionMessageRecord,
  SessionMessageRole,
  SessionTraceTimeline,
  ToolTraceEntry,
} from './types.js';

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function stripControlChars(value: string): string {
  return value.replace(CONTROL_CHARS_RE, '');
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
}

function parseFiniteNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function parseStrictEpochMs(value: string | Date, field: 'fromTime' | 'toTime'): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) throw new CrossSessionSearchError('INVALID_TIME_RANGE', `Invalid ${field} timestamp.`);
  return ms;
}

function buildSearchableText(msg: SessionMessageRecord): string {
  const parts = [
    msg.content,
    msg.repoSlug,
    msg.botId,
    ...msg.toolTrace.map((t) => `${t.toolName} ${t.argsSummary} ${t.status}`),
    ...msg.screenshotRefs.map((s) => `${s.caption} ${s.relativePath}`),
    ...msg.revocationEvents.map((r) => `${r.reason} ${r.actorId}`),
  ];
  return parts.join('\n').toLowerCase();
}

function cloneRecord(msg: SessionMessageRecord): SessionMessageRecord {
  return {
    ...msg,
    toolTrace: msg.toolTrace.map((t) => ({ ...t })),
    screenshotRefs: msg.screenshotRefs.map((s) => ({ ...s })),
    revocationEvents: msg.revocationEvents.map((r) => ({ ...r })),
  };
}

function computeTimeline(sessionId: string, messages: SessionMessageRecord[]): SessionTraceTimeline {
  const sorted = [...messages].sort(
    (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.id.localeCompare(b.id),
  );
  const botIds = [...new Set(sorted.map((m) => m.botId))];
  const repoSlugs = [...new Set(sorted.map((m) => m.repoSlug))];
  let toolTraceCount = 0;
  let screenshotCount = 0;
  let revocationEventCount = 0;

  for (const m of sorted) {
    toolTraceCount += m.toolTrace.length;
    screenshotCount += m.screenshotRefs.length;
    revocationEventCount += m.revocationEvents.length;
  }

  return {
    sessionId,
    botIds,
    repoSlugs,
    messages: sorted.map(cloneRecord),
    toolTraceCount,
    screenshotCount,
    revocationEventCount,
  };
}

/**
 * In-memory cross-session search index supporting mixed CJK/English keywords,
 * multi-dimensional filters (bot, repo, time range, session/run/task, trace flags),
 * and complete tool-trace / screenshot / revocation timeline retrieval.
 */
export class CrossSessionSearchService {
  private readonly records = new Map<string, SessionMessageRecord>();
  private readonly searchableCache = new Map<string, string>();

  indexMessage(record: SessionMessageRecord): void {
    const copy = cloneRecord(record);
    this.records.set(copy.id, copy);
    this.searchableCache.set(copy.id, buildSearchableText(copy));
  }

  indexBatch(records: readonly SessionMessageRecord[]): void {
    for (const record of records) {
      this.indexMessage(record);
    }
  }

  search(input: CrossSessionSearchQuery): CrossSessionSearchResult {
    return this.searchInSessions(input);
  }

  searchInSessions(input: CrossSessionSearchQuery, allowedSessionIds?: ReadonlySet<string>): CrossSessionSearchResult {
    const botFilter = new Set([
      ...(input.botId !== undefined ? [input.botId] : []),
      ...(input.botIds ?? []),
    ]);
    const repoFilter = new Set([
      ...(input.repoSlug !== undefined ? [input.repoSlug] : []),
      ...(input.repoSlugs ?? []),
    ]);
    const fromMs = input.fromTime !== undefined ? parseStrictEpochMs(input.fromTime, 'fromTime') : null;
    const toMs = input.toTime !== undefined ? parseStrictEpochMs(input.toTime, 'toTime') : null;
    const query = input.query === undefined ? undefined : stripControlChars(input.query).trim();
    if (query === '') return { total: 0, hits: [] };
    const queryTerms = (query ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const matched: CrossSessionSearchHit[] = [];

    for (const record of this.records.values()) {
      if (allowedSessionIds !== undefined && !allowedSessionIds.has(record.sessionId)) continue;
      if (botFilter.size > 0 && !botFilter.has(record.botId)) continue;
      if (repoFilter.size > 0 && !repoFilter.has(record.repoSlug)) continue;
      if (input.sessionId !== undefined && record.sessionId !== input.sessionId) continue;
      if (input.runId !== undefined && record.runId !== input.runId) continue;
      if (input.taskId !== undefined && record.taskId !== input.taskId) continue;
      if (input.role !== undefined && record.role !== input.role) continue;

      const occurredMs = Date.parse(record.occurredAt);
      if (fromMs !== null && occurredMs < fromMs) continue;
      if (toMs !== null && occurredMs > toMs) continue;

      if (input.hasToolTrace === true && record.toolTrace.length === 0) continue;
      if (input.hasScreenshots === true && record.screenshotRefs.length === 0) continue;
      if (input.hasRevocations === true && record.revocationEvents.length === 0) continue;

      let score = 1;
      const matchedTerms: string[] = [];

      if (queryTerms.length > 0) {
        const haystack = this.searchableCache.get(record.id) ?? '';
        const contentLower = record.content.toLowerCase();
        let allMatched = true;
        score = 0;

        for (const term of queryTerms) {
          if (!haystack.includes(term)) {
            allMatched = false;
            break;
          }
          matchedTerms.push(term);
          // Count occurrences; boost primary content matches over auxiliary metadata
          let contentHits = 0;
          let idx = contentLower.indexOf(term);
          while (idx !== -1) {
            contentHits += 1;
            idx = contentLower.indexOf(term, idx + term.length);
          }
          score += contentHits > 0 ? 2 + contentHits : 1;
        }

        if (!allMatched) continue;
      }

      matched.push({
        message: cloneRecord(record),
        score,
        matchedTerms,
      });
    }

    matched.sort(
      (a, b) =>
        b.score - a.score ||
        Date.parse(b.message.occurredAt) - Date.parse(a.message.occurredAt) ||
        a.message.id.localeCompare(b.message.id),
    );

    const offset = clampInt(input.offset, 0, 0, MAX_OFFSET);
    const limit = clampInt(input.limit, 50, 1, 200);

    return {
      total: matched.length,
      hits: matched.slice(offset, offset + limit),
    };
  }

  getSessionTimeline(sessionId: string): SessionTraceTimeline {
    const msgs = [...this.records.values()].filter((m) => m.sessionId === sessionId);
    return computeTimeline(sessionId, msgs);
  }
}

interface RawSessionMessageRow extends Record<string, unknown> {
  id: string;
  session_id: string;
  run_id: string | null;
  task_id: string | null;
  bot_id: string;
  repo_slug: string;
  role: SessionMessageRole;
  content: string;
  tool_trace: ToolTraceEntry[];
  screenshot_refs: ScreenshotRef[];
  revocation_events: RevocationEventEntry[];
  policy_epoch: string | number;
  occurred_at: string | Date;
  search_rank?: number | string;
  total_count?: number | string;
}

function mapPgRow(row: RawSessionMessageRow): SessionMessageRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    runId: row.run_id,
    taskId: row.task_id,
    botId: row.bot_id,
    repoSlug: row.repo_slug,
    role: row.role,
    content: row.content,
    toolTrace: Array.isArray(row.tool_trace) ? row.tool_trace : [],
    screenshotRefs: Array.isArray(row.screenshot_refs) ? row.screenshot_refs : [],
    revocationEvents: Array.isArray(row.revocation_events) ? row.revocation_events : [],
    policyEpoch: Number(row.policy_epoch),
    occurredAt:
      row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at),
  };
}

/**
 * PostgreSQL 18 execution adapter backed by `plane1.session_messages`.
 */
export class PgCrossSessionSearchAdapter {
  private readonly db: PgQueryable;
  private readonly options: PgCrossSessionSearchOptions;
  private readonly allowedSessionIds?: ReadonlySet<string>;

  constructor(db: PgQueryable, options: PgCrossSessionSearchOptions = {}) {
    this.db = db;
    this.options = options;
    if (options.allowedSessionIds !== undefined) {
      this.allowedSessionIds = new Set(normalizeAllowedSessionIds(options.allowedSessionIds));
    }
  }

  async search(input: CrossSessionSearchQuery): Promise<CrossSessionSearchResult> {
    const fromMs = input.fromTime !== undefined ? parseStrictEpochMs(input.fromTime, 'fromTime') : null;
    const toMs = input.toTime !== undefined ? parseStrictEpochMs(input.toTime, 'toTime') : null;
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      return { total: 0, hits: [], source: 'pg', degraded: false };
    }

    const maxQueryLength = clampInt(this.options.maxQueryLength, DEFAULT_MAX_QUERY_LENGTH, 1, Number.MAX_SAFE_INTEGER);
    const maxTerms = clampInt(this.options.maxTerms, DEFAULT_MAX_QUERY_TERMS, 1, Number.MAX_SAFE_INTEGER);

    const sanitizedQuery =
      input.query !== undefined ? stripControlChars(input.query).trim().slice(0, maxQueryLength).trim() : undefined;
    if (input.query !== undefined && sanitizedQuery === '') {
      return { total: 0, hits: [], source: 'pg', degraded: false };
    }

    const terms: string[] = [];
    if (sanitizedQuery) {
      const seen = new Set<string>();
      for (const term of sanitizedQuery.toLowerCase().split(/\s+/).filter(Boolean)) {
        if (seen.has(term)) continue;
        seen.add(term);
        terms.push(term);
        if (terms.length >= maxTerms) break;
      }
    }

    const sql = buildCrossSessionSearchSql(input, {
      maxQueryLength, maxTerms,
      allowedSessionIds: this.allowedSessionIds && [...this.allowedSessionIds],
    });
    try {
      const { rows } = await this.db.query<RawSessionMessageRow>(sql.text, sql.values);
      const hits: CrossSessionSearchHit[] = rows.map((row) => ({
        message: mapPgRow(row),
        score: parseFiniteNumber(row.search_rank, 1),
        matchedTerms: terms,
      }));
      const total = rows.length > 0 ? parseFiniteNumber(rows[0]?.total_count, hits.length) : 0;
      return { total, hits, source: 'pg', degraded: false };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const fallback = this.options.fallbackService;
      const allowed = this.allowedSessionIds;
      if (fallback && (allowed === undefined || fallback.searchInSessions !== undefined)) {
        const cleanSessionId = input.sessionId !== undefined ? stripControlChars(input.sessionId) : undefined;
        const cleanRunId = input.runId !== undefined ? stripControlChars(input.runId) : undefined;
        const cleanTaskId = input.taskId !== undefined ? stripControlChars(input.taskId) : undefined;
        const cleanRole = input.role !== undefined ? stripControlChars(input.role) : undefined;
        if (
          cleanSessionId === '' || cleanRunId === '' || cleanTaskId === '' || cleanRole === ''
        ) {
          return { total: 0, hits: [], source: 'memory_fallback', degraded: true, degradedReason: reason };
        }
        const cleanList = (single?: string, list?: readonly string[]): string[] | undefined => {
          const merged = [...(single !== undefined ? [single] : []), ...(list ?? [])];
          return merged.length > 0 ? [...new Set(merged.map(stripControlChars))].slice(0, MAX_FILTER_ARRAY_ITEMS) : undefined;
        };
        const offset = clampInt(input.offset, 0, 0, MAX_OFFSET);
        const fallbackInput: CrossSessionSearchQuery = {
          ...input,
          query: sanitizedQuery !== undefined ? terms.join(' ') : undefined,
          botId: undefined,
          botIds: cleanList(input.botId, input.botIds),
          repoSlug: undefined,
          repoSlugs: cleanList(input.repoSlug, input.repoSlugs),
          sessionId: cleanSessionId,
          runId: cleanRunId,
          taskId: cleanTaskId,
          role: cleanRole as SessionMessageRole | undefined,
          limit: clampInt(input.limit, 50, 1, 200),
          offset,
        };
        const fb = allowed === undefined
          ? fallback.search(fallbackInput)
          : fallback.searchInSessions!(fallbackInput, new Set(allowed));
        if (allowed !== undefined && fb.hits.some(({ message }) => !allowed.has(message.sessionId))) {
          throw new CrossSessionSearchError('PG_SEARCH_FAILED', 'Fallback returned a message outside the authorized session scope.');
        }
        // The limit is at least one, so only pages at or beyond the scoped total can be empty.
        if (allowed !== undefined && (!Number.isSafeInteger(fb.total) || fb.total < 0 ||
            (fb.hits.length === 0 ? offset < fb.total : offset + fb.hits.length > fb.total))) {
          throw new CrossSessionSearchError('PG_SEARCH_FAILED', 'Fallback returned an inconsistent scoped search total.');
        }
        return { ...fb, source: 'memory_fallback', degraded: true, degradedReason: reason };
      }
      throw new CrossSessionSearchError('PG_SEARCH_FAILED', `PostgreSQL cross-session search failed: ${reason}`);
    }
  }

  async getSessionTimeline(sessionId: string): Promise<SessionTraceTimeline> {
    const cleanSessionId = stripControlChars(sessionId);
    const allowed = this.allowedSessionIds;
    if (allowed !== undefined && !allowed.has(cleanSessionId)) {
      return { ...computeTimeline(cleanSessionId, []), source: 'pg', degraded: false };
    }
    const sql = buildSessionTimelineSql(cleanSessionId);
    try {
      const { rows } = await this.db.query<RawSessionMessageRow>(sql.text, sql.values);
      return { ...computeTimeline(cleanSessionId, rows.map(mapPgRow)), source: 'pg', degraded: false };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const fallback = this.options.fallbackService;
      if (fallback && (allowed === undefined || typeof fallback.searchInSessions === 'function')) {
        const fb = fallback.getSessionTimeline(cleanSessionId);
        if (allowed !== undefined && (fb.sessionId !== cleanSessionId ||
            fb.messages.some((message) => message.sessionId !== cleanSessionId))) {
          throw new CrossSessionSearchError('PG_SEARCH_FAILED', 'Fallback returned a timeline outside the requested session.');
        }
        return { ...fb, source: 'memory_fallback', degraded: true, degradedReason: reason };
      }
      throw new CrossSessionSearchError('PG_SEARCH_FAILED', `PostgreSQL session timeline failed: ${reason}`);
    }
  }
}
