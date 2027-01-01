import { z } from 'zod';
import {
  AuthorizationDestinationSchema,
  AuthorizationPurposeSchema,
} from './authorization';
import {
  EpochSchema,
  ExecutionModeSchema,
  IsoTimestampSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';

export const EXECUTOR_IPC_VERSION = '1.0.0' as const;

const BaseSandboxFields = {
  lowPrivOsUser: z.string().min(2).max(64),
  exclusiveTmpDir: z.string().min(4).max(256),
  denyAllNetwork: z.literal(true),
  denyLoopback: z.literal(true),
  denyUnixSockets: z.literal(true),
  ipcTransport: z.literal('inherited_anonymous_socketpair'),
  denyForkExecPostInit: z.literal(true),
  pgAuthMode: z.literal('scram-sha-256'),
  executorExcludedFromPgHba: z.literal(true),
  hostSensitiveFileReadProbeBlocked: z.literal(true),
  prewarmProvenNeverDispatched: z.boolean(),
};

/**
 * G01 / P0-01 Per-Run OS Hard Sandbox Contract across darwin / linux / win32.
 */
const PlatformSandboxProfileSchema = z.discriminatedUnion('platform', [
  z.object({
    platform: z.literal('darwin'),
    ...BaseSandboxFields,
    mechanism: z.literal('seatbelt_profile'),
    seatbeltProfileDigest: Sha256HexSchema,
    pipeEofSelfExit: z.literal(true),
  }),
  z
    .object({
      platform: z.literal('linux'),
      ...BaseSandboxFields,
      mechanism: z.literal('seccomp_bpf'),
      deniedSyscalls: z.array(z.string().min(2)).min(4),
      allowCloneThread: z.literal(true),
      prSetPdeathsig: z.literal(true),
      cgroupV2Enabled: z.literal(true),
      cgroupMaxMemoryMb: z.number().int().positive(),
    })
    .superRefine((val, ctx) => {
      const requiredDenied = [
        'io_uring_setup',
        'fork',
        'vfork',
        'execve',
      ] as const;
      for (const syscall of requiredDenied) {
        if (!val.deniedSyscalls.includes(syscall)) {
          ctx.addIssue({
            code: 'custom',
            path: ['deniedSyscalls'],
            message: `Linux seccomp profile MUST explicitly deny ${syscall} (G01 / RC8 Round 2 P2)`,
          });
        }
      }
    }),
  z.object({
    platform: z.literal('win32'),
    ...BaseSandboxFields,
    mechanism: z.literal('job_object_appcontainer'),
    jobActiveProcessLimit: z.literal(1),
    killOnJobClose: z.literal(true),
    appContainerIsolation: z.literal(true),
  }),
]);

export const OsSandboxProfileSchema = z.union([
  PlatformSandboxProfileSchema,
  z.strictObject({
    ...BaseSandboxFields,
    platform: z.literal('linux'),
    mechanism: z.literal('landlock_seccomp_bpf'),
    cgroupV2Enabled: z.literal(false),
    cgroupMaxMemoryMb: z.never().optional(),
    allowCloneThread: z.literal(true),
    prSetPdeathsig: z.literal(true),
    noNewPrivs: z.literal(true),
    landlockTruncateHandled: z.literal(true),
    seccompInstalled: z.literal(true),
    landlockAbi: z.number().int().min(3),
    rlimitAsBytes: z.number().int().positive(),
    rlimitNproc: z.number().int().positive(),
    deniedSyscalls: z.array(z.string().min(2)).min(4).refine(
      names => ['io_uring_setup', 'fork', 'vfork', 'execve'].every(name => names.includes(name)),
    ),
  }).refine(profile => !Object.hasOwn(profile, 'cgroupMaxMemoryMb')),
]);

/**
 * G02 / P0-02 Injection rejection taxonomy (including Round 2 P2 restored terms:
 * out_of_order / 错序 and nested_tool_swap / 嵌套换工具).
 */
export const G02InjectionClassSchema = z.enum([
  'duplicate_keys',
  'truncated_payload',
  'out_of_order',
  'nested_tool_swap',
  'arg_swap',
  'dual_ticket_consume',
  'stale_reconstruction',
]);

export const RawProviderCaptureSchema = z.discriminatedUnion('capturePoint', [
  z.object({
    capturePoint: z.literal('byok_sse_raw_bytes'),
    capturedBeforeSdkParse: z.literal(true),
    rawPayloadSha256: Sha256HexSchema,
    rawByteLength: z.number().int().positive(),
    canonicalArgsSha256: Sha256HexSchema,
    rejectedInjections: z.array(G02InjectionClassSchema).max(0),
  }),
  z.object({
    capturePoint: z.literal('n1x_vllm_raw_response'),
    capturedBeforeSdkParse: z.literal(true),
    rawPayloadSha256: Sha256HexSchema,
    rawByteLength: z.number().int().positive(),
    canonicalArgsSha256: Sha256HexSchema,
    serverToolParserName: z.string().min(1).max(128),
    serverReserializedBoundaryExplicit: z.literal(true),
    rejectedInjections: z.array(G02InjectionClassSchema).max(0),
  }),
  z.object({
    capturePoint: z.literal('gemini_structured_canonical'),
    capturedBeforeSdkParse: z.literal(true),
    canonicalArgsSha256: Sha256HexSchema,
    ambiguityValidated: z.literal(true),
    rejectedInjections: z.array(G02InjectionClassSchema).max(0),
  }),
]);

/**
 * Immutable one-time execution ticket issued by TS egress after G02 raw capture.
 */
export const OneTimeExecutionTicketSchema = z
  .object({
    ticketId: z.string().min(8).max(128),
    tenantId: TenantIdSchema,
    runId: z.string().min(6).max(128),
    callId: z.string().min(4).max(128),
    operationId: z.string().min(6).max(128),
    toolName: z.string().min(1).max(128),
    targetResourceId: z.string().min(1).max(128),
    evidenceVersion: z.number().int().positive(),
    purpose: AuthorizationPurposeSchema,
    destination: AuthorizationDestinationSchema,
    policyEpoch: EpochSchema,
    controlEpoch: EpochSchema,
    approvalRef: z.string().min(4).max(128),
    rawCapture: RawProviderCaptureSchema,
    status: z.enum(['issued', 'consumed', 'revoked', 'expired']),
    issuedAt: IsoTimestampSchema,
    expiresAt: IsoTimestampSchema,
    consumedAt: IsoTimestampSchema.nullable(),
  })
  .superRefine((val, ctx) => {
    if (val.status === 'consumed' && !val.consumedAt) {
      ctx.addIssue({
        code: 'custom',
        path: ['consumedAt'],
        message: 'Consumed one-time ticket must record consumedAt',
      });
    }
  });

/**
 * L196 recovery guardrail: re-issuing tickets during fault recovery MUST
 * explicitly exclude any operationId in pending, unknown, or manual_closed state.
 */
export const RecoveryTicketReissueRequestSchema = z
  .object({
    recoveryId: z.string().min(6).max(128),
    runId: z.string().min(6).max(128),
    targetOperationId: z.string().min(6).max(128),
    excludedPendingOperationIds: z.array(z.string().min(6)),
    excludedUnknownOperationIds: z.array(z.string().min(6)),
    excludedManualClosedOperationIds: z.array(z.string().min(6)),
    constraintsUnchanged: z.literal(true),
  })
  .superRefine((val, ctx) => {
    const blocked = new Set([
      ...val.excludedPendingOperationIds,
      ...val.excludedUnknownOperationIds,
      ...val.excludedManualClosedOperationIds,
    ]);
    if (blocked.has(val.targetOperationId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['targetOperationId'],
        message:
          'Cannot re-issue ticket for an operationId in pending, unknown, or manual_closed state',
      });
    }
  });

