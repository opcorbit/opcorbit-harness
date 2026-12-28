export {
  ScopedCacheStore,
  defaultScopedCache,
  type CacheScope,
} from './scoped-cache';
export {
  opcorbitFetch,
  type SameOriginFetchOptions,
  type FetchResult,
} from './fetch-client';
export { SseCursorTracker, type SseIngestOutcome } from './sse-client';
export {
  AuthoritativeServerStateSchema,
  ContinuityHandoffPointerSchema,
  ContinuityResourceKindSchema,
  DeviceContinuityStore,
  HostTopologyModeSchema,
  LocalUncommittedDraftSchema,
  createContinuityHandoff,
  resumeOnTargetDevice,
  type AuthoritativeServerState,
  type ContinuityHandoffPointer,
  type ContinuityResourceKind,
  type CreateContinuityHandoffInput,
  type HostTopologyMode,
  type LocalUncommittedDraft,
  type ResumeOnTargetDeviceInput,
  type ResumeOnTargetDeviceResult,
} from './continuity';
export {
  OfflineSyncController,
  type ActiveIdentityScope,
  type AuthoritativeSnapshotReloadResult,
  type NetworkConnectivityState,
  type OfflineSseProcessOutcome,
  type PendingOperationRecord,
  type ReconciledOperationReceipt,
  type ScreenClearEvent,
  type SubmitClientActionInput,
  type SubmitClientActionOutcome,
} from './offline-sync';
