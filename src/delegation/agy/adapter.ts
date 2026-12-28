import path from 'node:path';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  buildAgyExecArgs,
  createCliOutputStreamParser,
  formatAgyStdinMessage,
} from '../common/local-cli';
import {
  ByosPolicyViolationError,
  assertInternalSelfUsePolicy,
  assertNoCrossFallback,
  assertNoNulBytes,
  buildEnterpriseManualHandoffDraft,
  buildValidatedByosAuditRecord,
  cleanupIsolatedByosWorkspace,
  createIsolatedByosWorkspace,
  executeRealByosCliTransport,
  scrubByosEnvironment,
  type ByosCapabilityEvidence,
  type ByosDelegationOutcome,
  type ByosExecutionReceipt,
  type ByosRunRequest,
  type ByosTransport,
} from '../common/protocol';

export interface AgyAdapterOptions {
  binaryPath?: string;
  transport?: ByosTransport;
  allowRealCliSpawn?: boolean;
}

/**
 * Role G · Antigravity (`agy`) BYOS Adapter (US-022, #16).
 * - Under `enterprise_external`: ZERO spawn; emits sanitized manual handoff draft (US-098).
 * - Under `byos_internal_self_use`: isolated per-run temp workspace (zero old thread history),
 *   scrubbed environment (zero paid API keys / DB URLs), strict no-fallback guard (never falls
 *   back to `codex` or API), and verbatim `INTERNAL_SELF_USE_NOTICE` in receipt & audit log.
 */
export class AgyDelegationAdapter {
  readonly client = 'agy' as const;
  private readonly defaultBinaryPath: string;
  private readonly defaultTransport?: ByosTransport;
  private readonly defaultAllowRealCliSpawn: boolean;

  constructor(options?: AgyAdapterOptions) {
    this.defaultBinaryPath = options?.binaryPath ?? 'agy';
    this.defaultTransport = options?.transport;
    this.defaultAllowRealCliSpawn = options?.allowRealCliSpawn ?? false;
  }

  async probeCapability(options?: {
    transport?: ByosTransport;
    binaryPath?: string;
  }): Promise<ByosCapabilityEvidence> {
    const binaryPath = options?.binaryPath ?? this.defaultBinaryPath;
    // Zero-Relaxation Mandate (e2022): agy is strictly disabled with ZERO external process spawn!
    return {
      client: 'agy',
      binaryPath,
      available: false,
      versionOutput: 'AGY_STRICT_SANDBOX_DISABLED',
      probeExitCode: null,
      probedAt: new Date().toISOString(),
      retryInterceptionGuaranteed: false,
      isolatedWorkspaceSupported: true,
      internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
    };
  }

  async run(req: ByosRunRequest): Promise<ByosDelegationOutcome> {
    assertNoCrossFallback('agy', req);

    // RC8 Default-Off Enterprise External Boundary -> zero spawn, sanitized manual handoff draft
    if (req.deploymentProfile === 'enterprise_external') {
      return buildEnterpriseManualHandoffDraft('agy', req);
    }

    assertInternalSelfUsePolicy('agy');

    // Zero-Relaxation Mandate (e2022): Local `agy` execution is strictly disabled across ALL entrypoints!
    throw new ByosPolicyViolationError(
      'AGY_STRICT_SANDBOX_DISABLED: Local agy CLI execution is disabled under zero-relaxation sandbox policy (use codex strict sandbox or enterprise BYOK / N1X)',
    );
  }
}
