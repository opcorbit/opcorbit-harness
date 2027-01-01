import type {
  CrossSessionSearchQuery,
  ParameterizedSqlQuery,
  PgCrossSessionSearchOptions,
} from './types.js';

export const DEFAULT_MAX_QUERY_LENGTH = 512;
export const DEFAULT_MAX_QUERY_TERMS = 16;
export const MAX_FILTER_ARRAY_ITEMS = 100;
export const MAX_OFFSET = 100_000;

export class CrossSessionSearchError extends Error {
  readonly code: 'INVALID_TIME_RANGE' | 'PG_SEARCH_FAILED';

  constructor(code: 'INVALID_TIME_RANGE' | 'PG_SEARCH_FAILED', message: string) {
    super(message);
    this.name = 'CrossSessionSearchError';
    this.code = code;
  }
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function sanitizeText(value: string): string {
  return value.replace(CONTROL_CHARS_RE, '');
}

function toIsoTimestamp(value: string | Date, field: 'fromTime' | 'toTime'): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new CrossSessionSearchError('INVALID_TIME_RANGE', `Invalid ${field} timestamp.`);
  }
  return date.toISOString();
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 50;
  return Math.max(1, Math.min(200, Math.floor(limit)));
}

function clampOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.min(MAX_OFFSET, Math.floor(offset)));
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function sanitizeArrayFilter(single: string | undefined, list: readonly string[] | undefined): string[] {
  const merged = [...(single !== undefined ? [single] : []), ...(list ?? [])];
  if (merged.length === 0) return [];
  const unique = new Set<string>();
  for (const item of merged) {
    unique.add(sanitizeText(item));
    if (unique.size >= MAX_FILTER_ARRAY_ITEMS) break;
  }
  return [...unique];
}

export function normalizeAllowedSessionIds(ids: readonly string[]): string[] {
  const allowed = new Set<string>();
  for (const id of ids) {
    // Rewriting an authorization identifier could grant access to a different session.
    if (id === '' || sanitizeText(id) !== id) continue;
    allowed.add(id);
    if (allowed.size >= MAX_FILTER_ARRAY_ITEMS) break;
  }
  return [...allowed];
}

/**
 * Builds a strictly parameterized PostgreSQL 18 query against `plane1.session_messages`.
 * Combines GIN `search_vector @@ plainto_tsquery('simple', $n)` with `ILIKE` matching
 * for mixed CJK/English recall while preserving full index utilization and SQL-injection safety.
 */