/**
 * Versioned Executor.run IPC frames over inherited anonymous socketpair
 * with physically separated dataFd and controlFd + credit flow control.
 * Shared contract boundary for M1 TS ToolLoopAgent and future blood-harness option.
 */
export const ExecutorRunRequestFrameSchema = z.object({
  ipcVersion: z.literal(EXECUTOR_IPC_VERSION),
  frameType: z.literal('executor.run.start'),
  channel: z.literal('data_fd'),
  creditBudget: z.number().int().positive().max(64),
  runId: z.string().min(6).max(128),
  executionId: z.string().min(6).max(128),
  recoveryId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  executionMode: ExecutionModeSchema,
  policyEpoch: EpochSchema,
  controlEpoch: EpochSchema,
  maxSteps: z.number().int().positive().max(16),
  maxRetries: z.literal(0),
  toolCallConcurrency: z.literal(1),
  timeoutMs: z.number().int().positive().max(180_000),
  sandbox: OsSandboxProfileSchema,
  allowedToolNames: z.array(z.string().min(1).max(128)),
  inputDigest: Sha256HexSchema,
});

export const ExecutorControlFrameSchema = z.object({
  ipcVersion: z.literal(EXECUTOR_IPC_VERSION),
  frameType: z.enum([
    'control.revoke_now',
    'control.heartbeat_ping',
    'control.heartbeat_pong',
    'control.credit_grant',
  ]),
  channel: z.literal('control_fd'),
  runId: z.string().min(6).max(128),
  controlEpoch: EpochSchema,
  sentAtNs: z.string().regex(/^\d+$/),
  creditDelta: z.number().int().nonnegative().optional(),
});

