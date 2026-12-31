/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Six-Platform Capability Contract (Role I Exclusive · Pure Types & Pure Functions).
 * ZERO DOM, browser, Node, or host global references (`window`, `navigator`, `__TAURI__`).
 * Missing or unknown capabilities ALWAYS fail closed to unavailable / false.
 */

import { z } from 'zod';

export const PLATFORM_CAPABILITY_SCHEMA_VERSION = '2026.12.31-v1' as const;

export const ClientPlatformKindSchema = z.enum([
  'macos',
  'windows',
  'desktop_web',
  'ios',
  'android',
  'h5',
]);

export type ClientPlatformKind = z.infer<typeof ClientPlatformKindSchema>;

export const CapabilityAvailabilitySchema = z.enum([
  'available',
  'unavailable',
  'requires_permission',
  'unsupported',
]);

export type CapabilityAvailability = z.infer<typeof CapabilityAvailabilitySchema>;

export const DetailSurfaceModeSchema = z.enum(['side_drawer', 'bottom_sheet']);

export type DetailSurfaceMode = z.infer<typeof DetailSurfaceModeSchema>;

export const ConnectorExecutionTopologySchema = z.enum([
  'local_host',
  'remote_host_or_appliance',
]);

export type ConnectorExecutionTopology = z.infer<
  typeof ConnectorExecutionTopologySchema
>;

export const PlatformCapabilitiesSchema = z
  .object({
    schemaVersion: z.literal(PLATFORM_CAPABILITY_SCHEMA_VERSION),
    platform: ClientPlatformKindSchema,
    isDesktopNative: z.boolean(),
    isDesktopSurface: z.boolean(),
    isMobileSurface: z.boolean(),
    supportsLocalMcpbDrop: z.boolean(),
    supportsLocalSkillDirImport: z.boolean(),
    runsConnectorsOnHostOrAppliance: z.boolean(),
    supportsVoiceMicInput: CapabilityAvailabilitySchema,
    supportsNativeQuickCapture: z.boolean(),
    supportsHardwareConfirmation: CapabilityAvailabilitySchema,
    defaultDetailSurfaceMode: DetailSurfaceModeSchema,
    connectorExecutionHostNotice: z.string().min(1).max(200),
  })
  .strict()
  .superRefine((val, ctx) => {
    const isDesktopNative =
      val.platform === 'macos' || val.platform === 'windows';
    if (!isDesktopNative && val.supportsLocalMcpbDrop) {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsLocalMcpbDrop'],
        message:
          'Non-desktop platforms MUST NOT claim local .mcpb drag-and-drop support',
      });
    }
    if (!isDesktopNative && val.supportsLocalSkillDirImport) {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsLocalSkillDirImport'],
        message:
          'Non-desktop platforms MUST NOT claim local SKILL.md directory import support',
      });
    }
    if (!isDesktopNative && !val.runsConnectorsOnHostOrAppliance) {
      ctx.addIssue({
        code: 'custom',
        path: ['runsConnectorsOnHostOrAppliance'],
        message:
          'Non-desktop platforms MUST honestly disclose that connectors execute on host/appliance',
      });
    }
  });

export type PlatformCapabilities = z.infer<typeof PlatformCapabilitiesSchema>;

export interface PlatformCapabilityRuntimeOverrides {
  readonly connectorTopology?: ConnectorExecutionTopology;
  readonly voiceMicAvailability?: CapabilityAvailability;
  readonly hardwareConfirmationAvailability?: CapabilityAvailability;
  readonly nativeQuickCaptureEnabled?: boolean;
}

export const REMOTE_CONNECTOR_HOST_NOTICE_ZH =
  '连接器运行于主控端或一体机，当前终端仅执行远程管理与安全审批' as const;

export const LOCAL_CONNECTOR_HOST_NOTICE_ZH =
  '连接器可在受控本机隔离环境或所连主控端运行' as const;

export function isDesktopNativePlatform(platform: ClientPlatformKind): boolean {
  return platform === 'macos' || platform === 'windows';
}

