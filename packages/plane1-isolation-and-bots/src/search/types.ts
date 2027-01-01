export type SessionMessageRole = 'user' | 'assistant' | 'tool' | 'system' | 'revocation';

export interface ToolTraceEntry {
  toolName: string;
  callId: string;
  status: 'ok' | 'error' | 'blocked';
  argsSummary: string;
  durationMs: number;
  executedAt: string;
}

export interface ScreenshotRef {
  id: string;
  relativePath: string;
  sha256: string;
  caption: string;
  capturedAt: string;
}

export interface RevocationEventEntry {
  controlEpoch: number;
  policyEpoch: number;
  reason: string;
  actorId: string;
  revokedAt: string;
}

export interface SessionMessageRecord {
  id: string;
  sessionId: string;
  runId: string | null;
  taskId: string | null;
  botId: string;
  repoSlug: string;
  role: SessionMessageRole;
  content: string;
  toolTrace: ToolTraceEntry[];
  screenshotRefs: ScreenshotRef[];
  revocationEvents: RevocationEventEntry[];
  policyEpoch: number;
  occurredAt: string;
}

export interface CrossSessionSearchQuery {
  /** Free-text keyword query supporting mixed Chinese and English terms */
  query?: string;
  botId?: string;
  botIds?: string[];
  repoSlug?: string;
  repoSlugs?: string[];
  sessionId?: string;
  runId?: string;
  taskId?: string;
  role?: SessionMessageRole;
  fromTime?: string | Date;
  toTime?: string | Date;
  hasToolTrace?: boolean;
  hasScreenshots?: boolean;
  hasRevocations?: boolean;
  limit?: number;
  offset?: number;
}

export interface CrossSessionSearchHit {
  message: SessionMessageRecord;
  score: number;
  matchedTerms: string[];
}

export interface CrossSessionSearchResult {
  total: number;
  hits: CrossSessionSearchHit[];
  degraded?: boolean;
  source?: 'pg' | 'memory_fallback';
  degradedReason?: string;
}

export interface SessionTraceTimeline {
  sessionId: string;
  botIds: string[];
  repoSlugs: string[];
  messages: SessionMessageRecord[];
  toolTraceCount: number;
  screenshotCount: number;
  revocationEventCount: number;
  degraded?: boolean;
  source?: 'pg' | 'memory_fallback';
  degradedReason?: string;
}

export interface PgCrossSessionSearchOptions {
  maxQueryLength?: number;
  maxTerms?: number;
  /** Session IDs authorized by the caller's tenant/workspace policy. Omit only for a single scope. */
  allowedSessionIds?: readonly string[];
  fallbackService?: {
    search(input: CrossSessionSearchQuery): CrossSessionSearchResult;
    /** Apply the authorized session scope before counting or paginating. */
    searchInSessions?(input: CrossSessionSearchQuery, allowedSessionIds: ReadonlySet<string>): CrossSessionSearchResult;
    getSessionTimeline(sessionId: string): SessionTraceTimeline;
  };
}

export interface ParameterizedSqlQuery {
  text: string;
  values: unknown[];
}

export interface PgQueryable {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[] }>;
}
