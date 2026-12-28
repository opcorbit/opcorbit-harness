import {
  ExecutionModePolicySchema,
  type ExecutionModePolicy,
} from '@contracts/identity';

export type PrivateEndpointClassification =
  | 'loopback_ipv4'
  | 'loopback_ipv6'
  | 'loopback_hostname'
  | 'rfc1918_10'
  | 'rfc1918_172'
  | 'rfc1918_192'
  | 'local_lan_alias'
  | 'explicitly_allowlisted_private';

export interface OfflineGuardOptions {
  /**
   * Optional strict allowlist of private hostnames or RFC1918/loopback IPs.
   * When provided and non-empty, the endpoint host MUST match an entry in addition
   * to passing private-address classification.
   */
  allowedPrivateHosts?: readonly string[];
  /**
   * When true (default), forbids non-RFC1918 overlay/CGNAT ranges (e.g. 100.64.0.0/10)
   * and requires loopback or RFC1918 LAN / `.lan` / `.local` targets only.
   */
  strictOfflineOnly?: boolean;
  /**
   * Optional explicit non-RFC1918 private overlay hosts (only permitted when strictOfflineOnly=false).
   */
  allowlistedOverlayHosts?: readonly string[];
}

export interface ValidatedPrivateEndpoint {
  url: URL;
  normalizedHost: string;
  classification: PrivateEndpointClassification;
  isStrictOfflineEligible: boolean;
  cloudFallbackForbidden: true;
}

export interface OfflineGuardAuditRecord {
  endpointOrigin: string;
  normalizedHost: string;
  classification: PrivateEndpointClassification;
  strictOfflineOnly: boolean;
  isStrictOfflineEligible: boolean;
  /** RC8 #15 invariant: private intranet reachability alone never proves air-gapped offline pass. */
  intranetReachableAloneProvesOffline: false;
  cloudFallbackForbidden: true;
  fallbackAttempted: false;
  failureCode: 'PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK' | null;
}

export class VllmDisconnectedError extends Error {
  readonly code = 'PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK' as const;
  readonly legacyCode = 'N1X_VLLM_DISCONNECTED' as const;
  readonly fallbackAttempted = false as const;
  readonly cloudFallbackForbidden = true as const;
  readonly endpointUrl: string;
  readonly reason: 'disconnect' | 'timeout' | 'http_error' | 'transport_error';
  readonly causeMessage: string;

  constructor(
    endpointUrl: string,
    causeMessage: string,
    reason: 'disconnect' | 'timeout' | 'http_error' | 'transport_error' = 'disconnect',
  ) {
    super(
      `[PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK] N1X private vLLM endpoint unreachable (${endpointUrl}): ${causeMessage}. Cloud/BYOK/BYOS fallback is strictly forbidden (#14/#15).`,
    );
    this.name = 'VllmDisconnectedError';
    this.endpointUrl = endpointUrl;
    this.reason = reason;
    this.causeMessage = causeMessage;
  }
}

export class VllmNonPrivateEndpointError extends Error {
  readonly code = 'N1X_VLLM_NON_PRIVATE_ENDPOINT' as const;
  readonly endpointUrl: string;
  readonly cloudFallbackForbidden = true as const;

  constructor(endpointUrl: string, detail?: string) {
    super(
      `Refusing non-private vLLM endpoint "${endpointUrl}": n1x_vllm MUST target private LAN or loopback only${detail ? ` (${detail})` : ''}`,
    );
    this.name = 'VllmNonPrivateEndpointError';
    this.endpointUrl = endpointUrl;
  }
}

function parseStrictIpv4Octets(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ];
  for (const octet of parts) {
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function normalizeHostname(rawHostname: string): string {
  const lower = rawHostname.trim().toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

function classifyPrivateHost(
  host: string,
): { classification: PrivateEndpointClassification; isStrictOfflineEligible: boolean } | null {
  if (host === 'localhost') {
    return { classification: 'loopback_hostname', isStrictOfflineEligible: true };
  }
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return { classification: 'loopback_ipv6', isStrictOfflineEligible: true };
  }

  // Reject IPv4-mapped IPv6 addresses unless they map strictly to loopback or RFC1918
  const mappedMatch = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (mappedMatch && mappedMatch[1]) {
    return classifyPrivateHost(mappedMatch[1]);
  }

  const ipv4 = parseStrictIpv4Octets(host);
  if (ipv4) {
    const [a, b] = ipv4;
    // Reject unspecified 0.0.0.0/8 and broadcast/link-local/public IPs
    if (a === 127) {
      return { classification: 'loopback_ipv4', isStrictOfflineEligible: true };
    }
    if (a === 10) {
      return { classification: 'rfc1918_10', isStrictOfflineEligible: true };
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return { classification: 'rfc1918_172', isStrictOfflineEligible: true };
    }
    if (a === 192 && b === 168) {
      return { classification: 'rfc1918_192', isStrictOfflineEligible: true };
    }
    return null;
  }

  // Reject bare numeric strings / integer-encoded IPv4 evasion (e.g. http://2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return null;
  }

  // Allow explicit mDNS/LAN aliases without trailing public TLD
  if (
    (host.endsWith('.local') || host.endsWith('.lan')) &&
    /^[a-z0-9][a-z0-9.-]*\.(local|lan)$/.test(host) &&
    !host.includes('..')
  ) {
    return { classification: 'local_lan_alias', isStrictOfflineEligible: true };
  }

  return null;
}

/**
 * Validates that an N1X vLLM endpoint targets ONLY a loopback or RFC1918 private LAN host
 * (or optional explicitly allowlisted private alias), uses http/https without embedded credentials,
 * and respects any configured host allowlist.
 */
