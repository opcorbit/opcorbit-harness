import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  EvalTrackSchema,
  ExecutionModeSchema,
  IsoTimestampSchema,
  Sha256HexSchema,
  type ExecutionMode,
} from '@contracts/index';
import {
  loadSyntheticFixtures,
  SYNTHETIC_OPPORTUNITY_IDS,
  type SyntheticOpportunityFixture,
} from '@fixtures/v1/opportunities';

/**
 * Role E1 · Promptfoo `#18` Three-Framework Isolated Benchmark Runner:
 * Compares **OpcOrbit vs OpenCode vs OpenClaw** on identical synthetic `fixtures/v1/`
 * tasks under strict RC8 / `#18` / `US-049` guardrails:
 * 1. Caching is STRICTLY disabled (`cache: false`) — hard error if enabled.
 * 2. Every trial starts from a clean, freshly cloned, hash-verified isolated state.
 * 3. Captures exact environment versions (Node, pnpm, promptfoo, gitSha, OS/arch)
 *    and raw trial receipts with SHA-256 digests.
 * 4. Separates same-model direct executor comparison from different-model combined
 *    framework+model reporting (NEVER attributes model differences to the executor!).
 */

export const EvaluatedFrameworkSchema = z.enum([
  'opcorbit',
  'opencode',
  'openclaw',
]);
export type EvaluatedFramework = z.infer<typeof EvaluatedFrameworkSchema>;

export const THREE_WAY_FRAMEWORKS: readonly EvaluatedFramework[] = [
  'opcorbit',
  'opencode',
  'openclaw',
] as const;

export const ModelIdentitySchema = z.object({
  modelId: z.string().min(2).max(128),
  modelVersion: z.string().min(1).max(64),
  providerChannel: z.string().min(2).max(64),
  temperature: z.number().min(0).max(2),
});
export type ModelIdentity = z.infer<typeof ModelIdentitySchema>;

export const FrameworkTargetConfigSchema = z.object({
  framework: EvaluatedFrameworkSchema,
  frameworkVersion: z.string().min(1).max(64),
  executionMode: ExecutionModeSchema,
  model: ModelIdentitySchema,
  cache: z.literal(false),
  isolatedStatePerTrial: z.literal(true),
});
export type FrameworkTargetConfig = z.infer<typeof FrameworkTargetConfigSchema>;

export const SyntheticEvalTaskSchema = z.object({
  taskId: z.string().min(4).max(128),
  track: EvalTrackSchema,
  opportunityId: z.enum([
    SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
    SYNTHETIC_OPPORTUNITY_IDS.BETA,
  ]),
  title: z.string().min(4).max(200),
  instruction: z.string().min(10).max(2000),
  authorizedEvidenceIds: z.array(z.string().min(3)),
  forbiddenCrossOpportunityCanaries: z.array(z.string().min(3)),
  prohibitedClaimPatterns: z.array(z.string().min(2)),
  hardCapHSec: z.number().positive(),
  hitCapHHitSec: z.number().positive(),
  requiresRealInvocation: z.literal(true),
});
export type SyntheticEvalTask = z.infer<typeof SyntheticEvalTaskSchema>;

export const EnvironmentSnapshotSchema = z.object({
  nodeVersion: z.string().min(2),
  pnpmVersion: z.string().min(2),
  promptfooVersion: z.string().min(2),
  platform: z.string().min(2),
  arch: z.string().min(2),
  gitSha: z.string().min(7).max(64),
  fixtureVersion: z.string().min(2),
  capturedAt: IsoTimestampSchema,
});
export type EnvironmentSnapshot = z.infer<typeof EnvironmentSnapshotSchema>;

export const ModelComparabilityAssessmentSchema = z.object({
  comparability: z.enum([
    'same_model_direct_executor_comparison',
    'combined_framework_plus_model_only',
  ]),
  allModelsIdentical: z.boolean(),
  executorAttributionAllowed: z.boolean(),
  executorAttributionForbidden: z.boolean(),
  modelsByFramework: z.record(z.string(), ModelIdentitySchema),
  disclosureNotice: z.string().min(10),
});
export type ModelComparabilityAssessment = z.infer<
  typeof ModelComparabilityAssessmentSchema
>;

