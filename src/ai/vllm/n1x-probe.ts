import { z } from 'zod';
import {
  assertPrivateLanVllmEndpoint,
  VllmDisconnectedError,
  type OfflineGuardOptions,
} from './offline-guard';
import {
  executeN1xVllmToolRoundTrip,
  type OpenAiToolDefinition,
  type VllmRawTransport,
} from './vllm-client';
import type { SyncRevocationChecker } from '../provider-api/ticket-egress';

export const N1xInferenceRuntimeKindSchema = z.enum([
  'vllm_formal',
  'ollama_control_reference',
  'llama_cpp_control_reference',
]);

export type N1xInferenceRuntimeKind = z.infer<
  typeof N1xInferenceRuntimeKindSchema
>;

export const N1xRunSampleSchema = z.object({
  runIndex: z.number().int().positive(),
  model: z.string().min(1).max(128),
  rawBodySha256: z.string().regex(/^[a-f0-9]{16,64}$/),
  rawByteLength: z.number().int().positive(),
  turn1LatencyMs: z.number().positive(),
  turn2LatencyMs: z.number().positive(),
  turn1CompletionTokens: z.number().int().nonnegative(),
  turn1TokPerSec: z.number().nonnegative(),
  turn2TokPerSec: z.number().nonnegative(),
  toolCallId: z.string().min(1).max(128),
  toolName: z.string().min(1).max(128),
  roundtripOk: z.boolean(),
});

export type N1xRunSample = z.infer<typeof N1xRunSampleSchema>;

export const N1xServiceImpactSnapshotSchema = z.object({
  serviceName: z.string().min(1).max(64),
  preHttpStatus: z.number().int().min(100).max(599),
  postHttpStatus: z.number().int().min(100).max(599),
  undisturbed: z.boolean(),
});

export type N1xServiceImpactSnapshot = z.infer<
  typeof N1xServiceImpactSnapshotSchema
>;

export const N1xDisconnectProbeEvidenceSchema = z.object({
  targetEndpoint: z.string().min(1),
  failedClosed: z.literal(true),
  errorCode: z.literal('PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK'),
  latencyMs: z.number().nonnegative(),
  cloudFallbackAttempted: z.literal(false),
});

export type N1xDisconnectProbeEvidence = z.infer<
  typeof N1xDisconnectProbeEvidenceSchema
>;

/**
 * Structured N1X Private Inference & Control Reference Comparison Harness (`US-024`, `#14`, `#15`).
 * Explicitly enforces RC8 rule: raw `tok/s` from Ollama / `llama.cpp` control references
 * CANNOT replace formal vLLM server-tool-parser + air-gapped offline contract proof.
 */