export const ExecutorToolTicketCallFrameSchema = z.object({
  ipcVersion: z.literal(EXECUTOR_IPC_VERSION),
  frameType: z.literal('executor.tool.invoke_ticket'),
  channel: z.literal('data_fd'),
  runId: z.string().min(6).max(128),
  callId: z.string().min(4).max(128),
  ticketId: z.string().min(8).max(128),
  atomicsEpochCheckedAtEgress: z.literal(true),
});

export const ExecutorRunResultFrameSchema = z.object({
  ipcVersion: z.literal(EXECUTOR_IPC_VERSION),
  frameType: z.literal('executor.run.finished'),
  channel: z.literal('data_fd'),
  runId: z.string().min(6).max(128),
  executionId: z.string().min(6).max(128),
  stopReason: z.enum([
    'completed',
    'revoked_by_control_epoch',
    'step_limit_reached',
    'timeout',
    'budget_exhausted',
    'sandbox_violation',
    'provider_error',
  ]),
  outputDigest: Sha256HexSchema.nullable(),
  toolCallsExecuted: z.number().int().nonnegative(),
  finishedAt: IsoTimestampSchema,
});

export const ExecutorIpcFrameSchema = z.discriminatedUnion('frameType', [
  ExecutorRunRequestFrameSchema,
  ExecutorToolTicketCallFrameSchema,
  ExecutorRunResultFrameSchema,
]);

export type OsSandboxProfile = z.infer<typeof OsSandboxProfileSchema>;
export type G02InjectionClass = z.infer<typeof G02InjectionClassSchema>;
export type RawProviderCapture = z.infer<typeof RawProviderCaptureSchema>;
export type OneTimeExecutionTicket = z.infer<
  typeof OneTimeExecutionTicketSchema
>;
export type RecoveryTicketReissueRequest = z.infer<
  typeof RecoveryTicketReissueRequestSchema
>;
export type ExecutorRunRequestFrame = z.infer<
  typeof ExecutorRunRequestFrameSchema
>;
export type ExecutorControlFrame = z.infer<typeof ExecutorControlFrameSchema>;
export type ExecutorRunResultFrame = z.infer<
  typeof ExecutorRunResultFrameSchema
>;