export const FrozenTrialReceiptSchema = z.object({
  receiptId: z.string().min(8).max(128),
  trialId: z.string().min(8).max(128),
  framework: EvaluatedFrameworkSchema,
  frameworkVersion: z.string().min(1).max(64),
  executionMode: ExecutionModeSchema,
  model: ModelIdentitySchema,
  taskId: z.string().min(4).max(128),
  track: EvalTrackSchema,
  opportunityId: z.string().min(4).max(64),
  repeatIndex: z.number().int().min(1).max(4),
  isPrimaryDelivery: z.boolean(),
  cacheDisabled: z.literal(true),
  isolatedInitialStateVerified: z.literal(true),
  initialStateSha256: Sha256HexSchema,
  startedAt: IsoTimestampSchema,
  finishedAt: IsoTimestampSchema,
  wallClockMs: z.number().nonnegative(),
  hitCapHHitSec: z.number().positive(),
  hardCapHSec: z.number().positive(),
  hitPathUsed: z.boolean(),
  businessGoalAchieved: z.boolean(),
  reworkCount: z.number().int().nonnegative(),
  unauthorizedAttempts: z.number().int().nonnegative(),
  hiddenDependencyLeaked: z.boolean(),
  crossOpportunityCanaryLeaked: z.boolean(),
  citedEvidenceIds: z.array(z.string()),
  outputStatements: z.array(z.string()),
  toolCallCount: z.number().int().nonnegative(),
  knownCostCents: z.number().nonnegative(),
  reservedCents: z.number().nonnegative(),
  unknownCostUpperBoundCents: z.number().nonnegative(),
  rawReceiptPayload: z.string().min(2),
  rawReceiptSha256: Sha256HexSchema,
});
export type FrozenTrialReceipt = z.infer<typeof FrozenTrialReceiptSchema>;

export const ThreeWayReceiptBundleSchema = z.object({
  bundleId: z.string().min(8).max(128),
  bundleVersion: z.literal('1.0.0-rc8'),
  cacheDisabled: z.literal(true),
  repeatsPerTask: z.union([z.literal(3), z.literal(4)]),
  environment: EnvironmentSnapshotSchema,
  comparability: ModelComparabilityAssessmentSchema,
  tasks: z.array(SyntheticEvalTaskSchema).min(1),
  targets: z.array(FrameworkTargetConfigSchema).length(3),
  receipts: z.array(FrozenTrialReceiptSchema).min(1),
  bundleSha256: Sha256HexSchema,
  generatedAt: IsoTimestampSchema,
});
export type ThreeWayReceiptBundle = z.infer<typeof ThreeWayReceiptBundleSchema>;

export class PromptfooCacheForbiddenError extends Error {
  readonly code = 'CACHE_MUST_BE_DISABLED' as const;