export function isMobilePlatform(platform: ClientPlatformKind): boolean {
  return platform === 'ios' || platform === 'android' || platform === 'h5';
}

/**
 * Deterministic, fail-closed six-platform capability resolver.
 * - Unknown / omitted runtime availability probes ALWAYS default to fail-closed (`'unavailable'` or `false`).
 * - Non-desktop platforms can NEVER be elevated to local `.mcpb` drop or local `SKILL.md` dir import.
 */
export function resolvePlatformCapabilities(
  platform: ClientPlatformKind,
  overrides: PlatformCapabilityRuntimeOverrides = {},
): PlatformCapabilities {
  const desktopNative = isDesktopNativePlatform(platform);
  const mobileSurface = isMobilePlatform(platform);
  const desktopSurface = !mobileSurface;

  const runsOnHostOrAppliance = desktopNative
    ? overrides.connectorTopology === 'remote_host_or_appliance'
    : true;

  const voiceMicInput: CapabilityAvailability =
    overrides.voiceMicAvailability ?? 'unavailable';

  const hardwareConfirmation: CapabilityAvailability = (() => {
    if (platform === 'desktop_web' || platform === 'h5') {
      return 'unsupported';
    }
    return overrides.hardwareConfirmationAvailability ?? 'unavailable';
  })();

  const nativeQuickCapture =
    desktopNative || platform === 'ios' || platform === 'android'
      ? overrides.nativeQuickCaptureEnabled === true
      : false;

  return PlatformCapabilitiesSchema.parse({
    schemaVersion: PLATFORM_CAPABILITY_SCHEMA_VERSION,
    platform,
    isDesktopNative: desktopNative,
    isDesktopSurface: desktopSurface,
    isMobileSurface: mobileSurface,
    supportsLocalMcpbDrop: desktopNative,
    supportsLocalSkillDirImport: desktopNative,
    runsConnectorsOnHostOrAppliance: runsOnHostOrAppliance,
    supportsVoiceMicInput: voiceMicInput,
    supportsNativeQuickCapture: nativeQuickCapture,
    supportsHardwareConfirmation: hardwareConfirmation,
    defaultDetailSurfaceMode: mobileSurface ? 'bottom_sheet' : 'side_drawer',
    connectorExecutionHostNotice: runsOnHostOrAppliance
      ? REMOTE_CONNECTOR_HOST_NOTICE_ZH
      : LOCAL_CONNECTOR_HOST_NOTICE_ZH,
  });
}

export type QueryableCapabilityKey =
  | 'supportsLocalMcpbDrop'
  | 'supportsLocalSkillDirImport'
  | 'runsConnectorsOnHostOrAppliance'
  | 'supportsVoiceMicInput'
  | 'supportsNativeQuickCapture'
  | 'supportsHardwareConfirmation';

/**
 * Fail-closed capability predicate: returns `true` ONLY when strictly `true` or `'available'`.
 * Missing, malformed, `'unavailable'`, `'requires_permission'`, or `'unsupported'` all return `false`.
 */
export function isCapabilityAvailable(
  capabilities: Partial<PlatformCapabilities> | null | undefined,
  key: QueryableCapabilityKey,
): boolean {
  if (!capabilities || typeof capabilities !== 'object') {
    return false;
  }
  const value = capabilities[key];
  if (typeof value === 'boolean') {
    return value;
  }
  return value === 'available';
}

/**
 * Parses an untrusted/unknown capability payload fail-closed.
 * On any schema violation or unknown platform, falls back to the strictest non-desktop read-only profile.
 */
export function parsePlatformCapabilitiesFailClosed(
  raw: unknown,
): PlatformCapabilities {
  const parsed = PlatformCapabilitiesSchema.safeParse(raw);
  if (parsed.success) {
    return parsed.data;
  }
  return resolvePlatformCapabilities('desktop_web', {
    connectorTopology: 'remote_host_or_appliance',
    voiceMicAvailability: 'unavailable',
    hardwareConfirmationAvailability: 'unsupported',
    nativeQuickCaptureEnabled: false,
  });
}