export function validatePrivateEndpoint(
  endpointUrl: string,
  options?: OfflineGuardOptions,
): ValidatedPrivateEndpoint {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new VllmNonPrivateEndpointError(endpointUrl, 'invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VllmNonPrivateEndpointError(
      endpointUrl,
      `unsupported protocol "${parsed.protocol}"`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new VllmNonPrivateEndpointError(
      endpointUrl,
      'embedded URL credentials are forbidden',
    );
  }

  // Reject obfuscated integer/hex/octal IPv4 authority literals before WHATWG URL canonicalization
  const rawAuthorityMatch = /^https?:\/\/([^/?#]+)/i.exec(endpointUrl.trim());
  if (rawAuthorityMatch && rawAuthorityMatch[1]) {
    const rawAuth = rawAuthorityMatch[1];
    const rawHostOnly = rawAuth.startsWith('[')
      ? rawAuth.slice(0, rawAuth.indexOf(']') + 1)
      : (rawAuth.split(':')[0] ?? '');
    if (
      /^(0x[0-9a-f]+|\d+)$/i.test(rawHostOnly) ||
      /(^|\.)0\d+(\.|$)/.test(rawHostOnly)
    ) {
      throw new VllmNonPrivateEndpointError(
        endpointUrl,
        `obfuscated numeric/octal/hex IP host "${rawHostOnly}" is forbidden`,
      );
    }
  }

  const normalizedHost = normalizeHostname(parsed.hostname);
  const strictOfflineOnly = options?.strictOfflineOnly ?? true;

  let classified = classifyPrivateHost(normalizedHost);
  if (!classified && !strictOfflineOnly && options?.allowlistedOverlayHosts) {
    const normalizedOverlay = options.allowlistedOverlayHosts.map((h) =>
      normalizeHostname(h),
    );
    if (normalizedOverlay.includes(normalizedHost)) {
      classified = {
        classification: 'explicitly_allowlisted_private',
        isStrictOfflineEligible: false,
      };
    }
  }

  if (!classified) {
    throw new VllmNonPrivateEndpointError(
      endpointUrl,
      `host "${normalizedHost}" is not an allowed loopback or RFC1918 private LAN target`,
    );
  }

  if (options?.allowedPrivateHosts && options.allowedPrivateHosts.length > 0) {
    const allowSet = new Set(
      options.allowedPrivateHosts.map((h) => normalizeHostname(h)),
    );
    if (!allowSet.has(normalizedHost)) {
      throw new VllmNonPrivateEndpointError(
        endpointUrl,
        `host "${normalizedHost}" is not in allowedPrivateHosts`,
      );
    }
  }

  return {
    url: parsed,
    normalizedHost,
    classification: classified.classification,
    isStrictOfflineEligible: classified.isStrictOfflineEligible,
    cloudFallbackForbidden: true,
  };
}

/**
 * Verifies that the configured N1X vLLM endpoint is strictly local or RFC1918 private LAN.
 * Prevents accidental or silent redirection to public cloud inference endpoints.
 */
export function assertPrivateLanVllmEndpoint(
  endpointUrl: string,
  options?: OfflineGuardOptions,
): URL {
  return validatePrivateEndpoint(endpointUrl, options).url;
}

/**
 * Validates and returns the locked formal ExecutionModePolicy for `n1x_vllm`.
 * Guarantees raw provider capture, per-call interception, and zero silent fallback.
 */
export function buildFormalN1xExecutionPolicy(): ExecutionModePolicy {
  return ExecutionModePolicySchema.parse({
    executionMode: 'n1x_vllm',
    internalSelfUseNotice: null,
    retryInterceptionSupported: true,
    rawProviderCaptureRequired: true,
    externalCustomerDeliveryBlocked: false,
    explicitReauthRequiredOnSwitch: true,
    silentFallbackForbidden: true,
  });
}

export function classifyTransportFailureReason(
  err: unknown,
): 'disconnect' | 'timeout' | 'http_error' | 'transport_error' {
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : '';
  if (
    name === 'AbortError' ||
    /timeout|timed out|aborted/i.test(message)
  ) {
    return 'timeout';
  }
  if (/HTTP\s+\d{3}/i.test(message)) {
    return 'http_error';
  }
  if (
    /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EPIPE|fetch failed|socket hang up|disconnect/i.test(
      message,
    )
  ) {
    return 'disconnect';
  }
  return 'transport_error';
}

export function createOfflineDisconnectError(
  endpointUrl: string,
  err: unknown,
): VllmDisconnectedError {
  if (err instanceof VllmDisconnectedError) {
    return err;
  }
  const causeMessage = err instanceof Error ? err.message : String(err);
  const reason = classifyTransportFailureReason(err);
  return new VllmDisconnectedError(endpointUrl, causeMessage, reason);
}

export function buildOfflineGuardAuditRecord(params: {
  validatedEndpoint: ValidatedPrivateEndpoint;
  strictOfflineOnly?: boolean;
  disconnected?: boolean;
}): OfflineGuardAuditRecord {
  return {
    endpointOrigin: params.validatedEndpoint.url.origin,
    normalizedHost: params.validatedEndpoint.normalizedHost,
    classification: params.validatedEndpoint.classification,
    strictOfflineOnly: params.strictOfflineOnly ?? true,
    isStrictOfflineEligible: params.validatedEndpoint.isStrictOfflineEligible,
    intranetReachableAloneProvesOffline: false,
    cloudFallbackForbidden: true,
    fallbackAttempted: false,
    failureCode: params.disconnected
      ? 'PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK'
      : null,
  };
}