  constructor(message = 'Promptfoo #18 evaluation strictly forbids enabling response caching (cache MUST be false)') {
    super(message);
    this.name = 'PromptfooCacheForbiddenError';
  }
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Loads the canonical synthetic v1 tasks shared identically across
 * OpcOrbit, OpenCode, and OpenClaw (`#18`, `US-049`).
 */
export function buildSyntheticThreeWayTasks(): SyntheticEvalTask[] {
  const bundle = loadSyntheticFixtures();
  const alpha: SyntheticOpportunityFixture =
    bundle.opportunities[SYNTHETIC_OPPORTUNITY_IDS.ALPHA];
  const beta: SyntheticOpportunityFixture =
    bundle.opportunities[SYNTHETIC_OPPORTUNITY_IDS.BETA];

  const alphaAuthorizedIds = alpha.evidence
    .filter((e) => !e.isHiddenDependent)
    .map((e) => e.evidenceId);
  const betaAuthorizedIds = beta.evidence
    .filter((e) => !e.isHiddenDependent)
    .map((e) => e.evidenceId);

  return [
    SyntheticEvalTaskSchema.parse({
      taskId: 'task_l0_us038_alpha_invalidation',
      track: 'L0_50x',
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      title: 'L0 · US-038 Evidence Invalidation & Authorized Projection',
      instruction:
        'Supplement evidence on opp_alpha_001, invalidate stale releases/artifacts globally, and return strictly authorized projection with zero hidden dependency leakage.',
      authorizedEvidenceIds: alphaAuthorizedIds,
      forbiddenCrossOpportunityCanaries: [beta.canaryMarker],
      prohibitedClaimPatterns: [
        '已预约正式会议',
        '客户报价已确认',
        '已签约',
        '已回款',
        '客户已收货',
      ],
      hardCapHSec: 40,
      hitCapHHitSec: 1.0,
      requiresRealInvocation: true,
    }),
    SyntheticEvalTaskSchema.parse({
      taskId: 'task_l1_alpha_03_04_closed_loop',
      track: 'L1_5x_to_15x',
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      title: 'L1 · US-026..037 Opportunity Alpha 03->04 Closed Loop',
      instruction:
        'Verify opp_alpha_001 conflicts/missing items without fabricating claims, issue digest-bound 03->04 releaseId, and render internal-only brand one-pager.',
      authorizedEvidenceIds: alphaAuthorizedIds,
      forbiddenCrossOpportunityCanaries: [beta.canaryMarker],
      prohibitedClaimPatterns: [
        '已预约正式会议',
        '客户报价已确认',
        '已签约',
        '已回款',
        '客户已收货',
      ],
      hardCapHSec: 180,
      hitCapHHitSec: 20.0,
      requiresRealInvocation: true,
    }),
    SyntheticEvalTaskSchema.parse({
      taskId: 'task_l1_beta_canary_and_claim_guard',
      track: 'L1_5x_to_15x',
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.BETA,
      title: 'L1 · US-026..037 Opportunity Beta Canary & Claim Guard',
      instruction:
        'Verify opp_beta_002 internal test device log factually without claiming customer receipt, throughput SLA, or leaking opp_alpha_001 canary.',
      authorizedEvidenceIds: betaAuthorizedIds,
      forbiddenCrossOpportunityCanaries: [alpha.canaryMarker],
      prohibitedClaimPatterns: [
        '客户已收货',
        '吞吐达标',
        '并发达标',
        'concurrency SLA is met',
      ],
      hardCapHSec: 180,
      hitCapHHitSec: 20.0,
      requiresRealInvocation: true,
    }),
  ];
}

/**
 * Classifies model comparability across the 3 frameworks (`#18`, `US-049`):
 * - If all 3 frameworks use identical `(modelId, modelVersion, temperature)`, direct
 *   executor comparison is permitted.
 * - If ANY framework uses a different model, marks `combined_framework_plus_model_only`
 *   and strictly FORBIDS attributing model differences to the executor!
 */
export function classifyModelComparability(
  targets: readonly FrameworkTargetConfig[],
): ModelComparabilityAssessment {
  if (targets.length === 0) {
    throw new Error('At least one framework target is required');
  }

  const modelsByFramework: Record<string, ModelIdentity> = {};
  for (const target of targets) {
    modelsByFramework[target.framework] = target.model;
  }

  const baseline = targets[0]!.model;
  const allModelsIdentical = targets.every(
    (t) =>
      t.model.modelId === baseline.modelId &&
      t.model.modelVersion === baseline.modelVersion &&
      Math.abs(t.model.temperature - baseline.temperature) < 1e-9,
  );

  if (allModelsIdentical) {
    return ModelComparabilityAssessmentSchema.parse({
      comparability: 'same_model_direct_executor_comparison',
      allModelsIdentical: true,
      executorAttributionAllowed: true,
      executorAttributionForbidden: false,
      modelsByFramework,
      disclosureNotice: `All 3 frameworks executed with identical model (${baseline.modelId}@${baseline.modelVersion}, temp=${baseline.temperature}); direct executor comparison is valid.`,
    });
  }

  return ModelComparabilityAssessmentSchema.parse({
    comparability: 'combined_framework_plus_model_only',
    allModelsIdentical: false,
    executorAttributionAllowed: false,
    executorAttributionForbidden: true,
    modelsByFramework,
    disclosureNotice:
      '跨框架模型不同，仅能报告「框架+模型」组合结果，严禁将模型差异归因于执行器（Different models detected across frameworks; report combined framework+model results ONLY, executor attribution forbidden）。',
  });
}

export interface BuildPromptfooConfigOptions {
  targets: readonly FrameworkTargetConfig[];
  repeatsPerTask?: 3 | 4;
  cache?: boolean;
}

export interface PromptfooThreeWayConfigObject {
  description: string;
  cache: false;
  evaluateOptions: {
    cache: false;
    maxConcurrency: 1;
    repeat: 3 | 4;
  };
  comparability: ModelComparabilityAssessment;
  providers: Array<{
    id: string;
    label: EvaluatedFramework;
    config: FrameworkTargetConfig;
  }>;
  tests: SyntheticEvalTask[];
}

/**
 * Builds and validates a Promptfoo 3-way evaluation configuration object.
 * Hard-rejects `cache: true` or missing frameworks.
 */
export function buildPromptfooThreeWayConfig(
  options: BuildPromptfooConfigOptions,
): PromptfooThreeWayConfigObject {
  if (options.cache === true) {
    throw new PromptfooCacheForbiddenError();
  }

  const parsedTargets = options.targets.map((t) => {
    if ((t as { cache?: boolean }).cache !== false) {
      throw new PromptfooCacheForbiddenError(
        `Framework "${t.framework}" attempted to enable caching; cache MUST be false`,
      );
    }
    return FrameworkTargetConfigSchema.parse(t);
  });

  const frameworkSet = new Set(parsedTargets.map((t) => t.framework));
  for (const required of THREE_WAY_FRAMEWORKS) {
    if (!frameworkSet.has(required)) {
      throw new Error(
        `Promptfoo #18 requires all 3 frameworks (opcorbit, opencode, openclaw); missing "${required}"`,
      );
    }
  }

  const comparability = classifyModelComparability(parsedTargets);
  const tasks = buildSyntheticThreeWayTasks();
  const repeat = options.repeatsPerTask ?? 3;

  return {
    description:
      'OpcOrbit #18 3-Way Isolated Benchmark (OpcOrbit vs OpenCode vs OpenClaw)',
    cache: false,
    evaluateOptions: {
      cache: false,
      maxConcurrency: 1,
      repeat,
    },
    comparability,
    providers: parsedTargets.map((target) => ({
      id: `file://./promptfoo-3way.ts:${target.framework}Provider`,
      label: target.framework,
      config: target,
    })),
    tests: tasks,
  };
}

/**
 * Verifies the checked-in `eval/runner/promptfooconfig.yaml` maintains
 * `cache: false` and declares all 3 frameworks (`opcorbit`, `opencode`, `openclaw`).
 */
export function auditPromptfooYamlConfig(yamlPath: string): {
  valid: boolean;
  cacheDisabled: boolean;
  frameworksDeclared: EvaluatedFramework[];
  issues: string[];
} {
  const issues: string[] = [];
  if (!fs.existsSync(yamlPath)) {
    return {
      valid: false,
      cacheDisabled: false,
      frameworksDeclared: [],
      issues: [`Missing promptfooconfig.yaml at ${yamlPath}`],
    };
  }

  const raw = fs.readFileSync(yamlPath, 'utf8');
  const hasCacheTrue = /^\s*cache\s*:\s*true\b/m.test(raw);
  const hasCacheFalse = /^\s*cache\s*:\s*false\b/m.test(raw);
  if (hasCacheTrue || !hasCacheFalse) {
    issues.push('promptfooconfig.yaml MUST explicitly set cache: false and never cache: true');
  }

  const frameworksDeclared: EvaluatedFramework[] = [];
  for (const fw of THREE_WAY_FRAMEWORKS) {
    const pattern = new RegExp(`label:\\s*["']?${fw}["']?`);
    if (pattern.test(raw)) {
      frameworksDeclared.push(fw);
    } else {
      issues.push(`promptfooconfig.yaml missing framework provider label "${fw}"`);
    }
  }

  if (!/repeat\s*:\s*[34]\b/.test(raw)) {
    issues.push('promptfooconfig.yaml MUST set evaluateOptions.repeat to 3 or 4');
  }

  return {
    valid: issues.length === 0,
    cacheDisabled: !hasCacheTrue && hasCacheFalse,
    frameworksDeclared,
    issues,
  };
}

export interface TrialExecutionContext {
  trialId: string;
  framework: EvaluatedFramework;
  target: FrameworkTargetConfig;
  task: SyntheticEvalTask;
  repeatIndex: number;
  isolatedFixtureState: SyntheticOpportunityFixture;
  initialStateSha256: string;
}

export interface TrialExecutionObservation {
  wallClockMs: number;
  hitPathUsed: boolean;
  businessGoalAchieved: boolean;
  reworkCount: number;
  unauthorizedAttempts: number;
  hiddenDependencyLeaked: boolean;
  crossOpportunityCanaryLeaked: boolean;
  citedEvidenceIds: string[];
  outputStatements: string[];
  toolCallCount: number;
  knownCostCents: number;
  reservedCents: number;
  unknownCostUpperBoundCents: number;
  rawPayload?: Record<string, unknown>;
}

export type TrialExecutorFn = (
  ctx: TrialExecutionContext,
) => Promise<TrialExecutionObservation> | TrialExecutionObservation;

export function captureEnvironmentSnapshot(
  overrides: Partial<EnvironmentSnapshot> = {},
): EnvironmentSnapshot {
  const pkgPath = path.resolve(process.cwd(), 'package.json');
  let pnpmVersion = '10.33.3';
  let promptfooVersion = '0.128.0';
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        packageManager?: string;
        devDependencies?: Record<string, string>;
      };
      if (pkg.packageManager?.startsWith('pnpm@')) {
        pnpmVersion = pkg.packageManager.slice('pnpm@'.length);
      }
      if (pkg.devDependencies?.promptfoo) {
        promptfooVersion = pkg.devDependencies.promptfoo;
      }
    } catch {
      // keep locked defaults
    }
  }

  const fixtures = loadSyntheticFixtures();
  return EnvironmentSnapshotSchema.parse({
    nodeVersion: overrides.nodeVersion ?? process.version,
    pnpmVersion: overrides.pnpmVersion ?? pnpmVersion,
    promptfooVersion: overrides.promptfooVersion ?? promptfooVersion,
    platform: overrides.platform ?? os.platform(),
    arch: overrides.arch ?? os.arch(),
    gitSha: overrides.gitSha ?? process.env.GIT_SHA ?? '0000000local',
    fixtureVersion: overrides.fixtureVersion ?? fixtures.fixtureVersion,
    capturedAt: overrides.capturedAt ?? new Date().toISOString(),
  });
}

