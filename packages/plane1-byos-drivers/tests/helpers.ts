import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ByosDriverId,
  ByosStreamEvent,
  ChannelAuthorizationContext,
} from '../src/index';

const testsDir = path.dirname(fileURLToPath(import.meta.url));

export const FIXTURE_PATHS = Object.freeze({
  agy: path.join(testsDir, 'fixtures', 'mock-agy-cli.mjs'),
  codex: path.join(testsDir, 'fixtures', 'mock-codex-cli.mjs'),
  codexLegacyResume: path.join(
    testsDir,
    'fixtures',
    'mock-codex-legacy-resume-cli.mjs',
  ),
  grok: path.join(testsDir, 'fixtures', 'mock-grok-cli.mjs'),
  unsupportedVersion: path.join(
    testsDir,
    'fixtures',
    'mock-unsupported-version-cli.mjs',
  ),
  spawnSentinel: path.join(testsDir, 'fixtures', 'spawn-sentinel.mjs'),
});

export function createAuthoritativeAgyAuthOptions(overrides?: {
  policyEpoch?: number;
  controlEpoch?: number;
  expectedSignature?: string;
}) {
  const policyEpoch = overrides?.policyEpoch ?? 5;
  const controlEpoch = overrides?.controlEpoch ?? 3;
  const expectedSignature = overrides?.expectedSignature ?? 'sig_synth_verified';
  return {
    policyEpochProvider: () => ({ policyEpoch, controlEpoch }),
    tokenSignatureVerifier: (token: { readonly signature?: string }) =>
      token.signature === expectedSignature,
  };
}

export async function collectEvents(
  iterable: AsyncIterable<ByosStreamEvent>,
): Promise<ByosStreamEvent[]> {
  const out: ByosStreamEvent[] = [];
  for await (const event of iterable) {
    out.push(event);
  }
  return out;
}

export function createValidAuthContext(
  provider: ByosDriverId = 'agy',
  overrides?: {
    policyEpoch?: number;
    controlEpoch?: number;
    currentPolicyEpoch?: number;
    currentControlEpoch?: number;
    switchModelVerified?: boolean;
    allowed?: boolean;
    actorRole?: ChannelAuthorizationContext['authToken']['actorRole'];
    action?: ChannelAuthorizationContext['policyDecision']['action'];
    expiresAt?: string;
    allowedModels?: readonly string[];
    isRerun?: boolean;
    verifyTokenSignature?: ChannelAuthorizationContext['verifyTokenSignature'];
  },
): ChannelAuthorizationContext {
  const policyEpoch = overrides?.policyEpoch ?? 5;
  const controlEpoch = overrides?.controlEpoch ?? 3;
  const expiresAt =
    overrides?.expiresAt ?? new Date(Date.now() + 30 * 60_000).toISOString();

  return {
    authToken: {
      tokenId: 'tok_synth_001',
      tenantId: 'tenant_synth_001',
      actorId: 'actor_owner_01',
      actorRole: overrides?.actorRole ?? 'sme_owner',
      sessionId: 'sess_synth_001',
      allowedProvider: provider,
      allowedModels: overrides?.allowedModels,
      policyEpoch,
      controlEpoch,
      issuedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt,
      signature: 'sig_synth_verified',
    },
    policyDecision: {
      allowed: overrides?.allowed ?? true,
      allowedProvider: provider,
      action: overrides?.action ?? 'execute_turn',
      policyEpoch,
      controlEpoch,
      switchModelVerified: overrides?.switchModelVerified ?? true,
      actorRole: overrides?.actorRole ?? 'sme_owner',
      reasonCode: null,
      reason: null,
      decidedAt: new Date().toISOString(),
      wave1UnlockSatisfied: true,
    },
    currentPolicyEpoch: overrides?.currentPolicyEpoch ?? policyEpoch,
    currentControlEpoch: overrides?.currentControlEpoch ?? controlEpoch,
    isRerun: overrides?.isRerun,
    verifyTokenSignature: overrides?.verifyTokenSignature,
  };
}
