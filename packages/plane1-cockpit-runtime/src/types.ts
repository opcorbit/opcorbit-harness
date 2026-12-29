/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ByosDriverId, ByosStreamEvent } from '../../plane1-byos-drivers/src/index';
import type { QuotaTrafficLightSnapshot, SerialBucketLockState } from '../../plane1-runtime-guard/src/index.ts';
import type { RunnerContainmentLevel, RunnerNodeState, CommuteRemoteSnapshot } from '../../plane1-remote-and-push/src/index';
import type { AutomationLeaseRecord, ManagedAutomationJob } from '../../plane1-automation-daemon/src/index.js';
import type { DecisionCard, LoadedBotWorkspace } from '../../plane1-isolation-and-bots/src/index.js';
import type {
  Plane1ClientBotsResponse,
  Plane1ClientDecisionsResponse,
  Plane1ClientHealthResponse,
  Plane1ClientQuotaResponse,
} from './client-types.ts';

export {
  PLANE1_CSRF_HEADER,
  PLANE1_HUMAN_CONFIRM_TOKEN_HEADER,
  PLANE1_SESSION_TOKEN_HEADER,
  type Plane1BrowserPreviewResponse,
  type Plane1ClientBotsResponse,
  type Plane1ClientDecisionsResponse,
  type Plane1ClientHealthResponse,
  type Plane1ClientQuotaResponse,
  type Plane1ClientStreamEvent,
  type Plane1ClientTurnSsePayload,
  type Plane1CockpitClientState,
  type Plane1CockpitStateListener,
  type Plane1DiffResponse,
  type Plane1EngineSwitchEvent,
  type Plane1HostBootstrapConfig,
  type Plane1HostBridge,
  type Plane1HumanConfirmBridge,
  type Plane1HumanConfirmContext,
  type Plane1HumanConfirmProvider,
  type Plane1MessagesResponse,
  type Plane1WorktreesResponse,
} from './client-types.ts';

export type Plane1RuntimeHealthResponse = Plane1ClientHealthResponse;

export interface Plane1QuotaResponse extends Plane1ClientQuotaResponse {
  readonly snapshot: QuotaTrafficLightSnapshot;
  readonly serialBucket: SerialBucketLockState;
}

export interface Plane1BotsResponse extends Plane1ClientBotsResponse {
  readonly workspaces: readonly LoadedBotWorkspace[];
}

export interface Plane1DecisionsResponse extends Plane1ClientDecisionsResponse {
  readonly cards: readonly DecisionCard[];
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
  byosNotice?: string;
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