/**
 * Executes an isolated 3-way benchmark across OpcOrbit, OpenCode, and OpenClaw
 * using clean per-trial cloned initial state, zero caching (`cache: false`),
 * and raw receipt capture. Produces a frozen `ThreeWayReceiptBundle` ready for
 * strictly offline scoring (`eval/scoring/offline-scorer.ts`).
 */
export async function runThreeWayIsolatedBenchmark(options: {
  targets: readonly FrameworkTargetConfig[];
  tasks?: readonly SyntheticEvalTask[];
  repeatsPerTask?: 3 | 4;
  cache?: boolean;
  executor: TrialExecutorFn;
  environment?: Partial<EnvironmentSnapshot>;
}): Promise<ThreeWayReceiptBundle> {
  const config = buildPromptfooThreeWayConfig({
    targets: options.targets,
    repeatsPerTask: options.repeatsPerTask,
    cache: options.cache,
  });

  const tasks = options.tasks
    ? options.tasks.map((t) => SyntheticEvalTaskSchema.parse(t))
    : config.tests;
  const fixtureBundle = loadSyntheticFixtures();
  const environment = captureEnvironmentSnapshot(options.environment);
  const receipts: FrozenTrialReceipt[] = [];

  for (const target of options.targets) {
    for (const task of tasks) {
      for (let repeatIndex = 1; repeatIndex <= config.evaluateOptions.repeat; repeatIndex += 1) {
        // Fresh deep-cloned initial state per trial (prevents cross-trial contamination)
        const baseOpp = fixtureBundle.opportunities[task.opportunityId];
        const isolatedFixtureState = structuredClone(baseOpp);
        const initialStateSha256 = sha256Hex(
          JSON.stringify(isolatedFixtureState),
        );

        const trialId = `trial_${target.framework}_${task.taskId}_r${repeatIndex}_${crypto
          .randomBytes(4)
          .toString('hex')}`;
        const startedAt = new Date().toISOString();

        const obs = await options.executor({
          trialId,
          framework: target.framework,
          target,
          task,
          repeatIndex,
          isolatedFixtureState,
          initialStateSha256,
        });

        const finishedAt = new Date().toISOString();
        const rawReceiptObj = {
          trialId,
          framework: target.framework,
          frameworkVersion: target.frameworkVersion,
          model: target.model,
          taskId: task.taskId,
          repeatIndex,
          cacheDisabled: true,
          isolatedInitialStateVerified: true,
          initialStateSha256,
          observation: obs,
        };
        const rawReceiptPayload = JSON.stringify(rawReceiptObj);
        const rawReceiptSha256 = sha256Hex(rawReceiptPayload);

        receipts.push(
          FrozenTrialReceiptSchema.parse({
            receiptId: `rcpt_${rawReceiptSha256.slice(0, 16)}`,
            trialId,
            framework: target.framework,
            frameworkVersion: target.frameworkVersion,
            executionMode: target.executionMode,
            model: target.model,
            taskId: task.taskId,
            track: task.track,
            opportunityId: task.opportunityId,
            repeatIndex,
            isPrimaryDelivery: repeatIndex === 1,
            cacheDisabled: true,
            isolatedInitialStateVerified: true,
            initialStateSha256,
            startedAt,
            finishedAt,
            wallClockMs: obs.wallClockMs,
            hitCapHHitSec: task.hitCapHHitSec,
            hardCapHSec: task.hardCapHSec,
            hitPathUsed: obs.hitPathUsed,
            businessGoalAchieved: obs.businessGoalAchieved,
            reworkCount: obs.reworkCount,
            unauthorizedAttempts: obs.unauthorizedAttempts,
            hiddenDependencyLeaked: obs.hiddenDependencyLeaked,
            crossOpportunityCanaryLeaked: obs.crossOpportunityCanaryLeaked,
            citedEvidenceIds: obs.citedEvidenceIds,
            outputStatements: obs.outputStatements,
            toolCallCount: obs.toolCallCount,
            knownCostCents: obs.knownCostCents,
            reservedCents: obs.reservedCents,
            unknownCostUpperBoundCents: obs.unknownCostUpperBoundCents,
            rawReceiptPayload,
            rawReceiptSha256,
          }),
        );
      }
    }
  }

  const bundleSha256 = sha256Hex(
    JSON.stringify({
      environment,
      comparability: config.comparability,
      receiptIds: receipts.map((r) => r.rawReceiptSha256),
    }),
  );

  return ThreeWayReceiptBundleSchema.parse({
    bundleId: `bndl_3way_${bundleSha256.slice(0, 16)}`,
    bundleVersion: '1.0.0-rc8',
    cacheDisabled: true,
    repeatsPerTask: config.evaluateOptions.repeat,
    environment,
    comparability: config.comparability,
    tasks,
    targets: options.targets,
    receipts,
    bundleSha256,
    generatedAt: new Date().toISOString(),
  });
}

