/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure structural host contracts for UnifiedWorkbench embedding (0 zod, 0 platform sniffing).
 */
import type { ActiveFlow } from '../stories/workflows';

export type WorkbenchChromeVariant = 'web' | 'desktop';
export type WorkbenchRuntimeHealth = 'connected' | 'reconnecting' | 'disconnected';
export type NavConversationRunIndicator = 'running' | 'needs_decision' | 'idle';

export interface DesktopChromeConfig {
  readonly overlayTitleBar: boolean;
  readonly trafficLightInsetLeftPx: number;
  readonly trafficLightTopPx: number;
}
export type WorkbenchDesktopChrome = DesktopChromeConfig;

export interface StoryOverlaySlotProps {
  readonly active: ActiveFlow;
  readonly change: (next: ActiveFlow) => void;
  readonly close: () => void;
  readonly plan: () => void;
}

export const WORKBENCH_PLATFORM_CAPABILITY_SCHEMA_VERSION = '2026.12.31-v1' as const;
export type WorkbenchClientPlatformKind = 'macos' | 'windows' | 'desktop_web' | 'ios' | 'android' | 'h5';
export type WorkbenchCapabilityAvailability = 'available' | 'unavailable' | 'requires_permission' | 'unsupported';
export type WorkbenchDetailSurfaceMode = 'side_drawer' | 'bottom_sheet';

export interface WorkbenchPlatformCapabilities {
  readonly schemaVersion: typeof WORKBENCH_PLATFORM_CAPABILITY_SCHEMA_VERSION;
  readonly platform: WorkbenchClientPlatformKind;
  readonly isDesktopNative: boolean;
  readonly isDesktopSurface: boolean;
  readonly isMobileSurface: boolean;
  readonly supportsLocalMcpbDrop: boolean;
  readonly supportsLocalSkillDirImport: boolean;
  readonly runsConnectorsOnHostOrAppliance: boolean;
  readonly supportsVoiceMicInput: WorkbenchCapabilityAvailability;
  readonly supportsNativeQuickCapture: boolean;
  readonly supportsHardwareConfirmation: WorkbenchCapabilityAvailability;
  readonly defaultDetailSurfaceMode: WorkbenchDetailSurfaceMode;
  readonly connectorExecutionHostNotice: string;
}

export const DESKTOP_MACOS_CAPABILITIES: WorkbenchPlatformCapabilities = Object.freeze({
  schemaVersion: WORKBENCH_PLATFORM_CAPABILITY_SCHEMA_VERSION, platform: 'macos',
  isDesktopNative: true, isDesktopSurface: true, isMobileSurface: false,
  supportsLocalMcpbDrop: true, supportsLocalSkillDirImport: true, runsConnectorsOnHostOrAppliance: false,
  supportsVoiceMicInput: 'unavailable', supportsNativeQuickCapture: false,
  supportsHardwareConfirmation: 'unavailable', defaultDetailSurfaceMode: 'side_drawer',
  connectorExecutionHostNotice: '连接器可在受控本机隔离环境或所连主控端运行',
});
