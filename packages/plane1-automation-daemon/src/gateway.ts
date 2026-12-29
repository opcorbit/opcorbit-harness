import crypto from 'node:crypto';
import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  GatewaySecurityError,
  PLANE1,
  systemClock,
  type AutomationPlane,
  type Clock,
} from './types.js';

export type InboundSource = 'github' | 'alert_webhook';

export type VerifiedEventKind =
  | 'github.pr_merged'
  | 'github.issues.labeled'
  | 'alert.triggered';

export type AlertAuthMode =
  | 'hmac'
  | 'bearer'
  | 'hmac_or_bearer'
  | 'hmac_and_bearer';

export interface VerifiedInboundEvent {
  readonly plane: AutomationPlane;
  readonly source: InboundSource;
  readonly eventKind: VerifiedEventKind;
  readonly deliveryId: string;
  /** Cryptographic fingerprint strictly bound to HMAC-verified content (never unsigned headers). */
  readonly signedFingerprint: string;
  readonly idempotencyKey: string;
  readonly eventTimestampMs: number;
  readonly eventTimestampIso: string;
  readonly receivedAtMs: number;
  readonly bodySha256: string;
  readonly summary: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
}

export interface GatewayAuditEvent {
  readonly auditId: string;
  readonly timestampMs: number;
  readonly timestampIso: string;
  readonly plane: AutomationPlane;
  readonly route: string;
  readonly source: InboundSource | 'unknown';
  readonly deliveryId: string | null;
  readonly remoteAddress: string | null;
  readonly outcome: 'accepted' | 'ignored' | 'rejected';
  readonly statusCode: number;
  readonly reason: string;
  readonly bodySha256: string | null;
}

export interface InboundDedupRecord {
  readonly source: InboundSource;
  readonly deliveryId: string;
  readonly plane: AutomationPlane;
  readonly eventKind: string;
  readonly requestTimestampMs: number;
  readonly bodySha256: string;
  readonly receivedAtMs: number;
  readonly expiresAtMs: number;
}

export interface InboundDedupClaimResult {
  readonly claimed: boolean;
  readonly existing?: InboundDedupRecord;
}

export interface InboundDedupStore {
  tryClaim(record: InboundDedupRecord): Promise<InboundDedupClaimResult>;
  tryClaimAll?(
    records: readonly InboundDedupRecord[],
  ): Promise<InboundDedupClaimResult>;
  pruneExpired?(nowMs: number): Promise<number>;
}

export class InMemoryInboundDedupStore implements InboundDedupStore {
  private readonly records = new Map<string, InboundDedupRecord>();

  async tryClaim(record: InboundDedupRecord): Promise<InboundDedupClaimResult> {
    const key = `${record.source}:${record.deliveryId}`;
    const existing = this.records.get(key);
    if (existing && existing.expiresAtMs > record.receivedAtMs) {
      return { claimed: false, existing };
    }
    this.records.set(key, record);
    return { claimed: true };
  }

  async tryClaimAll(
    records: readonly InboundDedupRecord[],
  ): Promise<InboundDedupClaimResult> {
    for (const record of records) {
      const key = `${record.source}:${record.deliveryId}`;
      const existing = this.records.get(key);
      if (existing && existing.expiresAtMs > record.receivedAtMs) {
        return { claimed: false, existing };
      }
    }
    for (const record of records) {
      const key = `${record.source}:${record.deliveryId}`;
      this.records.set(key, record);
    }
    return { claimed: true };
  }

  async pruneExpired(nowMs: number): Promise<number> {
    let removed = 0;
    for (const [key, entry] of this.records.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.records.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.records.size;
  }
}

export interface PgDedupExecutor {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[] }>;
}

/**
 * PostgreSQL 18 `plane1.inbound_dedup` adapter matching
 * `sql/001_plane1_automation_leases.sql`.
 */
export class PostgresInboundDedupStore implements InboundDedupStore {
  constructor(private readonly db: PgDedupExecutor) {}

  async tryClaim(record: InboundDedupRecord): Promise<InboundDedupClaimResult> {
    const inserted = await this.db.query<{ delivery_id: string }>(
      `INSERT INTO plane1.inbound_dedup (
         source,
         delivery_id,
         plane,
         event_kind,
         request_timestamp,
         body_sha256,
         received_at,
         expires_at
       ) VALUES ($1, $2, 'plane1', $3, $4, $5, $6, $7)
       ON CONFLICT (source, delivery_id) DO NOTHING
       RETURNING delivery_id`,
      [
        record.source,
        record.deliveryId,
        record.eventKind,
        new Date(record.requestTimestampMs).toISOString(),
        record.bodySha256,
        new Date(record.receivedAtMs).toISOString(),
        new Date(record.expiresAtMs).toISOString(),
      ],
    );

    if (inserted.rows.length > 0) {
      return { claimed: true };
    }
    return { claimed: false };
  }

