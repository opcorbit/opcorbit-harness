import { createHash } from 'node:crypto';
import os from 'node:os';
import { z } from 'zod';

export const SandboxEvidenceProvenanceSchema = z.enum(['live_host_probe', 'captured_static_fixture']);
export type SandboxEvidenceProvenance = z.infer<typeof SandboxEvidenceProvenanceSchema>;

export const SandboxHostFingerprintSchema = z.object({
  platform: z.enum(['darwin', 'linux', 'win32']),
  arch: z.string().min(1),
  kernelRelease: z.string().min(1),
  osVersion: z.string().min(1),
});
export type SandboxHostFingerprint = z.infer<typeof SandboxHostFingerprintSchema>;

export const SandboxEvidenceMetadataFields = {
  provenance: SandboxEvidenceProvenanceSchema,
  host: SandboxHostFingerprintSchema,
  executedAt: z.iso.datetime(),
  probeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  staticFixtureId: z.string().min(1).optional(),
};

export const CAPTURED_N1X_STATIC_EXECUTED_AT = '2026-12-28T10:24:04.000Z' as const;

const PRIVATE_STATIC_CAPTURE_IDS = new Set<string>([
  '0::/opcorbit-g01-linux-12049',
  'opcorbit.g01.probe.02e93c679b',
  'S-1-15-2-1837510752-2630067893-20765229-4103834509-2423120138-2637869946-406045629',
]);

const PRIVATE_STATIC_PAYLOAD_DIGESTS = new Set<string>([
  'd1ed72d5af81d3cfd4815c5db17b09564a2086e9ea1bf955ffe6f2364c3a7cc6',
  '61b1a15ae93260005a13f6d7a5235aa3380bf617d3c8577492b5edae10c49f55',
]);

type Es2025SetOps<T> = {
  union: (o: unknown) => Set<T>; intersection: (o: unknown) => Set<T>;
  difference: (o: unknown) => Set<T>; symmetricDifference: (o: unknown) => Set<T>;
  isSubsetOf: (o: unknown) => boolean; isSupersetOf: (o: unknown) => boolean; isDisjointFrom: (o: unknown) => boolean;
};

function createFrozenReadonlySet<T>(backing: Set<T>): ReadonlySet<T> {
  const ops = backing as unknown as Es2025SetOps<T>;
  const frozen: ReadonlySet<T> = Object.freeze({
    get size() { return backing.size; },
    has: (v: T) => backing.has(v),
    entries: () => backing.entries(),
    keys: () => backing.keys(),
    values: () => backing.values(),
    [Symbol.iterator]: () => backing[Symbol.iterator](),
    forEach(cb: (v: T, v2: T, s: ReadonlySet<T>) => void, thisArg?: unknown) {
      backing.forEach((v) => cb.call(thisArg, v, v, frozen));
    },
    union: (o: unknown) => ops.union(o),
    intersection: (o: unknown) => ops.intersection(o),
    difference: (o: unknown) => ops.difference(o),
    symmetricDifference: (o: unknown) => ops.symmetricDifference(o),
    isSubsetOf: (o: unknown) => ops.isSubsetOf(o),
    isSupersetOf: (o: unknown) => ops.isSupersetOf(o),
    isDisjointFrom: (o: unknown) => ops.isDisjointFrom(o),
  }) as unknown as ReadonlySet<T>;
  return frozen;
}

export const KNOWN_STATIC_FIXTURE_CAPTURE_IDS: ReadonlySet<string> = createFrozenReadonlySet(PRIVATE_STATIC_CAPTURE_IDS);
export const KNOWN_STATIC_FIXTURE_PAYLOAD_DIGESTS: ReadonlySet<string> = createFrozenReadonlySet(PRIVATE_STATIC_PAYLOAD_DIGESTS);

const MINTED_LIVE_DIGESTS = new Set<string>();
const ISO_DATETIME_SCHEMA = z.iso.datetime();
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const EVIDENCE_OMIT = new Set(['probeDigest']);
const LIVE_MINT_OMIT = new Set(['probeDigest', 'staticFixtureId']);
const PAYLOAD_OMIT = new Set(['provenance', 'staticFixtureId', 'hostAlias', 'executedAt', 'probeDigest']);

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (!isPlainRecord(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const omitKeys = (rec: Record<string, unknown>, omitted: ReadonlySet<string>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(rec).filter(([k, v]) => !omitted.has(k) && v !== undefined));
const sha256Hex = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex');

function snapshotPlainValue(value: unknown, seen = new WeakSet<object>()): unknown {
  const t = typeof value;
  if (t === 'bigint' || t === 'function' || t === 'symbol') throw new TypeError(`Unsupported value type: ${t}`);
  if (value === null || t !== 'object') return value;
  if (seen.has(value as object)) throw new TypeError('Circular reference');
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        out[i] = !(i in value) || value[i] === undefined ? null : snapshotPlainValue(value[i], seen);
      }
      return out;
    }
    if (!isPlainObject(value)) throw new TypeError('Non-plain object in evidence');
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) {
      const v = value[k];
      if (v === undefined) continue;
      Object.defineProperty(out, k, { value: snapshotPlainValue(v, seen), enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    seen.delete(value as object);
  }
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value as object)) return value;
  seen.add(value as object);
  for (const v of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) deepFreeze(v, seen);
  return Object.freeze(value);
}