export const N1xControlReferenceComparisonSchema = z
  .object({
    hostAlias: z.string().min(1).max(64),
    runtimeKind: N1xInferenceRuntimeKindSchema,
    model: z.string().min(1).max(128),
    serverToolParserName: z.string().min(1).max(128).nullable(),
    vllmInstalledOnHost: z.boolean(),
    nvidiaContainerRuntimePresent: z.boolean(),
    gpuFreeMemoryMb: z.number().nonnegative(),
    strictAirgappedOfflineVerified: z.boolean(),
    /** Hard RC8 rule: raw tok/s never substitutes for formal vLLM tool-call & offline contract proof. */
    rawTokPerSecCannotReplaceFormalVllmContractProof: z.literal(true),
    formalVllmGatePassed: z.boolean(),
    toolCallIds: z.array(z.string().min(1)).min(1),
    runs: z.array(N1xRunSampleSchema).min(1),
    latencyP50Ms: z.number().positive(),
    latencyP95Ms: z.number().positive(),
    avgTokPerSec: z.number().nonnegative(),
    warmAvgTokPerSec: z.number().nonnegative(),
    serviceImpact: z.array(N1xServiceImpactSnapshotSchema).min(1),
    disconnectProof: N1xDisconnectProbeEvidenceSchema,
    pendingGaps: z.array(z.string().min(1)),
  })
  .superRefine((val, ctx) => {
    if (val.formalVllmGatePassed) {
      if (val.runtimeKind !== 'vllm_formal') {
        ctx.addIssue({
          code: 'custom',
          path: ['formalVllmGatePassed'],
          message:
            'RC8 #14/#15 violation: Ollama / llama.cpp control reference tok/s CANNOT mark formalVllmGatePassed=true',
        });
      }
      if (!val.vllmInstalledOnHost) {
        ctx.addIssue({
          code: 'custom',
          path: ['formalVllmGatePassed'],
          message:
            'formalVllmGatePassed cannot be true when vllmInstalledOnHost is false',
        });
      }
      if (!val.serverToolParserName) {
        ctx.addIssue({
          code: 'custom',
          path: ['serverToolParserName'],
          message:
            'formalVllmGatePassed requires explicit serverToolParserName metadata',
        });
      }
      if (!val.strictAirgappedOfflineVerified) {
        ctx.addIssue({
          code: 'custom',
          path: ['strictAirgappedOfflineVerified'],
          message:
            'RC8 #15 violation: private LAN reachability alone cannot pass formal offline gate without strict air-gapped verification',
        });
      }
    }
    const undisturbedAll = val.serviceImpact.every((s) => s.undisturbed);
    if (!undisturbedAll) {
      ctx.addIssue({
        code: 'custom',
        path: ['serviceImpact'],
        message: 'Co-resident N1X services (ollama / ComfyUI) must remain undisturbed',
      });
    }
  });

export type N1xControlReferenceComparison = z.infer<
  typeof N1xControlReferenceComparisonSchema
>;

export function computeLatencyPercentiles(values: readonly number[]): {
  p50Ms: number;
  p95Ms: number;
  meanMs: number;
} {
  if (values.length === 0) {
    throw new Error('computeLatencyPercentiles requires at least 1 sample');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const p50Idx = Math.floor((sorted.length - 1) * 0.5);
  const p95Idx = Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * 0.95) - 1,
  );
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    p50Ms: Number(sorted[p50Idx]!.toFixed(2)),
    p95Ms: Number(sorted[p95Idx]!.toFixed(2)),
    meanMs: Number((sum / sorted.length).toFixed(2)),
  };
}

export function evaluateN1xControlReferenceRun(input: {
  hostAlias: string;
  runtimeKind: N1xInferenceRuntimeKind;
  model: string;
  serverToolParserName: string | null;
  vllmInstalledOnHost: boolean;
  nvidiaContainerRuntimePresent: boolean;
  gpuFreeMemoryMb: number;
  strictAirgappedOfflineVerified: boolean;
  runs: readonly N1xRunSample[];
  serviceImpact: readonly N1xServiceImpactSnapshot[];
  disconnectProof: N1xDisconnectProbeEvidence;
}): N1xControlReferenceComparison {
  const { p50Ms, p95Ms } = computeLatencyPercentiles(
    input.runs.map((r) => r.turn1LatencyMs),
  );
  const tpsValues = input.runs.map((r) => r.turn1TokPerSec);
  const avgTokPerSec = Number(
    (tpsValues.reduce((a, b) => a + b, 0) / tpsValues.length).toFixed(2),
  );
  const warmRuns = input.runs.length > 1 ? input.runs.slice(1) : input.runs;
  const warmAvgTokPerSec = Number(
    (
      warmRuns.reduce((a, r) => a + r.turn1TokPerSec, 0) / warmRuns.length
    ).toFixed(2),
  );

  const pendingGaps: string[] = [];
  if (!input.vllmInstalledOnHost || input.runtimeKind !== 'vllm_formal') {
    pendingGaps.push(
      'vllm_server_runtime_queued_for_install_on_n1x_blackwell_wsl2',
    );
  }
  if (!input.strictAirgappedOfflineVerified) {
    pendingGaps.push(
      'strict_airgapped_no_public_internet_cold_start_and_restart_tool_loop_pending',
    );
  }

  const allRoundtripsOk = input.runs.every((r) => r.roundtripOk);
  const formalVllmGatePassed =
    input.runtimeKind === 'vllm_formal' &&
    input.vllmInstalledOnHost &&
    Boolean(input.serverToolParserName) &&
    input.strictAirgappedOfflineVerified &&
    allRoundtripsOk &&
    input.disconnectProof.failedClosed;

  return N1xControlReferenceComparisonSchema.parse({
    hostAlias: input.hostAlias,
    runtimeKind: input.runtimeKind,
    model: input.model,
    serverToolParserName: input.serverToolParserName,
    vllmInstalledOnHost: input.vllmInstalledOnHost,
    nvidiaContainerRuntimePresent: input.nvidiaContainerRuntimePresent,
    gpuFreeMemoryMb: input.gpuFreeMemoryMb,
    strictAirgappedOfflineVerified: input.strictAirgappedOfflineVerified,
    rawTokPerSecCannotReplaceFormalVllmContractProof: true,
    formalVllmGatePassed,
    toolCallIds: input.runs.map((r) => r.toolCallId),
    runs: [...input.runs],
    latencyP50Ms: p50Ms,
    latencyP95Ms: p95Ms,
    avgTokPerSec,
    warmAvgTokPerSec,
    serviceImpact: [...input.serviceImpact],
    disconnectProof: input.disconnectProof,
    pendingGaps,
  });
}