  async tryClaimAll(
    records: readonly InboundDedupRecord[],
  ): Promise<InboundDedupClaimResult> {
    if (records.length === 0) {
      return { claimed: true };
    }
    if (records.length === 1) {
      return this.tryClaim(records[0]!);
    }
    const sources = records.map((r) => r.source);
    const deliveryIds = records.map((r) => r.deliveryId);
    const eventKinds = records.map((r) => r.eventKind);
    const requestTimestamps = records.map((r) =>
      new Date(r.requestTimestampMs).toISOString(),
    );
    const bodyHashes = records.map((r) => r.bodySha256);
    const receivedAts = records.map((r) =>
      new Date(r.receivedAtMs).toISOString(),
    );
    const expiresAts = records.map((r) => new Date(r.expiresAtMs).toISOString());

    const res = await this.db.query<{ delivery_id: string }>(
      `WITH incoming(source, delivery_id, event_kind, request_timestamp, body_sha256, received_at, expires_at) AS (
         SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::timestamptz[], $5::text[], $6::timestamptz[], $7::timestamptz[])
       ),
       conflict_check AS (
         SELECT 1 FROM plane1.inbound_dedup d
         JOIN incoming i ON d.source = i.source AND d.delivery_id = i.delivery_id
         WHERE d.expires_at > i.received_at
         LIMIT 1
       ),
       inserted AS (
         INSERT INTO plane1.inbound_dedup (
           source, delivery_id, plane, event_kind, request_timestamp, body_sha256, received_at, expires_at
         )
         SELECT source, delivery_id, 'plane1', event_kind, request_timestamp, body_sha256, received_at, expires_at
         FROM incoming
         WHERE NOT EXISTS (SELECT 1 FROM conflict_check)
         ON CONFLICT (source, delivery_id) DO NOTHING
         RETURNING delivery_id
       )
       SELECT delivery_id FROM inserted`,
      [
        sources,
        deliveryIds,
        eventKinds,
        requestTimestamps,
        bodyHashes,
        receivedAts,
        expiresAts,
      ],
    );
    return { claimed: res.rows.length === records.length };
  }

  async pruneExpired(nowMs: number): Promise<number> {
    const res = await this.db.query<{ delivery_id: string }>(
      `DELETE FROM plane1.inbound_dedup WHERE expires_at <= $1 RETURNING delivery_id`,
      [new Date(nowMs).toISOString()],
    );
    return res.rows.length;
  }
}

export interface SignedInboundGatewayOptions {
  /**
   * MUST be `127.0.0.1` (zero public bind; expose externally ONLY via Tailscale
   * Funnel or Cloudflare Tunnel).
   */
  readonly host?: string;
  /** Port to listen on (`0` selects an ephemeral loopback port). */
  readonly port: number;
  /** Shared HMAC-SHA256 secret for `POST /webhooks/github`. */
  readonly githubWebhookSecret?: string;
  /** Allowed issue labels for `issues.labeled` (default `['status/orca-queue']`). */
  readonly allowedGitHubIssueLabels?: readonly string[];
  /** Shared HMAC-SHA256 secret for `POST /webhooks/alerts` (Flashduty-style). */
  readonly alertWebhookHmacSecret?: string;
  /** Shared Bearer token for `POST /webhooks/alerts` (Flashduty-style). */
  readonly alertWebhookBearerToken?: string;
  /** Authentication policy for `POST /webhooks/alerts`. */
  readonly alertAuthMode?: AlertAuthMode;
  /** Allowed clock skew / replay window in ms (default `300_000` = ±5 min). */
  readonly replayWindowMs?: number;
  /** Dedup retention TTL in ms (default `86_400_000` = 24 hours). */
  readonly dedupTtlMs?: number;
  /** Maximum accepted raw request body in bytes (default `1_048_576` = 1 MiB). */
  readonly maxBodyBytes?: number;
  readonly clock?: Clock;
  readonly dedupStore?: InboundDedupStore;
  readonly onVerifiedEvent: (
    event: VerifiedInboundEvent,
  ) => Promise<void> | void;
  readonly onAuditEvent?: (event: GatewayAuditEvent) => void;
}

export interface BoundGatewayAddress {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly baseUrl: string;
}

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000; // ±5 minutes
export const DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/i;
const SAFE_ID_REGEX = /^[a-zA-Z0-9._:@/-]{1,200}$/;