export function normalizeSandboxArch(rawArch: string): string {
  const lower = rawArch.trim().toLowerCase();
  if (lower === 'x86_64' || lower === 'amd64' || lower === 'x64') return 'x64';
  if (lower === 'aarch64' || lower === 'arm64') return 'arm64';
  return lower;
}

export function canonicalJsonStringify(value: unknown, seen = new WeakSet<object>()): string {
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) throw new TypeError('Circular reference');
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const parts: string[] = [];
        for (let i = 0; i < value.length; i++) {
          parts.push(!(i in value) || value[i] === undefined ? 'null' : canonicalJsonStringify(value[i], seen));
        }
        return `[${parts.join(',')}]`;
      }
      if (isPlainObject(value)) {
        return `{${Object.keys(value)
          .sort()
          .filter((k) => value[k] !== undefined)
          .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(value[k], seen)}`)
          .join(',')}}`;
      }
    } finally {
      seen.delete(value);
    }
  }
  return JSON.stringify(value) ?? 'null';
}

export const computeSandboxEvidenceDigest = (record: Record<string, unknown>): string =>
  sha256Hex(canonicalJsonStringify(omitKeys(record, EVIDENCE_OMIT)));
export const computeSandboxPayloadDigest = (record: Record<string, unknown>): string =>
  sha256Hex(canonicalJsonStringify(omitKeys(record, PAYLOAD_OMIT)));

function findStaticCaptureId(value: unknown, seen = new WeakSet<object>()): string | null {
  if (typeof value === 'string') return PRIVATE_STATIC_CAPTURE_IDS.has(value) ? value : null;
  if (typeof value !== 'object' || value === null || seen.has(value)) return null;
  seen.add(value);
  try {
    const children = Array.isArray(value) ? value : isPlainRecord(value) ? Object.values(value) : [];
    for (const item of children) {
      const hit = findStaticCaptureId(item, seen);
      if (hit) return hit;
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

export function mintLiveHostEvidenceInternal<S extends z.ZodTypeAny>(
  schema: S,
  rawWithoutDigest: Record<string, unknown>,
): z.infer<S> {
  const candidate = omitKeys({ ...rawWithoutDigest, provenance: 'live_host_probe' }, LIVE_MINT_OMIT);
  const probeDigest = computeSandboxEvidenceDigest(candidate);
  const parsed = schema.parse({ ...candidate, probeDigest });
  MINTED_LIVE_DIGESTS.add(probeDigest);
  return deepFreeze(parsed) as z.infer<S>;
}

export function sealStaticFixtureEvidenceInternal<S extends z.ZodTypeAny>(
  schema: S,
  rawWithoutDigest: Record<string, unknown>,
  staticFixtureId: string,
): z.infer<S> {
  const candidate = omitKeys(
    { ...rawWithoutDigest, provenance: 'captured_static_fixture', staticFixtureId, executedAt: CAPTURED_N1X_STATIC_EXECUTED_AT },
    EVIDENCE_OMIT,
  );
  return deepFreeze(schema.parse({ ...candidate, probeDigest: computeSandboxEvidenceDigest(candidate) })) as z.infer<S>;
}

export type SandboxEvidenceIntegrityResult =
  | { ok: true; provenance: SandboxEvidenceProvenance; probeDigest: string; host: SandboxHostFingerprint }
  | { ok: false; code: string; reason: string };

const fail = (code: string, reason: string): SandboxEvidenceIntegrityResult => ({ ok: false, code, reason });

export function verifySandboxEvidenceIntegrity(evidence: unknown): SandboxEvidenceIntegrityResult {
  if (!isPlainRecord(evidence)) return fail('INVALID_EVIDENCE_OBJECT', 'Evidence must be a plain object');
  let snap: Record<string, unknown>;
  try {
    snap = snapshotPlainValue(evidence) as Record<string, unknown>;
  } catch (err) {
    return fail('UNSERIALIZABLE_EVIDENCE', err instanceof Error ? err.message : String(err));
  }
  const prov = SandboxEvidenceProvenanceSchema.safeParse(snap.provenance);
  if (!prov.success) return fail('INVALID_PROVENANCE', 'Invalid or missing provenance');
  const host = SandboxHostFingerprintSchema.safeParse(snap.host);
  if (!host.success) return fail('INVALID_HOST_FINGERPRINT', 'Invalid or missing host fingerprint');
  if (!ISO_DATETIME_SCHEMA.safeParse(snap.executedAt).success) return fail('INVALID_EXECUTED_AT', 'Invalid ISO-8601 executedAt');
  const { probeDigest } = snap;
  if (typeof probeDigest !== 'string' || !SHA256_HEX_RE.test(probeDigest)) return fail('INVALID_PROBE_DIGEST', 'Invalid SHA-256 probeDigest');
  if (prov.data === 'captured_static_fixture' && (typeof snap.staticFixtureId !== 'string' || !snap.staticFixtureId)) {
    return fail('MISSING_STATIC_FIXTURE_ID', 'Static fixture requires non-empty staticFixtureId');
  }
  if (prov.data === 'live_host_probe' && snap.staticFixtureId !== undefined) {
    return fail('LIVE_PROBE_WITH_STATIC_FIXTURE_ID', 'Live host probe must not carry staticFixtureId');
  }
  const h = host.data;
  const mismatchStr = (k: string, expected: string, norm?: (s: string) => string): boolean => {
    if (!(k in snap) || snap[k] === undefined) return false;
    const v = snap[k];
    return typeof v !== 'string' || (norm ? norm(v) !== norm(expected) : v !== expected);
  };
  if (
    mismatchStr('platform', h.platform) ||
    mismatchStr('arch', h.arch, normalizeSandboxArch) ||
    mismatchStr('kernelRelease', h.kernelRelease) ||
    mismatchStr('osVersion', h.osVersion) ||
    mismatchStr('osPrettyName', h.osVersion)
  ) {
    return fail('HOST_METADATA_MISMATCH', 'Top-level host fields disagree with host fingerprint');
  }
  if (computeSandboxEvidenceDigest(snap) !== probeDigest) return fail('EVIDENCE_DIGEST_MISMATCH', 'probeDigest mismatch');
  if (prov.data === 'live_host_probe') {
    if (PRIVATE_STATIC_PAYLOAD_DIGESTS.has(computeSandboxPayloadDigest(snap))) {
      return fail('STATIC_FIXTURE_SPOOFING_LIVE_PROBE', 'Payload digest matches a known static hardware fixture');
    }
    const captureId = findStaticCaptureId(snap);
    if (captureId) return fail('STATIC_FIXTURE_SPOOFING_LIVE_PROBE', `Contains known static fixture capture ID "${captureId}"`);
  }
  return { ok: true, provenance: prov.data, probeDigest, host: h };
}

export function attachSandboxEvidenceSuperRefine(val: unknown, ctx: z.RefinementCtx): void {
  const res = verifySandboxEvidenceIntegrity(val);
  if (!res.ok) ctx.addIssue({ code: 'custom', message: `[${res.code}] ${res.reason}` });
}

export function assertLiveHostSandboxEvidence(
  evidence: unknown,
  options?: { expectedPlatform?: NodeJS.Platform; requireCurrentHostMatch?: boolean },
): void {
  const res = verifySandboxEvidenceIntegrity(evidence);
  if (!res.ok) throw new Error(`[${res.code}] ${res.reason}`);
  if (res.provenance !== 'live_host_probe') throw new Error('[STATIC_FIXTURE_NOT_LIVE_PROOF] Static fixture is not live host proof');
  if (!MINTED_LIVE_DIGESTS.has(res.probeDigest)) throw new Error('[UNATTESTED_LIVE_PROBE_EVIDENCE] Live probe digest was not minted in-process');
  const { host } = res;
  if (options?.expectedPlatform && host.platform !== options.expectedPlatform) {
    throw new Error(`[LIVE_PROBE_PLATFORM_MISMATCH] Expected "${options.expectedPlatform}", got "${host.platform}"`);
  }
  if (
    options?.requireCurrentHostMatch &&
    (host.platform !== process.platform ||
      normalizeSandboxArch(host.arch) !== normalizeSandboxArch(process.arch) ||
      host.kernelRelease !== os.release())
  ) {
    throw new Error(`[LIVE_PROBE_HOST_MISMATCH] Evidence host disagrees with current host`);
  }
}

export const isLiveOsSandboxRequired = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.OPCORBIT_REQUIRE_LIVE_OS_SANDBOX === '1';
