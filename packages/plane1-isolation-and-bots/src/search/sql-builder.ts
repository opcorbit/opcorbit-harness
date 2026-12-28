import type { CrossSessionSearchQuery, ParameterizedSqlQuery } from './types.js';

function toIsoTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return 50;
  return Math.max(1, Math.min(200, Math.floor(limit)));
}

function clampOffset(offset: number | undefined): number {
  if (offset === undefined) return 0;
  return Math.max(0, Math.floor(offset));
}

/**
 * Builds a strictly parameterized PostgreSQL 18 query against `plane1.session_messages`.
 * Combines GIN `search_vector @@ plainto_tsquery('simple', $n)` with `ILIKE` matching
 * for mixed CJK/English recall while preserving full index utilization and SQL-injection safety.
 */
export function buildCrossSessionSearchSql(input: CrossSessionSearchQuery): ParameterizedSqlQuery {
  const values: unknown[] = [];
  const whereClauses: string[] = [];

  const pushParam = (val: unknown): string => {
    values.push(val);
    return `$${values.length}`;
  };

  let rankExpr = '1.0::double precision';
  const trimmedQuery = input.query?.trim() ?? '';
  if (trimmedQuery.length > 0) {
    const terms = trimmedQuery.split(/\s+/).filter(Boolean);
    const tsParam = pushParam(trimmedQuery);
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
  }

  const botIds = [
    ...(input.botId ? [input.botId] : []),
    ...(input.botIds ?? []),
  ];
  if (botIds.length > 0) {
    const p = pushParam([...new Set(botIds)]);
    whereClauses.push(`bot_id = ANY(${p}::text[])`);
  }

  const repoSlugs = [
    ...(input.repoSlug ? [input.repoSlug] : []),
    ...(input.repoSlugs ?? []),
  ];
  if (repoSlugs.length > 0) {
    const p = pushParam([...new Set(repoSlugs)]);
    whereClauses.push(`repo_slug = ANY(${p}::text[])`);
  }

  if (input.sessionId) {
    whereClauses.push(`session_id = ${pushParam(input.sessionId)}`);
  }
  if (input.runId) {
    whereClauses.push(`run_id = ${pushParam(input.runId)}`);
  }
  if (input.taskId) {
    whereClauses.push(`task_id = ${pushParam(input.taskId)}`);
  }
  if (input.role) {
    whereClauses.push(`role = ${pushParam(input.role)}`);
  }
  if (input.fromTime) {
    whereClauses.push(`occurred_at >= ${pushParam(toIsoTimestamp(input.fromTime))}::timestamptz`);
  }
  if (input.toTime) {
    whereClauses.push(`occurred_at <= ${pushParam(toIsoTimestamp(input.toTime))}::timestamptz`);
  }
  if (input.hasToolTrace === true) {
    whereClauses.push(`jsonb_array_length(tool_trace) > 0`);
  }
  if (input.hasScreenshots === true) {
    whereClauses.push(`jsonb_array_length(screenshot_refs) > 0`);
  }
  if (input.hasRevocations === true) {
    whereClauses.push(`jsonb_array_length(revocation_events) > 0`);
  }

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
    `  ${rankExpr} AS search_rank`,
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
    values: [sessionId],
  };
}