export function sha256Hex(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Constant-time equality comparison for 64-character hex SHA-256 digests.
 */
export function timingSafeEqualHexDigest(
  expectedHex: string,
  providedHex: string,
): boolean {
  if (
    !HEX_SHA256_REGEX.test(expectedHex) ||
    !HEX_SHA256_REGEX.test(providedHex)
  ) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedHex, 'hex');
  if (expectedBuf.length !== 32 || providedBuf.length !== 32) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Constant-time equality comparison for arbitrary secret strings (such as
 * Bearer tokens) using fixed-width SHA-256 digests plus byte-length equality.
 */
export function timingSafeEqualSecret(
  expectedSecret: string,
  providedSecret: string,
): boolean {
  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  const providedBuf = Buffer.from(providedSecret, 'utf8');
  const expectedHash = crypto.createHash('sha256').update(expectedBuf).digest();
  const providedHash = crypto.createHash('sha256').update(providedBuf).digest();
  const hashesMatch = crypto.timingSafeEqual(expectedHash, providedHash);
  return hashesMatch && expectedBuf.length === providedBuf.length;
}

export function signGitHubPayload(
  secret: string,
  rawBody: Buffer | string,
): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyGitHubSignature(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const providedHex = signatureHeader.slice('sha256='.length);
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  return timingSafeEqualHexDigest(expectedHex, providedHex);
}

export function signAlertPayload(
  secret: string,
  timestampRaw: string | number,
  rawBody: Buffer | string,
): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${String(timestampRaw)}.${bodyStr}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyAlertSignature(
  secret: string,
  timestampRaw: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader) {
    return false;
  }
  const providedHex = signatureHeader.startsWith('sha256=')
    ? signatureHeader.slice('sha256='.length)
    : signatureHeader;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampRaw}.${rawBody.toString('utf8')}`, 'utf8')
    .digest('hex');
  return timingSafeEqualHexDigest(expectedHex, providedHex);
}

export function verifyBearerTokenConstantTime(
  expectedToken: string,
  authorizationHeader: string | undefined,
): boolean {
  if (!authorizationHeader) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    return false;
  }
  return timingSafeEqualSecret(expectedToken, match[1].trim());
}

function getSingleHeader(
  headers: IncomingHttpHeaders,
  name: string,
): { ok: true; value: string | undefined } | { ok: false; reason: string } {
  const raw = headers[name.toLowerCase()];
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (Array.isArray(raw)) {
    return { ok: false, reason: `duplicate_header_${name.toLowerCase()}` };
  }
  const trimmed = raw.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    return { ok: false, reason: `forged_header_${name.toLowerCase()}` };
  }
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

function getFirstSingleHeader(
  headers: IncomingHttpHeaders,
  names: readonly string[],
): { ok: true; value: string | undefined } | { ok: false; reason: string } {
  let resolved: string | undefined;
  for (const name of names) {
    const result = getSingleHeader(headers, name);
    if (!result.ok) {
      return result;
    }
    if (resolved === undefined && result.value !== undefined) {
      resolved = result.value;
    }
  }
  return { ok: true, value: resolved };
}

function parseTimestampMs(raw: string | number | undefined): number | null {
  if (raw === undefined) {
    return null;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      return null;
    }
    return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^\d{10}(?:\.\d+)?$/.test(trimmed)) {
    return Math.trunc(Number.parseFloat(trimmed) * 1000);
  }
  if (/^\d{13}$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractDeclaredPlane(
  headers: IncomingHttpHeaders,
  payload: Record<string, unknown>,
): { valid: true; plane: AutomationPlane } | { valid: false; received: unknown } {
  const headerPlaneResult = getSingleHeader(headers, 'x-opcorbit-plane');
  if (!headerPlaneResult.ok) {
    return { valid: false, received: headerPlaneResult.reason };
  }

  const candidates: unknown[] = [];
  if (headerPlaneResult.value !== undefined) {
    candidates.push(headerPlaneResult.value);
  }
  if ('plane' in payload && payload.plane !== undefined) {
    candidates.push(payload.plane);
  }
  if ('target_plane' in payload && payload.target_plane !== undefined) {
    candidates.push(payload.target_plane);
  }
  if ('targetPlane' in payload && payload.targetPlane !== undefined) {
    candidates.push(payload.targetPlane);
  }
  if (isPlainObject(payload.metadata) && payload.metadata.plane !== undefined) {
    candidates.push(payload.metadata.plane);
  }

  for (const candidate of candidates) {
    if (candidate !== PLANE1) {
      return { valid: false, received: candidate };
    }
  }
  return { valid: true, plane: PLANE1 };
}

class BodyTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`Request body exceeded maximum allowed size of ${limitBytes} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

