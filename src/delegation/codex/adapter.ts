import path from 'node:path';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  buildCodexExecArgs,
  createCliOutputStreamParser,
  normalizeOfficialCliVersion,
  verifyOfficialCliAdmission,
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

export interface CodexAdapterOptions {
  binaryPath?: string;
  transport?: ByosTransport;
  allowRealCliSpawn?: boolean;
}

/**
 * Role C · Codex CLI BYOS Adapter (US-023, #17).
 * - Under `enterprise_external`: ZERO spawn; emits sanitized manual handoff draft (US-098).
 * - Under `byos_internal_self_use`: isolated per-run workspace + `--ephemeral` non-resuming
 *   execution (zero old thread history leakage), scrubbed environment (strips `OPENAI_API_KEY`,
 *   `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DATABASE_URL` so Codex cannot silently switch to
 *   paid API), strict no-fallback guard (never falls back to `agy` or API), and verbatim
 *   `INTERNAL_SELF_USE_NOTICE` in receipt & audit log.
 */
export class CodexDelegationAdapter {
  readonly client = 'codex' as const;
  private readonly defaultBinaryPath: string;
  private readonly defaultTransport?: ByosTransport;
  private readonly defaultAllowRealCliSpawn: boolean;

  constructor(options?: CodexAdapterOptions) {
    this.defaultBinaryPath = options?.binaryPath ?? 'codex';
    this.defaultTransport = options?.transport;
    this.defaultAllowRealCliSpawn = options?.allowRealCliSpawn ?? false;
  }

  async probeCapability(options?: {
    transport?: ByosTransport;
    binaryPath?: string;
    sourceEnv?: Record<string, string | undefined>;
  }): Promise<ByosCapabilityEvidence> {
    const binaryPath = options?.binaryPath ?? this.defaultBinaryPath;
    const transport = options?.transport ?? this.defaultTransport;
    const probedAt = new Date().toISOString();

    if (!transport && !this.defaultAllowRealCliSpawn) {
      return {
        client: 'codex',
        binaryPath,
        available: false,
        versionOutput: 'probe_skipped_real_cli_spawn_disabled',
        probeExitCode: null,
        probedAt,
        retryInterceptionGuaranteed: false,
        isolatedWorkspaceSupported: true,
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      };
    }

    // P1-3: Real local probing MUST pass the exact same unified admission gate as HTTP/status/run
    // (loopback bind proof + native Mach-O + OpenAI Apple Developer ID or pinned SHA-256)
    // BEFORE spawning ANY external process (0 spawn on `/usr/bin/true` or missing bind proof!).
    if (!transport) {
      const baseEnv = options?.sourceEnv ?? process.env;
      const probeEnv: Record<string, string | undefined> = {
        ...baseEnv,
        ...(binaryPath && binaryPath !== 'codex'
          ? { OPCORBIT_BYOS_CODEX_BIN: binaryPath }
          : {}),
      };
      const admission = await verifyOfficialCliAdmission('codex', probeEnv, {
        bypassCache: true,
      });
      if (!admission.allowed || !admission.readiness.ready) {
        return {
          client: 'codex',
          binaryPath: '',
          available: false,
          versionOutput: admission.errorCode ?? 'ADMISSION_REJECTED',
          probeExitCode: admission.readiness.probeExitCode,
          probedAt,
          retryInterceptionGuaranteed: false,
          isolatedWorkspaceSupported: true,
          internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        };
      }
      return {
        client: 'codex',
        binaryPath: '',
        available: true,
        versionOutput: admission.readiness.version ?? '',
        probeExitCode: admission.readiness.probeExitCode ?? 0,
        probedAt,
        retryInterceptionGuaranteed: false,
        isolatedWorkspaceSupported: true,
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      };
    }

    const workDir = createIsolatedByosWorkspace('codex');
    try {
      const { env } = scrubByosEnvironment(options?.sourceEnv ?? process.env, workDir);
      const res = await transport({
        client: 'codex',
        binaryPath,
        args: ['--version'],
        cwd: workDir,
        env,
        prompt: '',
        timeoutMs: 5_000,
      });
      const version = res.exitCode === 0
        ? normalizeOfficialCliVersion('codex', res.stdout.trim() || res.stderr)
        : null;
      return {
        client: 'codex',
        binaryPath,
        available: version !== null,
        versionOutput: version ?? (res.exitCode === 0
          ? 'VERSION_FORMAT_UNRECOGNIZED'
          : 'VERSION_PROBE_FAILED'),
        probeExitCode: res.exitCode,
        probedAt,
        retryInterceptionGuaranteed: false,
        isolatedWorkspaceSupported: true,
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      };
    } catch {
      return {
        client: 'codex',
        binaryPath,
        available: false,
        versionOutput: 'VERSION_PROBE_FAILED',
        probeExitCode: -1,
        probedAt,
        retryInterceptionGuaranteed: false,
        isolatedWorkspaceSupported: true,
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      };
    } finally {
      cleanupIsolatedByosWorkspace(workDir);
    }
  }

