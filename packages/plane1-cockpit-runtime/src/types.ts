/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BrowserOpsState,
  CockpitEngineId,
  CockpitMessage,
  DiffFileItem,
  DiffLineAnnotation,
  EngineOption,
  EngineSelection,
  ExecutionMode,
  NeedsYouDecisionItem,
  PersistentBotItem,
  QuotaBucketItem,
  SessionSummaryItem,
  SingleActiveOwnership,
  WorktreeItem,
} from '../../plane1-cockpit-ui/src/index';
import type { ByosDriverId, ByosStreamEvent } from '../../plane1-byos-drivers/src/index';
import type { QuotaTrafficLightSnapshot, SerialBucketLockState } from '../../plane1-runtime-guard/src/index.ts';
import type { RunnerContainmentLevel, RunnerNodeState, CommuteRemoteSnapshot } from '../../plane1-remote-and-push/src/index';
import type { AutomationLeaseRecord, ManagedAutomationJob } from '../../plane1-automation-daemon/src/index.js';
import type { DecisionCard, LoadedBotWorkspace } from '../../plane1-isolation-and-bots/src/index.js';

export const PLANE1_SESSION_TOKEN_HEADER = 'x-opcorbit-session-token' as const;
export const PLANE1_CSRF_HEADER = 'x-opcorbit-csrf' as const;
export const PLANE1_HUMAN_CONFIRM_TOKEN_HEADER =
  'x-opcorbit-human-confirm-token' as const;

export interface Plane1RuntimeHealthResponse {
  readonly ok: true;
  readonly plane: 'plane1';
  readonly executionMode: ExecutionMode;
  readonly host: string;
  readonly port: number;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
  readonly activeRunCount: number;
  readonly uptimeMs: number;
  readonly serverTime: string;
  readonly packagesWired: readonly string[];
}

export interface Plane1QuotaResponse {
  readonly ok: true;
  readonly snapshot: QuotaTrafficLightSnapshot;
  readonly serialBucket: SerialBucketLockState;
  readonly buckets: readonly QuotaBucketItem[];
  readonly singleActiveOwnership: SingleActiveOwnership;
}

export interface Plane1BotsResponse {
  readonly ok: true;
  readonly bots: readonly PersistentBotItem[];
  readonly workspaces: readonly LoadedBotWorkspace[];
  readonly engines: readonly EngineOption[];
  readonly defaultEngineSelection: EngineSelection;
}

export interface Plane1WorktreesResponse {
  readonly ok: true;
  readonly worktrees: readonly WorktreeItem[];
  readonly repos: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly rootPath: string;
    readonly defaultBranch: string;
  }>;
}

export interface Plane1DiffResponse {
  readonly ok: true;
  readonly worktreeId: string;
  readonly files: readonly DiffFileItem[];
  readonly annotations: readonly DiffLineAnnotation[];
}

export interface Plane1DecisionsResponse {
  readonly ok: true;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
  readonly decisions: readonly NeedsYouDecisionItem[];
  readonly cards: readonly DecisionCard[];
}

export interface Plane1MessagesResponse {
  readonly ok: true;
  readonly botId: string | null;
  readonly messages: readonly CockpitMessage[];
  readonly sessions: readonly SessionSummaryItem[];
}

export interface Plane1BrowserPreviewResponse {
  readonly ok: true;
  readonly sessionId: string;
  readonly browserOps: BrowserOpsState;
}

export interface Plane1AutomationJobsResponse {
  readonly ok: true;
  readonly jobs: readonly ManagedAutomationJob[];
  readonly leases: readonly AutomationLeaseRecord[];
}

export interface Plane1RunnerNodesResponse {
  readonly ok: true;
  readonly nodes: readonly RunnerNodeState[];
  readonly eligiblePlane1NodeIds: readonly string[];
  readonly excludedPlane2NodeIds: readonly string[];
}

export interface Plane1RunnerDispatchHttpRequest {
  readonly nodeId: string;
  readonly dispatchId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly controlEpoch?: number;
  readonly timeoutMs?: number;
  readonly gracePeriodMs?: number;
  readonly requiredContainmentLevel?: RunnerContainmentLevel;
}

export interface Plane1MobileCommuteResponse {
  readonly ok: true;
  readonly snapshot: CommuteRemoteSnapshot;
  readonly registeredPushDeviceCount: number;
}

export interface Plane1TurnRequestBody {
  readonly runId?: string;
  readonly botId: string;
  readonly sessionId?: string;
  readonly worktreeId?: string | null;
  readonly driverId?: ByosDriverId;
  readonly model?: string;
  readonly effort?: string;
  readonly prompt: string;
  readonly mentions?: readonly string[];
}

export interface Plane1TurnSsePayload {
  readonly runId: string;
  readonly sessionId: string;
  readonly botId: string;
  readonly event: ByosStreamEvent;
}

/**
 * Public non-sensitive bootstrap metadata embedded in `GET /` HTML.
 * Strictly NEVER contains `sessionToken` or `humanConfirmToken` (passed out-of-band
 * via Tauri IPC / host bridge / test init script).
 */
export interface Plane1HostBootstrapConfig {
  readonly apiBaseUrl: string;
  readonly executionMode: ExecutionMode;
  readonly initialBotId: string | null;
  readonly initialWorktreeId: string | null;
  readonly initialBrowserSessionId: string;
  readonly initialBrowserTargetUrl: string | null;
}

export interface Plane1HostBridge {
  readonly getSessionToken: () => string;
  readonly getHumanConfirmToken?: () => string | null;
}

export interface Plane1CockpitClientState {
  readonly executionMode: ExecutionMode;
  readonly bots: readonly PersistentBotItem[];
  readonly activeBotId: string | null;
  readonly worktrees: readonly WorktreeItem[];
  readonly activeWorktreeId: string | null;
  readonly sessions: readonly SessionSummaryItem[];
  readonly quotas: readonly QuotaBucketItem[];
  readonly singleActiveOwnership: SingleActiveOwnership;
  readonly engines: readonly EngineOption[];
  readonly engineSelection: EngineSelection;
  readonly messages: readonly CockpitMessage[];
  readonly decisions: readonly NeedsYouDecisionItem[];
  readonly diffFiles: readonly DiffFileItem[];
  readonly diffAnnotations: readonly DiffLineAnnotation[];
  readonly browserOps: BrowserOpsState | null;
  readonly isTurnRunning: boolean;
  readonly activeRunId: string | null;
  readonly lastRevocationReason: string | null;
  readonly errorMessage: string | null;
}

export type Plane1CockpitStateListener = (state: Plane1CockpitClientState) => void;

export interface Plane1EngineSwitchEvent {
  readonly engine: CockpitEngineId;
  readonly model: string;
  readonly effort: EngineSelection['effort'];
}