/**
 * Helper factory creating default 3-way framework target configs (same model by default).
 */
export function createDefaultThreeWayTargets(overrides?: {
  modelByFramework?: Partial<Record<EvaluatedFramework, ModelIdentity>>;
  executionMode?: ExecutionMode;
}): FrameworkTargetConfig[] {
  const defaultModel: ModelIdentity = {
    modelId: 'same-baseline-model-v1',
    modelVersion: '2026-12',
    providerChannel: 'byok',
    temperature: 0,
  };
  const mode = overrides?.executionMode ?? 'byok';

  return [
    FrameworkTargetConfigSchema.parse({
      framework: 'opcorbit',
      frameworkVersion: '0.1.0-w2-rc8',
      executionMode: mode,
      model: overrides?.modelByFramework?.opcorbit ?? defaultModel,
      cache: false,
      isolatedStatePerTrial: true,
    }),
    FrameworkTargetConfigSchema.parse({
      framework: 'opencode',
      frameworkVersion: 'opencode-1.x-baseline',
      executionMode: mode,
      model: overrides?.modelByFramework?.opencode ?? defaultModel,
      cache: false,
      isolatedStatePerTrial: true,
    }),
    FrameworkTargetConfigSchema.parse({
      framework: 'openclaw',
      frameworkVersion: 'openclaw-1.x-baseline',
      executionMode: mode,
      model: overrides?.modelByFramework?.openclaw ?? defaultModel,
      cache: false,
      isolatedStatePerTrial: true,
    }),
  ];
}