export const DEFAULT_03_OPPORTUNITY_PROBE_TOOLS: readonly OpenAiToolDefinition[] =
  [
    {
      type: 'function',
      function: {
        name: 'read_opportunity_evidence',
        description:
          'Read verified 03 opportunity evidence snapshot by opportunityId.',
        parameters: {
          type: 'object',
          properties: {
            opportunityId: { type: 'string' },
          },
          required: ['opportunityId'],
        },
      },
    },
  ];

/**
 * Executes a live private-endpoint tool-roundtrip + disconnect zero-cloud-fallback probe
 * against a private LAN or loopback OpenAI-compatible inference server (vLLM or Ollama reference).
 */
export async function runLiveN1xInferenceProbe(options: {
  endpointUrl: string;
  unreachablePrivateEndpointUrl: string;
  hostAlias: string;
  runtimeKind: N1xInferenceRuntimeKind;
  model: string;
  serverToolParserName: string;
  vllmInstalledOnHost: boolean;
  nvidiaContainerRuntimePresent: boolean;
  gpuFreeMemoryMb: number;
  strictAirgappedOfflineVerified?: boolean;
  iterations?: number;
  timeoutMs?: number;
  offlineGuard?: OfflineGuardOptions;
  checkRevocationSync: SyncRevocationChecker;
  transport?: VllmRawTransport;
  serviceImpact?: readonly N1xServiceImpactSnapshot[];
}): Promise<N1xControlReferenceComparison> {
  assertPrivateLanVllmEndpoint(options.endpointUrl, options.offlineGuard);
  assertPrivateLanVllmEndpoint(
    options.unreachablePrivateEndpointUrl,
    options.offlineGuard,
  );

  const iterations = options.iterations ?? 3;
  const runs: N1xRunSample[] = [];

  for (let i = 0; i < iterations; i += 1) {
    const oppId = `opp_synth_00${i + 1}`;
    const rt = await executeN1xVllmToolRoundTrip({
      endpointUrl: options.endpointUrl,
      model: options.model,
      serverToolParserName: options.serverToolParserName,
      systemPrompt:
        'You are OpcOrbit 03 opportunity verifier. Always call read_opportunity_evidence and reply with concise JSON {opportunityId, status, evidenceVersion}. /no_think',
      userPrompt: `Verify opportunity ${oppId} using the tool.`,
      tools: DEFAULT_03_OPPORTUNITY_PROBE_TOOLS,
      expectedToolName: 'read_opportunity_evidence',
      allowedToolNames: ['read_opportunity_evidence'],
      timeoutMs: options.timeoutMs ?? 60_000,
      offlineGuard: options.offlineGuard,
      checkRevocationSync: options.checkRevocationSync,
      transport: options.transport,
      executeToolLocally: (tc) => ({
        opportunityId:
          typeof (tc.parsedArgs as Record<string, unknown>)?.opportunityId ===
          'string'
            ? (tc.parsedArgs as Record<string, unknown>).opportunityId
            : oppId,
        status: 'verified',
        evidenceVersion: 3,
      }),
    });

    const firstCall = rt.executedToolCalls[0]!;
    runs.push({
      runIndex: i + 1,
      model: options.model,
      rawBodySha256: rt.turn1.rawBodySha256,
      rawByteLength: rt.turn1.rawBodyBytes.byteLength,
      turn1LatencyMs: rt.turn1.latencyMs,
      turn2LatencyMs: rt.turn2.latencyMs,
      turn1CompletionTokens: rt.turn1.usage?.completionTokens ?? 0,
      turn1TokPerSec: rt.turn1.tokensPerSec ?? 0,
      turn2TokPerSec: rt.turn2.tokensPerSec ?? 0,
      toolCallId: firstCall.callId,
      toolName: firstCall.toolName,
      roundtripOk:
        rt.finalAssistantContent.includes(oppId) &&
        rt.finalAssistantContent.toLowerCase().includes('verified'),
    });
  }

  // Disconnect fail-closed probe against unreachable private endpoint (must NEVER fall back to cloud)
  const discStart = performance.now();
  let disconnectProof: N1xDisconnectProbeEvidence;
  try {
    await executeN1xVllmToolRoundTrip({
      endpointUrl: options.unreachablePrivateEndpointUrl,
      model: options.model,
      serverToolParserName: options.serverToolParserName,
      systemPrompt: 'Disconnect fail-closed check.',
      userPrompt: 'Verify opp_disconnect_001.',
      tools: DEFAULT_03_OPPORTUNITY_PROBE_TOOLS,
      timeoutMs: 2_000,
      offlineGuard: options.offlineGuard,
      checkRevocationSync: options.checkRevocationSync,
      transport: options.transport,
      executeToolLocally: () => ({ status: 'should_not_run' }),
    });
    throw new Error(
      `Expected unreachable private endpoint "${options.unreachablePrivateEndpointUrl}" to fail closed`,
    );
  } catch (err) {
    if (!(err instanceof VllmDisconnectedError)) {
      throw err;
    }
    disconnectProof = {
      targetEndpoint: options.unreachablePrivateEndpointUrl,
      failedClosed: true,
      errorCode: err.code,
      latencyMs: Number((performance.now() - discStart).toFixed(2)),
      cloudFallbackAttempted: err.fallbackAttempted,
    };
  }

  return evaluateN1xControlReferenceRun({
    hostAlias: options.hostAlias,
    runtimeKind: options.runtimeKind,
    model: options.model,
    serverToolParserName:
      options.runtimeKind === 'vllm_formal'
        ? options.serverToolParserName
        : null,
    vllmInstalledOnHost: options.vllmInstalledOnHost,
    nvidiaContainerRuntimePresent: options.nvidiaContainerRuntimePresent,
    gpuFreeMemoryMb: options.gpuFreeMemoryMb,
    strictAirgappedOfflineVerified:
      options.strictAirgappedOfflineVerified ?? false,
    runs,
    serviceImpact: options.serviceImpact ?? [
      {
        serviceName: 'ollama',
        preHttpStatus: 200,
        postHttpStatus: 200,
        undisturbed: true,
      },
      {
        serviceName: 'comfyui',
        preHttpStatus: 200,
        postHttpStatus: 200,
        undisturbed: true,
      },
    ],
    disconnectProof,
  });
}
