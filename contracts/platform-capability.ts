/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Six-Platform Capability Contract (Role I Exclusive · Pure Types & Pure Functions).
 * ZERO DOM, browser, Node, or host global references (`window`, `navigator`, `__TAURI__`).
 * Missing, malformed, or platform-contradictory capabilities ALWAYS fail closed.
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

export function isWebBrowserPlatform(platform: ClientPlatformKind): boolean {
  return platform === 'desktop_web' || platform === 'h5';
}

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
    const expectedDesktopNative = isDesktopNativePlatform(val.platform);
    const expectedMobileSurface = isMobilePlatform(val.platform);
    const expectedDesktopSurface = !expectedMobileSurface;
    const expectedWebBrowser = isWebBrowserPlatform(val.platform);
    const expectedDetailSurface: DetailSurfaceMode = expectedMobileSurface
      ? 'bottom_sheet'
      : 'side_drawer';

    if (val.isDesktopNative !== expectedDesktopNative) {
      ctx.addIssue({
        code: 'custom',
        path: ['isDesktopNative'],
        message: `isDesktopNative must be ${String(expectedDesktopNative)} for platform "${val.platform}"`,
      });
    }
    if (val.isMobileSurface !== expectedMobileSurface) {
      ctx.addIssue({
        code: 'custom',
        path: ['isMobileSurface'],
        message: `isMobileSurface must be ${String(expectedMobileSurface)} for platform "${val.platform}"`,
      });
    }
    if (val.isDesktopSurface !== expectedDesktopSurface) {
      ctx.addIssue({
        code: 'custom',
        path: ['isDesktopSurface'],
        message: `isDesktopSurface must be ${String(expectedDesktopSurface)} for platform "${val.platform}"`,
      });
    }
    if (val.defaultDetailSurfaceMode !== expectedDetailSurface) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultDetailSurfaceMode'],
        message: `defaultDetailSurfaceMode must be "${expectedDetailSurface}" for platform "${val.platform}"`,
      });
    }
    if (val.supportsLocalMcpbDrop !== expectedDesktopNative) {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsLocalMcpbDrop'],
        message: `supportsLocalMcpbDrop must be ${String(expectedDesktopNative)} for platform "${val.platform}"`,
      });
    }
    if (val.supportsLocalSkillDirImport !== expectedDesktopNative) {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsLocalSkillDirImport'],
        message: `supportsLocalSkillDirImport must be ${String(expectedDesktopNative)} for platform "${val.platform}"`,
      });
    }
    if (!expectedDesktopNative && !val.runsConnectorsOnHostOrAppliance) {
      ctx.addIssue({
        code: 'custom',
        path: ['runsConnectorsOnHostOrAppliance'],
        message:
          'Non-desktop platforms MUST honestly disclose that connectors execute on host/appliance',
      });
    }
    if (expectedWebBrowser && val.supportsNativeQuickCapture) {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsNativeQuickCapture'],
        message: `Web platform "${val.platform}" MUST NOT claim native quick-capture support`,
      });
    }
    if (expectedWebBrowser && val.supportsHardwareConfirmation !== 'unsupported') {
      ctx.addIssue({
        code: 'custom',
        path: ['supportsHardwareConfirmation'],
        message: `Web platform "${val.platform}" MUST keep supportsHardwareConfirmation="unsupported"`,
      });
    }
    const expectedNotice = val.runsConnectorsOnHostOrAppliance
      ? REMOTE_CONNECTOR_HOST_NOTICE_ZH
      : LOCAL_CONNECTOR_HOST_NOTICE_ZH;
    if (val.connectorExecutionHostNotice !== expectedNotice) {
      ctx.addIssue({
        code: 'custom',
        path: ['connectorExecutionHostNotice'],
        message:
          'connectorExecutionHostNotice MUST match runsConnectorsOnHostOrAppliance execution topology',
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

/**
 * Deterministic, fail-closed six-platform capability resolver.
 * - Platform-inherent fields are always computed exclusively from `platform`.
 * - Unknown / omitted runtime availability probes ALWAYS default to fail-closed (`'unavailable'` or `false`).
 */
export function resolvePlatformCapabilities(
  platform: ClientPlatformKind,
  overrides: PlatformCapabilityRuntimeOverrides = {},
): PlatformCapabilities {
  const desktopNative = isDesktopNativePlatform(platform);
  const mobileSurface = isMobilePlatform(platform);
  const desktopSurface = !mobileSurface;
  const webBrowser = isWebBrowserPlatform(platform);

  const runsOnHostOrAppliance = desktopNative
    ? overrides.connectorTopology === 'remote_host_or_appliance'
    : true;

  const voiceMicInput: CapabilityAvailability =
    overrides.voiceMicAvailability ?? 'unavailable';

  const hardwareConfirmation: CapabilityAvailability = webBrowser
    ? 'unsupported'
    : (overrides.hardwareConfirmationAvailability ?? 'unavailable');

  const nativeQuickCapture = webBrowser
    ? false
    : overrides.nativeQuickCaptureEnabled === true;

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

export type BooleanCapabilityKey =
  | 'supportsLocalMcpbDrop'
  | 'supportsLocalSkillDirImport'
  | 'runsConnectorsOnHostOrAppliance'
  | 'supportsNativeQuickCapture';

export type AvailabilityCapabilityKey =
  | 'supportsVoiceMicInput'
  | 'supportsHardwareConfirmation';

export type QueryableCapabilityKey =
  | BooleanCapabilityKey
  | AvailabilityCapabilityKey;

const BOOLEAN_CAPABILITY_KEYS: ReadonlySet<string> = new Set<BooleanCapabilityKey>([
  'supportsLocalMcpbDrop',
  'supportsLocalSkillDirImport',
  'runsConnectorsOnHostOrAppliance',
  'supportsNativeQuickCapture',
]);

const AVAILABILITY_CAPABILITY_KEYS: ReadonlySet<string> =
  new Set<AvailabilityCapabilityKey>([
    'supportsVoiceMicInput',
    'supportsHardwareConfirmation',
  ]);

/**
 * Strictly typed fail-closed capability predicate:
 * - Boolean keys require strict `=== true` (malformed strings like `'available'` return `false`).
 * - Availability enum keys require strict `=== 'available'` (malformed booleans like `true` return `false`).
 * - Missing, null, undefined, or unknown keys return `false`.
 */
export function isCapabilityAvailable(
  capabilities: Partial<PlatformCapabilities> | null | undefined,
  key: QueryableCapabilityKey,
): boolean {
  if (!capabilities || typeof capabilities !== 'object') {
    return false;
  }
  if (!Object.hasOwn(capabilities, key)) {
    return false;
  }
  const value: unknown = capabilities[key];
  if (BOOLEAN_CAPABILITY_KEYS.has(key)) {
    return value === true;
  }
  if (AVAILABILITY_CAPABILITY_KEYS.has(key)) {
    return value === 'available';
  }
  return false;
}

/**
 * Parses an untrusted/unknown capability payload fail-closed.
 * - Platform-inherent fields are ALWAYS recomputed & locked via `resolvePlatformCapabilities(platform)`.
 * - Contradictory payloads never elevate privileges or alter layout surface modes; only valid
 *   platform-permitted runtime probes are retained (otherwise converged fail-closed to `unavailable`/`false`).
 * - Unknown/missing platforms fall back to the strictest `desktop_web` profile.
 */
export function parsePlatformCapabilitiesFailClosed(
  raw: unknown,
): PlatformCapabilities {
  const full = PlatformCapabilitiesSchema.safeParse(raw);
  if (full.success) {
    return full.data;
  }

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const parsedPlatform = ClientPlatformKindSchema.safeParse(record.platform);
    if (parsedPlatform.success) {
      const platform = parsedPlatform.data;
      const voice = CapabilityAvailabilitySchema.safeParse(
        record.supportsVoiceMicInput,
      );
      const hardware = CapabilityAvailabilitySchema.safeParse(
        record.supportsHardwareConfirmation,
      );
      return resolvePlatformCapabilities(platform, {
        connectorTopology:
          isDesktopNativePlatform(platform) &&
          record.runsConnectorsOnHostOrAppliance === false
            ? 'local_host'
            : 'remote_host_or_appliance',
        voiceMicAvailability: voice.success ? voice.data : 'unavailable',
        hardwareConfirmationAvailability: hardware.success
          ? hardware.data
          : 'unavailable',
        nativeQuickCaptureEnabled: record.supportsNativeQuickCapture === true,
      });
    }
  }

  return resolvePlatformCapabilities('desktop_web', {
    connectorTopology: 'remote_host_or_appliance',
    voiceMicAvailability: 'unavailable',
    hardwareConfirmationAvailability: 'unsupported',
    nativeQuickCaptureEnabled: false,
  });
}