export function buildCrossSessionSearchSql(
  input: CrossSessionSearchQuery,
  options: Pick<PgCrossSessionSearchOptions, 'maxQueryLength' | 'maxTerms' | 'allowedSessionIds'> = {},
): ParameterizedSqlQuery {
  const values: unknown[] = [];
  const whereClauses: string[] = [];
  const maxQueryLength = clampPositiveInt(options.maxQueryLength, DEFAULT_MAX_QUERY_LENGTH);
  const maxTerms = clampPositiveInt(options.maxTerms, DEFAULT_MAX_QUERY_TERMS);

  const pushParam = (val: unknown): string => {
    values.push(val);
    return `$${values.length}`;
  };

  if (options.allowedSessionIds !== undefined) {
    whereClauses.push(`session_id = ANY(${pushParam(normalizeAllowedSessionIds(options.allowedSessionIds))}::text[])`);
  }

  let rankExpr = '1.0::double precision';
  const sanitizedQuery = sanitizeText(input.query ?? '').trim().slice(0, maxQueryLength).trim();
  if (sanitizedQuery.length > 0) {
    const rawTerms = sanitizedQuery.split(/\s+/).filter(Boolean);
    const seen = new Set<string>();
    const terms: string[] = [];
    for (const term of rawTerms) {
      const lower = term.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      terms.push(term);
      if (terms.length >= maxTerms) break;
    }

    const tsParamValue = rawTerms.length > maxTerms ? terms.join(' ') : sanitizedQuery;
    const tsParam = pushParam(tsParamValue);
    rankExpr = `ts_rank_cd(search_vector, plainto_tsquery('simple', ${tsParam}))`;

    const termClauses: string[] = [];
    for (const term of terms) {
      const termTsParam = pushParam(term);
      const termLikeParam = pushParam(`%${term.replace(/[%_\\]/g, '\\$&')}%`);
      termClauses.push(
        `(search_vector @@ plainto_tsquery('simple', ${termTsParam}) OR content ILIKE ${termLikeParam} ESCAPE '\\' OR repo_slug ILIKE ${termLikeParam} ESCAPE '\\')`,
      );
    }
    whereClauses.push(`(${termClauses.join(' AND ')})`);
  } else if (input.query !== undefined) {
    whereClauses.push('FALSE');
  }

  const botIds = sanitizeArrayFilter(input.botId, input.botIds);
  if (botIds.length > 0) {
    whereClauses.push(`bot_id = ANY(${pushParam(botIds)}::text[])`);
  }

  const repoSlugs = sanitizeArrayFilter(input.repoSlug, input.repoSlugs);
  if (repoSlugs.length > 0) {
    whereClauses.push(`repo_slug = ANY(${pushParam(repoSlugs)}::text[])`);
  }

  if (input.sessionId !== undefined) whereClauses.push(`session_id = ${pushParam(sanitizeText(input.sessionId))}`);
  if (input.runId !== undefined) whereClauses.push(`run_id = ${pushParam(sanitizeText(input.runId))}`);
  if (input.taskId !== undefined) whereClauses.push(`task_id = ${pushParam(sanitizeText(input.taskId))}`);
  if (input.role !== undefined) whereClauses.push(`role = ${pushParam(sanitizeText(input.role))}`);
  if (input.fromTime !== undefined) {
    whereClauses.push(`occurred_at >= ${pushParam(toIsoTimestamp(input.fromTime, 'fromTime'))}::timestamptz`);
  }
  if (input.toTime !== undefined) {
    whereClauses.push(`occurred_at <= ${pushParam(toIsoTimestamp(input.toTime, 'toTime'))}::timestamptz`);
  }
  if (input.hasToolTrace === true) whereClauses.push(`jsonb_array_length(tool_trace) > 0`);
  if (input.hasScreenshots === true) whereClauses.push(`jsonb_array_length(screenshot_refs) > 0`);
  if (input.hasRevocations === true) whereClauses.push(`jsonb_array_length(revocation_events) > 0`);

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const limitParam = pushParam(clampLimit(input.limit));
  const offsetParam = pushParam(clampOffset(input.offset));

  const text = [
    'SELECT',
    '  id,',
    '  session_id,',
    '  run_id,',
    '  task_id,',
    '  bot_id,',
    '  repo_slug,',
    '  role,',
    '  content,',
    '  tool_trace,',
    '  screenshot_refs,',
    '  revocation_events,',
    '  policy_epoch,',
    '  occurred_at,',
    `  ${rankExpr} AS search_rank,`,
    '  COUNT(*) OVER()::int AS total_count',
    'FROM plane1.session_messages',
    whereSql,
    'ORDER BY search_rank DESC, occurred_at DESC, id ASC',
    `LIMIT ${limitParam} OFFSET ${offsetParam};`,
  ]
    .filter(Boolean)
    .join('\n');

  return { text, values };
}

export function buildSessionTimelineSql(sessionId: string): ParameterizedSqlQuery {
  return {
    text: [
      'SELECT',
      '  id,',
      '  session_id,',
      '  run_id,',
      '  task_id,',
      '  bot_id,',
      '  repo_slug,',
      '  role,',
      '  content,',
      '  tool_trace,',
      '  screenshot_refs,',
      '  revocation_events,',
      '  policy_epoch,',
      '  occurred_at',
      'FROM plane1.session_messages',
      'WHERE session_id = $1',
      'ORDER BY occurred_at ASC, id ASC;',
    ].join('\n'),
    values: [sanitizeText(sessionId)],
  };
}