async function readBoundedBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<Buffer> {
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader !== undefined) {
    const rawLen = Array.isArray(contentLengthHeader)
      ? contentLengthHeader[0]
      : contentLengthHeader;
    const declaredLength = rawLen ? Number.parseInt(rawLen, 10) : NaN;
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      req.resume();
      throw new BodyTooLargeError(maxBodyBytes);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;

  return new Promise<Buffer>((resolve, reject) => {
    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      if (!exceeded) {
        chunks.push(buf);
      }
    });

    req.on('end', () => {
      if (exceeded) {
        reject(new BodyTooLargeError(maxBodyBytes));
        return;
      }
      resolve(Buffer.concat(chunks, totalBytes));
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

/**
 * R3-02 Signed Inbound Webhook & GitHub Gateway.
 *
 * - Strictly binds ONLY to `127.0.0.1` (zero direct public exposure).
 * - Constant-time HMAC-SHA256 (`X-Hub-Signature-256`, Flashduty alert HMAC) and
 *   Bearer verification via `crypto.timingSafeEqual`.
 * - Enforces ±5 min timestamp replay window, deliveryId/eventId deduplication,
 *   1 MiB hard body cap, strict `plane === 'plane1'` isolation, and full audit logging.
 */
export class SignedInboundGateway {
  private readonly host = '127.0.0.1' as const;
  private readonly requestedPort: number;
  private readonly githubWebhookSecret?: string;
  private readonly allowedGitHubIssueLabels: ReadonlySet<string>;
  private readonly alertWebhookHmacSecret?: string;
  private readonly alertWebhookBearerToken?: string;
  private readonly alertAuthMode: AlertAuthMode;
  private readonly replayWindowMs: number;
  private readonly dedupTtlMs: number;
  private readonly maxBodyBytes: number;
  private readonly clock: Clock;
  private readonly dedupStore: InboundDedupStore;
  private readonly onVerifiedEvent: (
    event: VerifiedInboundEvent,
  ) => Promise<void> | void;
  private readonly onAuditEvent?: (event: GatewayAuditEvent) => void;

  private readonly auditLog: GatewayAuditEvent[] = [];
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options: SignedInboundGatewayOptions) {
    const requestedHost = options.host ?? '127.0.0.1';
    if (requestedHost !== '127.0.0.1') {
      throw new GatewaySecurityError(
        `SignedInboundGateway MUST bind exclusively to 127.0.0.1 (refused "${requestedHost}")`,
      );
    }
    if (
      !Number.isInteger(options.port) ||
      options.port < 0 ||
      options.port > 65535
    ) {
      throw new GatewaySecurityError(
        `Invalid gateway port: ${String(options.port)}`,
      );
    }

    this.requestedPort = options.port;
    this.githubWebhookSecret = options.githubWebhookSecret;
    this.allowedGitHubIssueLabels = new Set(
      options.allowedGitHubIssueLabels ?? ['status/orca-queue'],
    );
    this.alertWebhookHmacSecret = options.alertWebhookHmacSecret;
    this.alertWebhookBearerToken = options.alertWebhookBearerToken;

    if (options.alertAuthMode) {
      this.alertAuthMode = options.alertAuthMode;
    } else if (
      this.alertWebhookHmacSecret &&
      this.alertWebhookBearerToken
    ) {
      this.alertAuthMode = 'hmac_or_bearer';
    } else if (this.alertWebhookBearerToken) {
      this.alertAuthMode = 'bearer';
    } else {
      this.alertAuthMode = 'hmac';
    }

    this.replayWindowMs = Math.max(
      1_000,
      options.replayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS,
    );
    this.dedupTtlMs = Math.max(
      this.replayWindowMs * 2,
      options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS,
    );
    this.maxBodyBytes = Math.max(
      1024,
      options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    );
    this.clock = options.clock ?? systemClock;
    this.dedupStore = options.dedupStore ?? new InMemoryInboundDedupStore();
    this.onVerifiedEvent = options.onVerifiedEvent;
    this.onAuditEvent = options.onAuditEvent;
  }

  getAddress(): BoundGatewayAddress | null {
    if (this.boundPort === null) {
      return null;
    }
    return {
      host: this.host,
      port: this.boundPort,
      baseUrl: `http://${this.host}:${this.boundPort}`,
    };
  }

  getAuditEvents(): readonly GatewayAuditEvent[] {
    return [...this.auditLog];
  }

  async start(): Promise<BoundGatewayAddress> {
    if (this.server && this.boundPort !== null) {
      return this.getAddress()!;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address !== 'object') {
      server.close();
      throw new GatewaySecurityError('Failed to resolve bound loopback address');
    }

    this.server = server;
    this.boundPort = address.port;
    return this.getAddress()!;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const route = (req.url ?? '/').split('?')[0] ?? '/';
    const remoteAddress = req.socket.remoteAddress ?? null;

    if (req.method === 'GET' && route === '/healthz') {
      this.sendJson(res, 200, {
        ok: true,
        plane: PLANE1,
        bind: this.host,
        port: this.boundPort,
      });
      return;
    }

    if (route !== '/webhooks/github' && route !== '/webhooks/alerts') {
      this.reject(res, {
        route,
        source: 'unknown',
        deliveryId: null,
        remoteAddress,
        statusCode: 404,
        reason: 'route_not_found',
        bodySha256: null,
      });
      return;
    }

    const source: InboundSource =
      route === '/webhooks/github' ? 'github' : 'alert_webhook';

    if (req.method !== 'POST') {
      this.reject(res, {
        route,
        source,
        deliveryId: null,
        remoteAddress,
        statusCode: 405,
        reason: 'method_not_allowed',
        bodySha256: null,
      });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBoundedBody(req, this.maxBodyBytes);
    } catch (error: unknown) {
      if (error instanceof BodyTooLargeError) {
        this.reject(res, {
          route,
          source,
          deliveryId: null,
          remoteAddress,
          statusCode: 413,
          reason: 'body_too_large',
          bodySha256: null,
        });
        return;
      }
      this.reject(res, {
        route,
        source,
        deliveryId: null,
        remoteAddress,
        statusCode: 400,
        reason: 'body_read_failed',
        bodySha256: null,
      });
      return;
    }

    const bodySha256 = sha256Hex(rawBody);
    if (source === 'github') {
      await this.handleGitHubWebhook(req, res, route, remoteAddress, rawBody, bodySha256);
    } else {
      await this.handleAlertWebhook(req, res, route, remoteAddress, rawBody, bodySha256);
    }
  }

  private async handleGitHubWebhook(
    req: IncomingMessage,
    res: ServerResponse,
    route: string,
    remoteAddress: string | null,
    rawBody: Buffer,
    bodySha256: string,
  ): Promise<void> {
    const deliveryHeader = getSingleHeader(req.headers, 'x-github-delivery');
    const deliveryId = deliveryHeader.ok ? deliveryHeader.value ?? null : null;

    if (!this.githubWebhookSecret) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId,
        remoteAddress,
        statusCode: 403,
        reason: 'github_webhook_not_configured',
        bodySha256,
      });
      return;
    }

    // 1. Validate required GitHub security headers & constant-time HMAC-SHA256 FIRST
    //    so unauthenticated callers cannot pollute dedup state or trigger JSON parsing.
    const sigHeader = getSingleHeader(req.headers, 'x-hub-signature-256');
    const eventHeader = getSingleHeader(req.headers, 'x-github-event');
    const tsHeader = getSingleHeader(req.headers, 'x-webhook-timestamp');

    if (
      !sigHeader.ok ||
      !eventHeader.ok ||
      !deliveryHeader.ok ||
      !tsHeader.ok
    ) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId,
        remoteAddress,
        statusCode: 401,
        reason: 'forged_or_duplicate_headers',
        bodySha256,
      });
      return;
    }

    if (!sigHeader.value) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId,
        remoteAddress,
        statusCode: 401,
        reason: 'missing_github_signature',
        bodySha256,
      });
      return;
    }

    if (!verifyGitHubSignature(this.githubWebhookSecret, rawBody, sigHeader.value)) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId,
        remoteAddress,
        statusCode: 401,
        reason: 'invalid_github_signature',
        bodySha256,
      });
      return;
    }

    if (!deliveryHeader.value || !SAFE_ID_REGEX.test(deliveryHeader.value)) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId,
        remoteAddress,
        statusCode: 401,
        reason: 'missing_or_invalid_delivery_id',
        bodySha256,
      });
      return;
    }

    if (!eventHeader.value) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 401,
        reason: 'missing_github_event_header',
        bodySha256,
      });
      return;
    }

    // 2. Parse JSON payload
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 400,
        reason: 'invalid_json_payload',
        bodySha256,
      });
      return;
    }

    if (!isPlainObject(parsedPayload)) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 400,
        reason: 'payload_must_be_json_object',
        bodySha256,
      });
      return;
    }

    // 3. Enforce strict Plane 1 isolation (reject any cross-plane payload or header)
    const planeCheck = extractDeclaredPlane(req.headers, parsedPayload);
    if (!planeCheck.valid) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 403,
        reason: 'cross_plane_rejected',
        bodySha256,
      });
      return;
    }

    // 4. Enforce ±5 minute replay timestamp window.
    //    Security invariant: GitHub X-Hub-Signature-256 covers rawBody, NOT
    //    custom headers. Therefore, when the HMAC-signed payload carries a
    //    timestamp, validate it strictly AND also reject if an explicit header
    //    timestamp is outside the window (preventing header-spoofed replay of
    //    old signed deliveries).
    const prObj = isPlainObject(parsedPayload.pull_request)
      ? parsedPayload.pull_request
      : null;
    const issueObj = isPlainObject(parsedPayload.issue)
      ? parsedPayload.issue
      : null;
    const signedPayloadTsRaw =
      (typeof prObj?.merged_at === 'string' ? prObj.merged_at : undefined) ??
      (typeof prObj?.updated_at === 'string' ? prObj.updated_at : undefined) ??
      (typeof issueObj?.updated_at === 'string'
        ? issueObj.updated_at
        : undefined) ??
      (typeof parsedPayload.timestamp === 'string' ||
      typeof parsedPayload.timestamp === 'number'
        ? parsedPayload.timestamp
        : undefined);

    const headerTsMs =
      tsHeader.value !== undefined ? parseTimestampMs(tsHeader.value) : null;
    const payloadTsMs =
      signedPayloadTsRaw !== undefined
        ? parseTimestampMs(signedPayloadTsRaw)
        : null;

    if (tsHeader.value !== undefined && headerTsMs === null) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 401,
        reason: 'missing_or_invalid_timestamp',
        bodySha256,
      });
      return;
    }

    const eventTimestampMs = payloadTsMs ?? headerTsMs;
    if (eventTimestampMs === null) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 401,
        reason: 'missing_or_invalid_timestamp',
        bodySha256,
      });
      return;
    }

    const nowMs = this.clock.now();
    const payloadOutOfWindow =
      payloadTsMs !== null && Math.abs(nowMs - payloadTsMs) > this.replayWindowMs;
    const headerOutOfWindow =
      headerTsMs !== null && Math.abs(nowMs - headerTsMs) > this.replayWindowMs;
    if (payloadOutOfWindow || headerOutOfWindow) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 403,
        reason: 'timestamp_out_of_window',
        bodySha256,
      });
      return;
    }

    // 5. Normalize supported GitHub trigger events (pr_merged & issues.labeled)
    const normalized = this.normalizeGitHubEvent(
      eventHeader.value,
      parsedPayload,
    );
    if (normalized.status === 'unsupported') {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 403,
        reason: normalized.reason,
        bodySha256,
      });
      return;
    }
    if (normalized.status === 'ignored') {
      this.recordAudit({
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        outcome: 'ignored',
        statusCode: 202,
        reason: normalized.reason,
        bodySha256,
      });
      this.sendJson(res, 202, {
        accepted: false,
        ignored: true,
        plane: PLANE1,
        reason: normalized.reason,
      });
      return;
    }

    // 6. Atomic HMAC-bound replay deduplication.
    //    Security invariant (P0-1): GitHub X-Hub-Signature-256 covers ONLY rawBody,
    //    NOT X-GitHub-Delivery. Claiming the HMAC-covered bodySha256 key alongside
    //    the delivery header ensures tampering X-GitHub-Delivery on a replayed
    //    signed body ALWAYS returns 409 Conflict and never re-dispatches.
    const signedFingerprint = `github:${normalized.eventKind}:${bodySha256}`;
    const dedupRecords: InboundDedupRecord[] = [
      {
        source: 'github',
        deliveryId: `signed:${bodySha256}`,
        plane: PLANE1,
        eventKind: normalized.eventKind,
        requestTimestampMs: eventTimestampMs,
        bodySha256,
        receivedAtMs: nowMs,
        expiresAtMs: nowMs + this.dedupTtlMs,
      },
      {
        source: 'github',
        deliveryId: `delivery:${deliveryHeader.value}`,
        plane: PLANE1,
        eventKind: normalized.eventKind,
        requestTimestampMs: eventTimestampMs,
        bodySha256,
        receivedAtMs: nowMs,
        expiresAtMs: nowMs + this.dedupTtlMs,
      },
    ];
    const dedupResult = await this.claimDedupRecords(dedupRecords);
    if (!dedupResult.claimed) {
      this.reject(res, {
        route,
        source: 'github',
        deliveryId: deliveryHeader.value,
        remoteAddress,
        statusCode: 409,
        reason: 'duplicate_delivery_id',
        bodySha256,
      });
      return;
    }

    const event: VerifiedInboundEvent = {
      plane: PLANE1,
      source: 'github',
      eventKind: normalized.eventKind,
      deliveryId: deliveryHeader.value,
      signedFingerprint,
      idempotencyKey: `${PLANE1}:${signedFingerprint}`,
      eventTimestampMs,
      eventTimestampIso: new Date(eventTimestampMs).toISOString(),
      receivedAtMs: nowMs,
      bodySha256,
      summary: normalized.summary,
      payload: parsedPayload,
    };

    await this.dispatchVerifiedEvent(res, route, remoteAddress, event);
  }

  private normalizeGitHubEvent(
    githubEvent: string,
    payload: Record<string, unknown>,
  ):
    | {
        status: 'matched';
        eventKind: Extract<
          VerifiedEventKind,
          'github.pr_merged' | 'github.issues.labeled'
        >;
        summary: Record<string, unknown>;
      }
    | { status: 'ignored'; reason: string }
    | { status: 'unsupported'; reason: string } {
    const repoObj = isPlainObject(payload.repository)
      ? payload.repository
      : null;
    const repository =
      typeof repoObj?.full_name === 'string' ? repoObj.full_name : 'unknown';

    if (githubEvent === 'pull_request') {
      const pr = isPlainObject(payload.pull_request)
        ? payload.pull_request
        : null;
      if (payload.action === 'closed' && pr?.merged === true) {
        return {
          status: 'matched',
          eventKind: 'github.pr_merged',
          summary: {
            repository,
            prNumber: pr.number ?? payload.number ?? null,
            mergeCommitSha: pr.merge_commit_sha ?? null,
            title: pr.title ?? null,
          },
        };
      }
      return { status: 'ignored', reason: 'pull_request_not_merged' };
    }

    if (githubEvent === 'issues') {
      const label = isPlainObject(payload.label) ? payload.label : null;
      const labelName = typeof label?.name === 'string' ? label.name : null;
      const issue = isPlainObject(payload.issue) ? payload.issue : null;
      if (payload.action === 'labeled' && labelName !== null) {
        if (!this.allowedGitHubIssueLabels.has(labelName)) {
          return { status: 'ignored', reason: 'issue_label_not_allowlisted' };
        }
        return {
          status: 'matched',
          eventKind: 'github.issues.labeled',
          summary: {
            repository,
            issueNumber: issue?.number ?? null,
            label: labelName,
            title: issue?.title ?? null,
          },
        };
      }
      return { status: 'ignored', reason: 'issue_action_not_labeled' };
    }

    return {
      status: 'unsupported',
      reason: `unsupported_github_event:${githubEvent}`,
    };
  }

  private async handleAlertWebhook(
    req: IncomingMessage,
    res: ServerResponse,
    route: string,
    remoteAddress: string | null,
    rawBody: Buffer,
    bodySha256: string,
  ): Promise<void> {
    const tsHeader = getFirstSingleHeader(req.headers, [
      'x-alert-timestamp',
      'x-webhook-timestamp',
    ]);
    const sigHeader = getFirstSingleHeader(req.headers, [
      'x-alert-signature',
      'x-signature-256',
    ]);
    const authHeader = getSingleHeader(req.headers, 'authorization');
    const eventIdHeader = getFirstSingleHeader(req.headers, [
      'x-event-id',
      'x-delivery-id',
    ]);

    const headerDeliveryId = eventIdHeader.ok
      ? eventIdHeader.value ?? null
      : null;

    if (!tsHeader.ok || !sigHeader.ok || !authHeader.ok || !eventIdHeader.ok) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: headerDeliveryId,
        remoteAddress,
        statusCode: 401,
        reason: 'forged_or_duplicate_headers',
        bodySha256,
      });
      return;
    }

    if (!tsHeader.value) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: headerDeliveryId,
        remoteAddress,
        statusCode: 401,
        reason: 'missing_alert_timestamp',
        bodySha256,
      });
      return;
    }

    const authCheck = this.verifyAlertAuth(
      tsHeader.value,
      rawBody,
      sigHeader.value,
      authHeader.value,
    );
    if (!authCheck.ok) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: headerDeliveryId,
        remoteAddress,
        statusCode: 401,
        reason: authCheck.reason,
        bodySha256,
      });
      return;
    }

    // Check ±5m timestamp window AFTER constant-time auth verification
    const eventTimestampMs = parseTimestampMs(tsHeader.value);
    if (eventTimestampMs === null) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: headerDeliveryId,
        remoteAddress,
        statusCode: 401,
        reason: 'invalid_alert_timestamp',
        bodySha256,
      });
      return;
    }

    const nowMs = this.clock.now();
    if (Math.abs(nowMs - eventTimestampMs) > this.replayWindowMs) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: headerDeliveryId,
        remoteAddress,
        statusCode: 403,
        reason: 'timestamp_out_of_window',
        bodySha256,
      });
      return;
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: headerDeliveryId,
        remoteAddress,
        statusCode: 400,
        reason: 'invalid_json_payload',
        bodySha256,
      });
      return;
    }

    if (!isPlainObject(parsedPayload)) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: headerDeliveryId,
        remoteAddress,
        statusCode: 400,
        reason: 'payload_must_be_json_object',
        bodySha256,
      });
      return;
    }

    // Signed body event_id/delivery_id ALWAYS takes precedence over unsigned
    // x-event-id / x-delivery-id headers (P0-1).
    const signedBodyEventId =
      typeof parsedPayload.event_id === 'string' &&
      parsedPayload.event_id.trim().length > 0
        ? parsedPayload.event_id.trim()
        : typeof parsedPayload.delivery_id === 'string' &&
            parsedPayload.delivery_id.trim().length > 0
          ? parsedPayload.delivery_id.trim()
          : null;

    if (signedBodyEventId !== null && !SAFE_ID_REGEX.test(signedBodyEventId)) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: signedBodyEventId,
        remoteAddress,
        statusCode: 401,
        reason: 'missing_or_invalid_event_id',
        bodySha256,
      });
      return;
    }

    const resolvedDeliveryId = signedBodyEventId ?? headerDeliveryId;
    if (!resolvedDeliveryId || !SAFE_ID_REGEX.test(resolvedDeliveryId)) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: resolvedDeliveryId,
        remoteAddress,
        statusCode: 401,
        reason: 'missing_or_invalid_event_id',
        bodySha256,
      });
      return;
    }

    // Reject cross-plane payloads/headers with 403 Forbidden
    const planeCheck = extractDeclaredPlane(req.headers, parsedPayload);
    if (!planeCheck.valid) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: resolvedDeliveryId,
        remoteAddress,
        statusCode: 403,
        reason: 'cross_plane_rejected',
        bodySha256,
      });
      return;
    }

    // Atomic HMAC-bound replay dedup (P0-1):
    // Always bind to HMAC-protected `${timestampRaw}.${bodySha256}` AND signed
    // body.event_id (when present), so tampering unsigned x-event-id headers
    // can NEVER bypass 409 deduplication or forge a fresh idempotencyKey.
    const signedContentDigest = sha256Hex(`${tsHeader.value}.${bodySha256}`);
    const signedFingerprint = signedBodyEventId
      ? `alert:event:${signedBodyEventId}`
      : `alert:signed:${signedContentDigest}`;

    const dedupRecords: InboundDedupRecord[] = [
      {
        source: 'alert_webhook',
        deliveryId: `signed:${signedContentDigest}`,
        plane: PLANE1,
        eventKind: 'alert.triggered',
        requestTimestampMs: eventTimestampMs,
        bodySha256,
        receivedAtMs: nowMs,
        expiresAtMs: nowMs + this.dedupTtlMs,
      },
    ];
    if (signedBodyEventId) {
      dedupRecords.push({
        source: 'alert_webhook',
        deliveryId: `event:${signedBodyEventId}`,
        plane: PLANE1,
        eventKind: 'alert.triggered',
        requestTimestampMs: eventTimestampMs,
        bodySha256,
        receivedAtMs: nowMs,
        expiresAtMs: nowMs + this.dedupTtlMs,
      });
    } else if (headerDeliveryId) {
      dedupRecords.push({
        source: 'alert_webhook',
        deliveryId: `header:${headerDeliveryId}`,
        plane: PLANE1,
        eventKind: 'alert.triggered',
        requestTimestampMs: eventTimestampMs,
        bodySha256,
        receivedAtMs: nowMs,
        expiresAtMs: nowMs + this.dedupTtlMs,
      });
    }

    const dedupResult = await this.claimDedupRecords(dedupRecords);
    if (!dedupResult.claimed) {
      this.reject(res, {
        route,
        source: 'alert_webhook',
        deliveryId: resolvedDeliveryId,
        remoteAddress,
        statusCode: 409,
        reason: 'duplicate_delivery_id',
        bodySha256,
      });
      return;
    }

    const event: VerifiedInboundEvent = {
      plane: PLANE1,
      source: 'alert_webhook',
      eventKind: 'alert.triggered',
      deliveryId: resolvedDeliveryId,
      signedFingerprint,
      idempotencyKey: `${PLANE1}:${signedFingerprint}`,
      eventTimestampMs,
      eventTimestampIso: new Date(eventTimestampMs).toISOString(),
      receivedAtMs: nowMs,
      bodySha256,
      summary: {
        provider:
          typeof parsedPayload.provider === 'string'
            ? parsedPayload.provider
            : 'generic_alert',
        severity:
          typeof parsedPayload.severity === 'string'
            ? parsedPayload.severity
            : 'info',
        title:
          typeof parsedPayload.title === 'string' ? parsedPayload.title : null,
      },
      payload: parsedPayload,
    };

    await this.dispatchVerifiedEvent(res, route, remoteAddress, event);
  }

  private verifyAlertAuth(
    timestampRaw: string,
    rawBody: Buffer,
    signatureHeader: string | undefined,
    authorizationHeader: string | undefined,
  ): { ok: true } | { ok: false; reason: string } {
    const hmacConfigured = Boolean(this.alertWebhookHmacSecret);
    const bearerConfigured = Boolean(this.alertWebhookBearerToken);

    const hmacValid =
      hmacConfigured &&
      this.alertWebhookHmacSecret !== undefined &&
      verifyAlertSignature(
        this.alertWebhookHmacSecret,
        timestampRaw,
        rawBody,
        signatureHeader,
      );

    const bearerValid =
      bearerConfigured &&
      this.alertWebhookBearerToken !== undefined &&
      verifyBearerTokenConstantTime(
        this.alertWebhookBearerToken,
        authorizationHeader,
      );

    // Defense-in-depth invariant: if a caller supplies an HMAC signature header
    // and it fails verification, NEVER fall back to Bearer.
    if (signatureHeader !== undefined && !hmacValid) {
      return { ok: false, reason: 'invalid_alert_hmac_signature' };
    }
    if (authorizationHeader !== undefined && !bearerValid && this.alertAuthMode !== 'hmac') {
      return { ok: false, reason: 'invalid_alert_bearer_token' };
    }

    switch (this.alertAuthMode) {
      case 'hmac':
        if (!hmacConfigured) {
          return { ok: false, reason: 'alert_hmac_not_configured' };
        }
        return hmacValid
          ? { ok: true }
          : { ok: false, reason: 'missing_or_invalid_alert_hmac_signature' };
      case 'bearer':
        if (!bearerConfigured) {
          return { ok: false, reason: 'alert_bearer_not_configured' };
        }
        return bearerValid
          ? { ok: true }
          : { ok: false, reason: 'missing_or_invalid_alert_bearer_token' };
      case 'hmac_and_bearer':
        if (!hmacConfigured || !bearerConfigured) {
          return { ok: false, reason: 'alert_dual_auth_not_configured' };
        }
        if (!hmacValid) {
          return { ok: false, reason: 'missing_or_invalid_alert_hmac_signature' };
        }
        if (!bearerValid) {
          return { ok: false, reason: 'missing_or_invalid_alert_bearer_token' };
        }
        return { ok: true };
      case 'hmac_or_bearer':
        if (hmacValid || bearerValid) {
          return { ok: true };
        }
        return { ok: false, reason: 'missing_alert_credentials' };
    }
  }

  private async claimDedupRecords(
    records: readonly InboundDedupRecord[],
  ): Promise<InboundDedupClaimResult> {
    if (this.dedupStore.tryClaimAll) {
      return this.dedupStore.tryClaimAll(records);
    }
    for (const record of records) {
      const res = await this.dedupStore.tryClaim(record);
      if (!res.claimed) {
        return res;
      }
    }
    return { claimed: true };
  }

  private async dispatchVerifiedEvent(
    res: ServerResponse,
    route: string,
    remoteAddress: string | null,
    event: VerifiedInboundEvent,
  ): Promise<void> {
    try {
      await this.onVerifiedEvent(event);
    } catch (error: unknown) {
      const isCrossPlane =
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === 'CROSS_PLANE_FORBIDDEN';
      this.reject(res, {
        route,
        source: event.source,
        deliveryId: event.deliveryId,
        remoteAddress,
        statusCode: isCrossPlane ? 403 : 500,
        reason: isCrossPlane
          ? 'cross_plane_handler_rejected'
          : 'handler_execution_error',
        bodySha256: event.bodySha256,
      });
      return;
    }

    this.recordAudit({
      route,
      source: event.source,
      deliveryId: event.deliveryId,
      remoteAddress,
      outcome: 'accepted',
      statusCode: 202,
      reason: 'verified',
      bodySha256: event.bodySha256,
    });

    this.sendJson(res, 202, {
      accepted: true,
      plane: PLANE1,
      source: event.source,
      eventKind: event.eventKind,
      deliveryId: event.deliveryId,
      idempotencyKey: event.idempotencyKey,
    });
  }

  private reject(
    res: ServerResponse,
    entry: {
      route: string;
      source: InboundSource | 'unknown';
      deliveryId: string | null;
      remoteAddress: string | null;
      statusCode: number;
      reason: string;
      bodySha256: string | null;
    },
  ): void {
    this.recordAudit({
      ...entry,
      outcome: 'rejected',
    });
    this.sendJson(res, entry.statusCode, {
      accepted: false,
      plane: PLANE1,
      error: entry.reason,
    });
  }

  private recordAudit(entry: Omit<GatewayAuditEvent, 'auditId' | 'timestampMs' | 'timestampIso' | 'plane'>): void {
    const timestampMs = this.clock.now();
    const auditEvent: GatewayAuditEvent = {
      auditId: crypto.randomUUID(),
      timestampMs,
      timestampIso: new Date(timestampMs).toISOString(),
      plane: PLANE1,
      ...entry,
    };
    this.auditLog.push(auditEvent);
    this.onAuditEvent?.(auditEvent);
  }

  private sendJson(
    res: ServerResponse,
    statusCode: number,
    body: Record<string, unknown>,
  ): void {
    if (res.writableEnded) {
      return;
    }
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
      'x-opcorbit-plane': PLANE1,
      ...(statusCode === 413 ? { connection: 'close' } : {}),
    });
    res.end(payload);
  }
}
