import { createHash, randomUUID } from 'node:crypto';
import {
  ResearchCitationRecordSchema,
  type ResearchCitationRecord,
} from '@contracts/extended-w3';

export class ResearchP11Error extends Error {
  readonly code:
    | 'INVALID_ALLOWLIST'
    | 'EMPTY_CANDIDATE_URLS'
    | 'RESEARCH_NOT_FOUND'
    | 'UNAUTHORIZED_URL_BLOCKED'
    | 'TENANT_ISOLATION_VIOLATION';
  readonly httpStatus: 403 | 404 | 409 | 422;

  constructor(
    code: ResearchP11Error['code'],
    message: string,
    httpStatus: 403 | 404 | 409 | 422 = 422,
  ) {
    super(message);
    this.name = 'ResearchP11Error';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ResearchAllowlistPolicy {
  tenantId: string;
  projectId: string;
  /** Exact lowercase hostnames or wildcard subdomain roots (e.g. "docs.opcorbit.cn"). */
  allowedDomains: string[];
  /** Optional strict URL prefixes (e.g. "https://docs.opcorbit.cn/public/"). */
  allowedUrlPrefixes?: string[];
  /** Controlled online fetch approval flag; defaults to true for explicitly allowlisted fixtures/sources. */
  controlledOnlineFetchApproved: boolean;
  updatedAt: string;
}

export interface ResearchFetchedClaim {
  claimText: string;
  claimKind: 'fact' | 'judgment';
  locator: string;
  excerpt: string;
  evidenceDate: string;
  /** If this claim explicitly contradicts another claim, record what it contradicts. */
  contradictsClaim?: string;
  contradictionSeverity?: 'high' | 'medium' | 'low';
}

export interface ResearchFetchedDocument {
  url: string;
  title: string;
  bodyText: string;
  evidenceDate: string;
  claims?: ResearchFetchedClaim[];
  fetchedAt?: string;
}

export type ResearchFetcher = (
  url: string,
) => Promise<ResearchFetchedDocument> | ResearchFetchedDocument;

export interface ResearchSourceItem {
  sourceId: string;
  url: string;
  domain: string;
  title: string;
  evidenceDate: string;
  contentSha256: string;
  locatorUrl: string;
  fetchStatus: 'fetched';
  fetchedAt: string;
}

export interface ResearchCitationItem {
  citationId: string;
  sourceId: string;
  url: string;
  locator: string;
  excerpt: string;
  evidenceDate: string;
  claimText: string;
  claimKind: 'fact' | 'judgment';
  contentSha256: string;
  citationRecord: ResearchCitationRecord;
}

export interface ResearchCounterEvidenceItem {
  counterEvidenceId: string;
  sourceId: string;
  url: string;
  locator: string;
  excerpt: string;
  evidenceDate: string;
  contradictsClaim: string;
  severity: 'high' | 'medium' | 'low';
}

export interface ResearchFailedFetchItem {
  url: string;
  urlAuthorized: boolean;
  networkRequestsMade: number;
  reason:
    | 'blocked_unauthorized_url'
    | 'blocked_invalid_protocol'
    | 'blocked_ssrf_private_host'
    | 'blocked_unapproved_online_fetch'
    | 'fetch_failed'
    | 'empty_content';
  errorMessage: string;
  checkedAt: string;
  citationRecord: ResearchCitationRecord | null;
}

export interface ResearchUnknownItem {
  unknownId: string;
  topic: string;
  reason: string;
  suggestedFollowUpQuery: string;
}

export interface ResearchDivergenceItem {
  divergenceId: string;
  claimText: string;
  supportingSourceIds: string[];
  counterSourceIds: string[];
  summary: string;
}

export interface ResearchAuditSummary {
  totalCandidateUrls: number;
  authorizedCount: number;
  blockedUnauthorizedCount: number;
  failedAuthorizedCount: number;
  totalOutboundRequests: number;
  unauthorizedOutboundRequests: 0;
}

export interface ResearchFollowUpRecord {
  followUpId: string;
  requestedByActorId: string;
  focusTopic: string;
  targetSourceId: string | null;
  addedUrls: string[];
  resultSummary: string;
  createdAt: string;
}

export interface ResearchRunResult {
  researchId: string;
  tenantId: string;
  projectId: string;
  conversationId: string | null;
  actorId: string;
  botId: string;
  query: string;
  version: number;
  conclusion: string;
  facts: Array<{
    statement: string;
    citationIds: string[];
    evidenceDate: string;
  }>;
  judgments: Array<{
    statement: string;
    basisCitationIds: string[];
    evidenceDate: string;
  }>;
  divergences: ResearchDivergenceItem[];
  unknowns: ResearchUnknownItem[];
  sources: ResearchSourceItem[];
  citations: ResearchCitationItem[];
  counterEvidence: ResearchCounterEvidenceItem[];
  failedFetches: ResearchFailedFetchItem[];
  blockedUnauthorizedUrls: string[];
  audit: ResearchAuditSummary;
  followUps: ResearchFollowUpRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface ExecuteResearchInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  botId?: string;
  conversationId?: string | null;
  query: string;
  candidateUrls: string[];
  /** Optional per-request allowlist override (intersected with tenant allowlist if tenant policy exists). */
  allowedDomains?: string[];
  allowedUrlPrefixes?: string[];
  controlledOnlineFetchApproved?: boolean;
  /** Optional synthetic/local documents keyed by exact URL when no custom fetcher is supplied. */
  sourceDocumentsByUrl?: Record<string, ResearchFetchedDocument>;
  /** Optional unknown topics explicitly noted as unverified gaps. */
  knownGapTopics?: string[];
  fetcher?: ResearchFetcher;
  now?: string;
}

export interface RequestFollowUpInput {
  tenantId: string;
  actorId: string;
  researchId: string;
  focusTopic: string;
  targetSourceId?: string | null;
  additionalUrls: string[];
  allowedDomains?: string[];
  allowedUrlPrefixes?: string[];
  sourceDocumentsByUrl?: Record<string, ResearchFetchedDocument>;
  fetcher?: ResearchFetcher;
  now?: string;
}

export interface UrlAuthorizationDecision {
  authorized: boolean;
  normalizedUrl: string;
  hostname: string | null;
  reason:
    | 'allowed'
    | 'blocked_invalid_protocol'
    | 'blocked_ssrf_private_host'
    | 'blocked_unapproved_online_fetch'
    | 'blocked_unauthorized_url';
  message: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '::' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.localhost')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
    return true;
  }
  return false;
}

function normalizeDomainEntry(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  if (!cleaned || !/^[a-z0-9.-]+$/.test(cleaned) || cleaned.includes('..')) {
    return null;
  }
  return cleaned;
}

function hostMatchesAllowedDomain(hostname: string, allowedDomain: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const domain = allowedDomain.toLowerCase().replace(/\.$/, '');
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Pure deterministic URL allowlist gate (US-075).
 * Runs BEFORE any network call or fetcher invocation so unauthorized URLs trigger
 * strictly ZERO outbound requests.
 */
export function evaluateUrlAuthorization(params: {
  rawUrl: string;
  allowedDomains: string[];
  allowedUrlPrefixes?: string[];
  controlledOnlineFetchApproved: boolean;
}): UrlAuthorizationDecision {
  const trimmed = params.rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      authorized: false,
      normalizedUrl: trimmed,
      hostname: null,
      reason: 'blocked_invalid_protocol',
      message: `Malformed URL blocked before fetch: ${trimmed}`,
    };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      authorized: false,
      normalizedUrl: parsed.toString(),
      hostname: parsed.hostname || null,
      reason: 'blocked_invalid_protocol',
      message: `Protocol "${parsed.protocol}" is forbidden for research fetch`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      authorized: false,
      normalizedUrl: parsed.toString(),
      hostname: parsed.hostname,
      reason: 'blocked_unauthorized_url',
      message: 'URLs with embedded credentials are strictly forbidden',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (isPrivateOrLoopbackHost(hostname)) {
    return {
      authorized: false,
      normalizedUrl: parsed.toString(),
      hostname,
      reason: 'blocked_ssrf_private_host',
      message: `Private/loopback host "${hostname}" is hard-blocked (SSRF protection)`,
    };
  }

  if (!params.controlledOnlineFetchApproved) {
    return {
      authorized: false,
      normalizedUrl: parsed.toString(),
      hostname,
      reason: 'blocked_unapproved_online_fetch',
      message: 'Controlled online fetch is not approved for this research request',
    };
  }

  const normalizedDomains = params.allowedDomains
    .map(normalizeDomainEntry)
    .filter((d): d is string => d !== null);

  const prefixes = (params.allowedUrlPrefixes ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (normalizedDomains.length === 0 && prefixes.length === 0) {
    return {
      authorized: false,
      normalizedUrl: parsed.toString(),
      hostname,
      reason: 'blocked_unauthorized_url',
      message: 'No allowlisted domains or URL prefixes configured (fail-closed)',
    };
  }

  const normalizedUrl = parsed.toString();
  const domainAllowed =
    normalizedDomains.length > 0 &&
    normalizedDomains.some((d) => hostMatchesAllowedDomain(hostname, d));
  const prefixAllowed =
    prefixes.length > 0 &&
    prefixes.some((prefix) => {
      try {
        const parsedPrefix = new URL(prefix);
        return (
          parsedPrefix.origin === parsed.origin &&
          normalizedUrl.startsWith(parsedPrefix.toString())
        );
      } catch {
        return false;
      }
    });

  // When both domains and prefixes are supplied, prefix takes stricter precedence if configured.
  const authorized =
    prefixes.length > 0
      ? prefixAllowed && (normalizedDomains.length === 0 || domainAllowed)
      : domainAllowed;

  if (!authorized) {
    return {
      authorized: false,
      normalizedUrl,
      hostname,
      reason: 'blocked_unauthorized_url',
      message: `URL "${normalizedUrl}" is outside the authorized allowlist (0 outbound requests executed)`,
    };
  }

  return {
    authorized: true,
    normalizedUrl,
    hostname,
    reason: 'allowed',
    message: 'Authorized by research allowlist',
  };
}

function buildDefaultClaimsFromDocument(
  doc: ResearchFetchedDocument,
): ResearchFetchedClaim[] {
  if (doc.claims && doc.claims.length > 0) {
    return doc.claims;
  }
  const paragraphs = doc.bodyText
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (paragraphs.length === 0) {
    return [];
  }
  return paragraphs.slice(0, 4).map((text, idx) => ({
    claimText: text.slice(0, 240),
    claimKind: idx === 0 ? 'fact' : 'judgment',
    locator: `paragraph:${idx + 1}`,
    excerpt: text.slice(0, 320),
    evidenceDate: doc.evidenceDate,
  }));
}

/**
 * US-075 (P11) Structured Citation Research Engine:
 * - Requires explicit allowlisted domains/URL prefixes before any fetch.
 * - HARD-BLOCKS unauthorized URLs with strictly ZERO outbound requests.
 * - Returns structured `sources`, `citations`, `counterEvidence`, `failedFetches`,
 *   `facts`, `judgments`, `divergences`, and `unknowns`.
 */
export class ResearchP11Engine {
  private readonly policies = new Map<string, ResearchAllowlistPolicy>();
  private readonly runs = new Map<string, ResearchRunResult>();
  private readonly tenantVersions = new Map<string, number>();

  private policyKey(tenantId: string, projectId: string): string {
    return `${tenantId}:${projectId}`;
  }

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  setAllowlistPolicy(params: {
    tenantId: string;
    projectId: string;
    allowedDomains: string[];
    allowedUrlPrefixes?: string[];
    controlledOnlineFetchApproved?: boolean;
    now?: string;
  }): { policy: ResearchAllowlistPolicy; version: number } {
    const cleanedDomains: string[] = [];
    for (const raw of params.allowedDomains) {
      const normalized = normalizeDomainEntry(raw);
      if (!normalized || isPrivateOrLoopbackHost(normalized)) {
        throw new ResearchP11Error(
          'INVALID_ALLOWLIST',
          `Invalid or private domain in allowlist: "${raw}"`,
          422,
        );
      }
      if (!cleanedDomains.includes(normalized)) {
        cleanedDomains.push(normalized);
      }
    }

    const cleanedPrefixes: string[] = [];
    for (const rawPrefix of params.allowedUrlPrefixes ?? []) {
      let parsed: URL;
      try {
        parsed = new URL(rawPrefix.trim());
      } catch {
        throw new ResearchP11Error(
          'INVALID_ALLOWLIST',
          `Invalid URL prefix in allowlist: "${rawPrefix}"`,
          422,
        );
      }
      if (
        (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
        isPrivateOrLoopbackHost(parsed.hostname)
      ) {
        throw new ResearchP11Error(
          'INVALID_ALLOWLIST',
          `Forbidden URL prefix in allowlist: "${rawPrefix}"`,
          422,
        );
      }
      cleanedPrefixes.push(parsed.toString());
    }

    const policy: ResearchAllowlistPolicy = {
      tenantId: params.tenantId,
      projectId: params.projectId,
      allowedDomains: cleanedDomains,
      allowedUrlPrefixes: cleanedPrefixes,
      controlledOnlineFetchApproved:
        params.controlledOnlineFetchApproved ?? true,
      updatedAt: params.now ?? new Date().toISOString(),
    };

    this.policies.set(this.policyKey(params.tenantId, params.projectId), policy);
    const version = this.bumpTenantVersion(params.tenantId);
    return { policy, version };
  }

  getAllowlistPolicy(
    tenantId: string,
    projectId: string,
  ): ResearchAllowlistPolicy | null {
    return this.policies.get(this.policyKey(tenantId, projectId)) ?? null;
  }

  private resolveEffectiveAllowlist(
    tenantId: string,
    projectId: string,
    requestDomains?: string[],
    requestPrefixes?: string[],
    requestApproved?: boolean,
  ): {
    allowedDomains: string[];
    allowedUrlPrefixes: string[];
    controlledOnlineFetchApproved: boolean;
  } {
    const stored = this.getAllowlistPolicy(tenantId, projectId);
    if (!stored) {
      return {
        allowedDomains: requestDomains ?? [],
        allowedUrlPrefixes: requestPrefixes ?? [],
        controlledOnlineFetchApproved: requestApproved ?? true,
      };
    }

    // Intersection semantics: a request can narrow, NEVER widen, the configured tenant/project allowlist.
    const effectiveDomains =
      requestDomains && requestDomains.length > 0
        ? requestDomains.filter((d) => {
            const norm = normalizeDomainEntry(d);
            if (!norm) return false;
            return stored.allowedDomains.some((sd) =>
              hostMatchesAllowedDomain(norm, sd),
            );
          })
        : stored.allowedDomains;

    const storedPrefixes = stored.allowedUrlPrefixes ?? [];
    const effectivePrefixes =
      requestPrefixes && requestPrefixes.length > 0
        ? storedPrefixes.length > 0
          ? requestPrefixes.filter((rp) =>
              storedPrefixes.some((sp) => rp.startsWith(sp)),
            )
          : requestPrefixes
        : storedPrefixes;

    const effectiveApproved =
      stored.controlledOnlineFetchApproved && (requestApproved ?? true);

    return {
      allowedDomains: effectiveDomains,
      allowedUrlPrefixes: effectivePrefixes,
      controlledOnlineFetchApproved: effectiveApproved,
    };
  }

  async executeResearch(
    input: ExecuteResearchInput,
  ): Promise<{ result: ResearchRunResult; version: number }> {
    const now = input.now ?? new Date().toISOString();
    if (!input.candidateUrls || input.candidateUrls.length === 0) {
      throw new ResearchP11Error(
        'EMPTY_CANDIDATE_URLS',
        'At least one candidate URL is required for structured research',
        422,
      );
    }

    const effectivePolicy = this.resolveEffectiveAllowlist(
      input.tenantId,
      input.projectId,
      input.allowedDomains,
      input.allowedUrlPrefixes,
      input.controlledOnlineFetchApproved,
    );

    const sources: ResearchSourceItem[] = [];
    const citations: ResearchCitationItem[] = [];
    const counterEvidence: ResearchCounterEvidenceItem[] = [];
    const failedFetches: ResearchFailedFetchItem[] = [];
    const blockedUnauthorizedUrls: string[] = [];
    const facts: ResearchRunResult['facts'] = [];
    const judgments: ResearchRunResult['judgments'] = [];
    const divergences: ResearchDivergenceItem[] = [];
    const unknowns: ResearchUnknownItem[] = [];

    let authorizedCount = 0;
    let blockedUnauthorizedCount = 0;
    let failedAuthorizedCount = 0;
    let totalOutboundRequests = 0;

    const fetcher: ResearchFetcher =
      input.fetcher ??
      ((url: string) => {
        const doc = input.sourceDocumentsByUrl?.[url];
        if (!doc) {
          throw new Error(
            `Controlled offline fetch: no synthetic document registered for authorized URL ${url}`,
          );
        }
        return doc;
      });

    for (const rawUrl of input.candidateUrls) {
      const decision = evaluateUrlAuthorization({
        rawUrl,
        allowedDomains: effectivePolicy.allowedDomains,
        allowedUrlPrefixes: effectivePolicy.allowedUrlPrefixes,
        controlledOnlineFetchApproved:
          effectivePolicy.controlledOnlineFetchApproved,
      });

      if (!decision.authorized) {
        // HARD-BLOCK BEFORE FETCH: strictly 0 outbound requests!
        blockedUnauthorizedCount += 1;
        blockedUnauthorizedUrls.push(decision.normalizedUrl);

        let citationRecord: ResearchCitationRecord | null = null;
        if (
          decision.reason !== 'blocked_invalid_protocol' ||
          /^https?:\/\//i.test(decision.normalizedUrl)
        ) {
          const parsedRec = ResearchCitationRecordSchema.safeParse({
            citationId: `cit_blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            tenantId: input.tenantId,
            url: decision.normalizedUrl,
            urlAuthorized: false,
            networkRequestsMade: 0,
            status: 'blocked_unauthorized_url',
            contentSha256: null,
            checkedAt: now,
          });
          if (parsedRec.success) {
            citationRecord = parsedRec.data;
          }
        }

        failedFetches.push({
          url: decision.normalizedUrl,
          urlAuthorized: false,
          networkRequestsMade: 0,
          reason: decision.reason === 'allowed' ? 'blocked_unauthorized_url' : decision.reason,
          errorMessage: decision.message,
          checkedAt: now,
          citationRecord,
        });
        continue;
      }

      authorizedCount += 1;
      totalOutboundRequests += 1;

      let fetchedDoc: ResearchFetchedDocument;
      try {
        fetchedDoc = await fetcher(decision.normalizedUrl);
      } catch (err) {
        failedAuthorizedCount += 1;
        failedFetches.push({
          url: decision.normalizedUrl,
          urlAuthorized: true,
          networkRequestsMade: 1,
          reason: 'fetch_failed',
          errorMessage:
            err instanceof Error ? err.message : 'Authorized source fetch failed',
          checkedAt: now,
          citationRecord: null,
        });
        unknowns.push({
          unknownId: `unk_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          topic: decision.normalizedUrl,
          reason: 'Authorized source could not be retrieved during this run',
          suggestedFollowUpQuery: `补查授权来源 ${decision.normalizedUrl}`,
        });
        continue;
      }

      if (!fetchedDoc.bodyText || fetchedDoc.bodyText.trim().length === 0) {
        failedAuthorizedCount += 1;
        failedFetches.push({
          url: decision.normalizedUrl,
          urlAuthorized: true,
          networkRequestsMade: 1,
          reason: 'empty_content',
          errorMessage: 'Authorized source returned empty content',
          checkedAt: now,
          citationRecord: null,
        });
        continue;
      }

      const contentSha256 = sha256Hex(fetchedDoc.bodyText);
      const sourceId = `src_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const sourceItem: ResearchSourceItem = {
        sourceId,
        url: decision.normalizedUrl,
        domain: decision.hostname ?? 'unknown',
        title: fetchedDoc.title,
        evidenceDate: fetchedDoc.evidenceDate,
        contentSha256,
        locatorUrl: decision.normalizedUrl,
        fetchStatus: 'fetched',
        fetchedAt: fetchedDoc.fetchedAt ?? now,
      };
      sources.push(sourceItem);

      const claims = buildDefaultClaimsFromDocument(fetchedDoc);
      for (const claim of claims) {
        const citationId = `cit_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const citationRecord = ResearchCitationRecordSchema.parse({
          citationId,
          tenantId: input.tenantId,
          url: decision.normalizedUrl,
          urlAuthorized: true,
          networkRequestsMade: 1,
          status: 'verified_cited',
          contentSha256,
          checkedAt: now,
        });

        citations.push({
          citationId,
          sourceId,
          url: decision.normalizedUrl,
          locator: claim.locator,
          excerpt: claim.excerpt,
          evidenceDate: claim.evidenceDate,
          claimText: claim.claimText,
          claimKind: claim.claimKind,
          contentSha256,
          citationRecord,
        });

        if (claim.contradictsClaim) {
          const ceId = `ce_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
          counterEvidence.push({
            counterEvidenceId: ceId,
            sourceId,
            url: decision.normalizedUrl,
            locator: claim.locator,
            excerpt: claim.excerpt,
            evidenceDate: claim.evidenceDate,
            contradictsClaim: claim.contradictsClaim,
            severity: claim.contradictionSeverity ?? 'medium',
          });
          divergences.push({
            divergenceId: `div_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
            claimText: claim.contradictsClaim,
            supportingSourceIds: sources
              .filter((s) => s.sourceId !== sourceId)
              .map((s) => s.sourceId),
            counterSourceIds: [sourceId],
            summary: `来源 ${sourceItem.title} (${claim.evidenceDate}) 对“${claim.contradictsClaim}”给出反证：${claim.excerpt}`,
          });
        } else if (claim.claimKind === 'fact') {
          facts.push({
            statement: claim.claimText,
            citationIds: [citationId],
            evidenceDate: claim.evidenceDate,
          });
        } else {
          judgments.push({
            statement: claim.claimText,
            basisCitationIds: [citationId],
            evidenceDate: claim.evidenceDate,
          });
        }
      }
    }

    for (const gap of input.knownGapTopics ?? []) {
      const trimmedGap = gap.trim();
      if (trimmedGap.length > 0) {
        unknowns.push({
          unknownId: `unk_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          topic: trimmedGap,
          reason: '待补查的未知项（尚无授权来源实证）',
          suggestedFollowUpQuery: `针对「${trimmedGap}」补充授权来源并核对日期`,
        });
      }
    }

    if (blockedUnauthorizedCount > 0) {
      unknowns.push({
        unknownId: `unk_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        topic: '未授权网址已拦截',
        reason: `共拦截 ${blockedUnauthorizedCount} 个未授权网址（外发请求数 = 0），相关内容标记为未知`,
        suggestedFollowUpQuery: '请先在白名单审批来源后再发起受控补查',
      });
    }

    const conclusion =
      sources.length === 0
        ? `针对「${input.query}」暂无已核授权来源（拦截未授权网址 ${blockedUnauthorizedCount} 个，失败 ${failedAuthorizedCount} 个）；结论保持待核，不编造引用。`
        : `针对「${input.query}」基于 ${sources.length} 个授权来源提取 ${facts.length} 条事实、${judgments.length} 条判断、${counterEvidence.length} 条反证（拦截未授权网址 ${blockedUnauthorizedCount} 个，未知项 ${unknowns.length} 条）。`;

    const researchId = `res_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const result: ResearchRunResult = {
      researchId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      conversationId: input.conversationId ?? null,
      actorId: input.actorId,
      botId: input.botId ?? 'bot_research_p11',
      query: input.query,
      version: 1,
      conclusion,
      facts,
      judgments,
      divergences,
      unknowns,
      sources,
      citations,
      counterEvidence,
      failedFetches,
      blockedUnauthorizedUrls,
      audit: {
        totalCandidateUrls: input.candidateUrls.length,
        authorizedCount,
        blockedUnauthorizedCount,
        failedAuthorizedCount,
        totalOutboundRequests,
        unauthorizedOutboundRequests: 0,
      },
      followUps: [],
      createdAt: now,
      updatedAt: now,
    };

    this.runs.set(researchId, result);
    const version = this.bumpTenantVersion(input.tenantId);
    return { result, version };
  }

  async requestFollowUpCheck(
    input: RequestFollowUpInput,
  ): Promise<{ result: ResearchRunResult; followUp: ResearchFollowUpRecord; version: number }> {
    const existing = this.runs.get(input.researchId);
    if (!existing || existing.tenantId !== input.tenantId) {
      throw new ResearchP11Error(
        'RESEARCH_NOT_FOUND',
        'Research run not found',
        404,
      );
    }

    if (
      input.targetSourceId &&
      !existing.sources.some((s) => s.sourceId === input.targetSourceId)
    ) {
      throw new ResearchP11Error(
        'RESEARCH_NOT_FOUND',
        'Target sourceId not found in research run',
        404,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const subRun = await this.executeResearch({
      tenantId: existing.tenantId,
      projectId: existing.projectId,
      actorId: input.actorId,
      botId: existing.botId,
      conversationId: existing.conversationId,
      query: `${existing.query} — 补查：${input.focusTopic}`,
      candidateUrls: input.additionalUrls,
      allowedDomains: input.allowedDomains,
      allowedUrlPrefixes: input.allowedUrlPrefixes,
      sourceDocumentsByUrl: input.sourceDocumentsByUrl,
      fetcher: input.fetcher,
      now,
    });

    // Remove the temporary sub-run record so follow-up cleanly merges into parent research run
    this.runs.delete(subRun.result.researchId);

    const followUp: ResearchFollowUpRecord = {
      followUpId: `fup_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      requestedByActorId: input.actorId,
      focusTopic: input.focusTopic,
      targetSourceId: input.targetSourceId ?? null,
      addedUrls: input.additionalUrls,
      resultSummary: subRun.result.conclusion,
      createdAt: now,
    };

    const updated: ResearchRunResult = {
      ...existing,
      version: existing.version + 1,
      sources: [...existing.sources, ...subRun.result.sources],
      citations: [...existing.citations, ...subRun.result.citations],
      counterEvidence: [
        ...existing.counterEvidence,
        ...subRun.result.counterEvidence,
      ],
      failedFetches: [...existing.failedFetches, ...subRun.result.failedFetches],
      blockedUnauthorizedUrls: [
        ...existing.blockedUnauthorizedUrls,
        ...subRun.result.blockedUnauthorizedUrls,
      ],
      facts: [...existing.facts, ...subRun.result.facts],
      judgments: [...existing.judgments, ...subRun.result.judgments],
      divergences: [...existing.divergences, ...subRun.result.divergences],
      unknowns: [...existing.unknowns, ...subRun.result.unknowns],
      audit: {
        totalCandidateUrls:
          existing.audit.totalCandidateUrls +
          subRun.result.audit.totalCandidateUrls,
        authorizedCount:
          existing.audit.authorizedCount + subRun.result.audit.authorizedCount,
        blockedUnauthorizedCount:
          existing.audit.blockedUnauthorizedCount +
          subRun.result.audit.blockedUnauthorizedCount,
        failedAuthorizedCount:
          existing.audit.failedAuthorizedCount +
          subRun.result.audit.failedAuthorizedCount,
        totalOutboundRequests:
          existing.audit.totalOutboundRequests +
          subRun.result.audit.totalOutboundRequests,
        unauthorizedOutboundRequests: 0,
      },
      followUps: [...existing.followUps, followUp],
      updatedAt: now,
    };

    this.runs.set(existing.researchId, updated);
    const version = this.bumpTenantVersion(existing.tenantId);
    return { result: updated, followUp, version };
  }

  getResearchRun(tenantId: string, researchId: string): ResearchRunResult | null {
    const run = this.runs.get(researchId);
    if (!run || run.tenantId !== tenantId) {
      return null;
    }
    return run;
  }

  listResearchRuns(
    tenantId: string,
    projectId?: string,
  ): ResearchRunResult[] {
    return Array.from(this.runs.values()).filter(
      (r) =>
        r.tenantId === tenantId && (!projectId || r.projectId === projectId),
    );
  }
}

declare global {
  var __opcorbitResearchP11Engine: ResearchP11Engine | undefined;
}

export function getResearchP11Engine(): ResearchP11Engine {
  if (!globalThis.__opcorbitResearchP11Engine) {
    globalThis.__opcorbitResearchP11Engine = new ResearchP11Engine();
  }
  return globalThis.__opcorbitResearchP11Engine;
}

export function resetResearchP11Engine(): ResearchP11Engine {
  globalThis.__opcorbitResearchP11Engine = new ResearchP11Engine();
  return globalThis.__opcorbitResearchP11Engine;
}