  async run(req: ByosRunRequest): Promise<ByosDelegationOutcome> {
    assertNoCrossFallback('codex', req);

    // RC8 Default-Off Enterprise External Boundary -> zero spawn, sanitized manual handoff draft
    if (req.deploymentProfile === 'enterprise_external') {
      return buildEnterpriseManualHandoffDraft('codex', req);
    }

    assertInternalSelfUsePolicy('codex');

    const transport = req.transport ?? this.defaultTransport;
    const allowRealCliSpawn =
      req.allowRealCliSpawn ?? this.defaultAllowRealCliSpawn;
    if (!transport && !allowRealCliSpawn) {
      throw new ByosPolicyViolationError(
        'Real local `codex` CLI spawn requires explicit allowRealCliSpawn=true or an injected transport',
      );
    }

    assertNoNulBytes(req.prompt, 'codex prompt');

    const isolatedWorkDir = createIsolatedByosWorkspace('codex', req.baseTmpDir);
    const isolatedCodexHome = path.join(isolatedWorkDir, '.codex-ephemeral');

    try {
      const { env, strippedKeys } = scrubByosEnvironment(
        req.sourceEnv ?? process.env,
        isolatedWorkDir,
        {
          CODEX_HOME: isolatedCodexHome,
          OPCORBIT_BYOS_RUN_ID: req.runId,
        },
      );

      const runner = transport ?? executeRealByosCliTransport;
      let binaryPath = req.binaryPath ?? this.defaultBinaryPath;
      let binaryIdentity = undefined;
      // P1-15: Preserve strict deny-network default (`allowOfficialCliRuntime: false`) unless explicitly opted in WITH checker
      const allowOfficialCliRuntime = req.allowOfficialCliRuntime === true;

      // D03: Real local execution (no injected test transport) MUST pass the unified
      // publisher-identity + loopback-proof + version admission gate shared with HTTP/status!
      if (!transport) {
        const admissionEnv = {
          ...(req.sourceEnv ?? process.env),
          ...(req.binaryPath ? { OPCORBIT_BYOS_CODEX_BIN: req.binaryPath } : {}),
        };
        const admission = await verifyOfficialCliAdmission('codex', admissionEnv);
        if (!admission.allowed || !admission.resolvedRealPath || !admission.fileIdentity) {
          throw new ByosPolicyViolationError(
            `BYOS codex admission failed (${admission.errorCode ?? 'ADMISSION_REJECTED'})`,
          );
        }
        binaryPath = admission.resolvedRealPath;
        binaryIdentity = admission.fileIdentity;
      }

      const response = await runner({
        client: 'codex',
        binaryPath,
        binaryIdentity,
        args: buildCodexExecArgs({ workDir: isolatedWorkDir }),
        cwd: isolatedWorkDir,
        env,
        prompt: req.prompt,
        timeoutMs: req.timeoutMs ?? 60_000,
        abortSignal: req.abortSignal,
        allowOfficialCliRuntime,
        checkRevocationSync: req.checkRevocationSync,
      });

      // D07 + P1-11: Strict structured parsing shared with HTTP path — ZERO plain-text fallback!
      if (response.exitCode !== 0) {
        throw new ByosPolicyViolationError(
          `BYOS codex execution exited non-zero (runId=${req.runId}, exitCode=${response.exitCode})`,
        );
      }
      const strictParser = createCliOutputStreamParser('codex', undefined, {
        strictStructured: true,
      });
      strictParser.push(response.stdout);
      const strictOut = strictParser.finish();

      if (strictOut.resultStatus === 'error') {
        throw new ByosPolicyViolationError(
          `BYOS codex execution reported structured ERROR or contradictory/post-terminal frame (runId=${req.runId})`,
        );
      }
      if (strictOut.resultStatus !== 'success' || !strictOut.text) {
        throw new ByosPolicyViolationError(
          `BYOS codex execution did not produce a verified structured answer (runId=${req.runId})`,
        );
      }

      const verifiedStdout = strictOut.text;

      const auditRecord = buildValidatedByosAuditRecord({
        tenantId: req.tenantId,
        actorId: req.actorId,
        policyEpoch: req.policyEpoch ?? 0,
        controlEpoch: req.controlEpoch ?? 0,
      });

      const cleaned = cleanupIsolatedByosWorkspace(isolatedWorkDir);

      const receipt: ByosExecutionReceipt = {
        kind: 'byos_execution_receipt',
        deploymentProfile: 'byos_internal_self_use',
        executionMode: 'byos_internal_self_use',
        client: 'codex',
        runId: req.runId,
        tenantId: req.tenantId,
        actorId: req.actorId,
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        retryInterceptionGuaranteed: false,
        externalCustomerDeliveryBlocked: true,
        fallbackAttempted: false,
        isolatedWorkDir,
        isolatedWorkDirCleaned: cleaned,
        scrubbedEnvKeys: strippedKeys,
        exitCode: response.exitCode,
        stdout: verifiedStdout,
        stderr: '',
        durationMs: response.durationMs,
        auditRecord,
      };
      return receipt;
    } finally {
      cleanupIsolatedByosWorkspace(isolatedWorkDir);
    }
  }
}
