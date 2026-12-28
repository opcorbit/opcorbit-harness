import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  UniformNotFoundErrorSchema,
  type UniformNotFoundError,
} from '@contracts/http-sse';

const NORMALIZED_WORK_KEY = Buffer.from(
  'opcorbit-g05-constant-work-normalization-v1',
  'utf8',
);

const NORMALIZED_ID_PAD_LEN = 128;
const CONSTANT_WORK_ROUNDS = 24;

function padKeyBuffer(value: string): Buffer {
  const buf = Buffer.alloc(NORMALIZED_ID_PAD_LEN, 0);
  const src = Buffer.from(value.slice(0, NORMALIZED_ID_PAD_LEN), 'utf8');
  src.copy(buf);
  return buf;
}

/**
 * Constant-time string comparison over fixed-length padded buffers.
 */
export function constantTimeIdEquals(a: string, b: string): boolean {
  const bufA = padKeyBuffer(a);
  const bufB = padKeyBuffer(b);
  const sameLen = a.length === b.length;
  return timingSafeEqual(bufA, bufB) && sameLen;
}

/**
 * Executes a deterministic, fixed-cost HMAC digest chain so lookup latency is
 * dominated by constant work rather than whether a record existed in memory.
 */
function executeNormalizedWorkBudget(seed: string): Buffer {
  let acc: Buffer = Buffer.from(seed, 'utf8');
  for (let i = 0; i < CONSTANT_WORK_ROUNDS; i += 1) {
    acc = createHmac('sha256', NORMALIZED_WORK_KEY).update(acc).digest();
  }
  return acc;
}

/**
 * Builds the strict G05 Uniform 404 payload.
 * Nonexistent IDs and unauthorized existing IDs MUST receive byte-identical payloads.
 */
export function createUniformNotFoundError(
  requestId: string,
): UniformNotFoundError {
  return UniformNotFoundErrorSchema.parse({
    ok: false,
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
    message: 'Resource not found',
    requestId,
  });
}

export function serializeUniformNotFound(requestId: string): string {
  return JSON.stringify(createUniformNotFoundError(requestId));
}

export type ConstantWorkLookupResult<T> =
  | { foundAndAuthorized: true; value: T; workTag: string }
  | {
      foundAndAuthorized: false;
      error: UniformNotFoundError;
      serializedBody: string;
      workTag: string;
    };

export interface ConstantWorkLookupParams<T> {
  targetId: string;
  requestId: string;
  entries: Iterable<readonly [string, T]>;
  /**
   * Dummy/fallback record used to run the exact same authorization predicate
   * even when `targetId` does not exist in `entries`, eliminating branch timing
   * differences between "not found" and "found but unauthorized".
   */
  fallbackRecord: T;
  isAuthorized: (record: T) => boolean;
}

/**
 * G05 Timing Side-Channel & Uniform 404 Constant-Work Lookup:
 * - Scans every entry without early break using constant-time ID comparison.
 * - Always invokes `isAuthorized` on either the matched entry or `fallbackRecord`.
 * - Always executes the same fixed HMAC work budget and constructs the uniform
 *   404 payload before branching on the final boolean result.
 */
export function constantWorkLookup<T>(
  params: ConstantWorkLookupParams<T>,
): ConstantWorkLookupResult<T> {
  let matched: T | null = null;
  let matchFlag = 0;

  for (const [entryId, record] of params.entries) {
    const eq = constantTimeIdEquals(entryId, params.targetId);
    if (eq) {
      matched = record;
      matchFlag = 1;
    }
  }

  const candidate = matchFlag === 1 && matched !== null ? matched : params.fallbackRecord;
  const authOk = params.isAuthorized(candidate);
  const workTag = executeNormalizedWorkBudget(
    `${params.targetId}:${params.requestId}`,
  ).toString('hex');

  // Always construct uniform 404 envelope & serialization on both paths
  // to avoid allocation timing differences on failure vs success paths.
  const uniformError = createUniformNotFoundError(params.requestId);
  const serializedBody = JSON.stringify(uniformError);

  if (matchFlag === 1 && authOk && matched !== null) {
    return {
      foundAndAuthorized: true,
      value: matched,
      workTag,
    };
  }

  return {
    foundAndAuthorized: false,
    error: uniformError,
    serializedBody,
    workTag,
  };
}
