/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * W1-I-Contracts Verification Suite (Role I Exclusive).
 * Covers:
 * 1. P0-01 Browser-bundleable `contracts/index.ts` (zero `node:*`, esbuild browser build on real client entries)
 * 2. `contracts/design-tokens.ts` (Constitution v0.2, dark normal/hover button WCAG AA, unrounded contrast threshold)
 * 3. `contracts/platform-capability.ts` (all 6 platforms round-trip, single-field contradiction fail-closed, strict typed predicate)
 * 4. `contracts/ui-copy-guard.ts` (sentence-scoped jargon incl. AccessPanel.tsx:359, verification_details-only 64-hex exemption)
 * 5. `contracts/control-plane-epoch-check.ts` + `control-plane-epoch-check-node.ts` (bounded 400 factory, independent UTF-8 vectors + WebCrypto verify)
 * 6. `work/cross-platform-v0.1/hash-index.json` (on-disk byte-for-byte SHA-256 parity & zero local paths)
 */

import { createHash, generateKeyPairSync, webcrypto } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AUTHORITATIVE_CHINESE_ROLE_NAMES,
  AUTHORITATIVE_PERMISSION_LABELS,
  AUTHORITATIVE_UI_LABELS,
  CONTROL_EPOCH_CHECK_PATH,
  DARK_CSS_VARIABLES,
  DARK_PALETTE_TOKENS,
  INTERNAL_SELF_USE_NOTICE,
  LAYOUT_METRICS,
  LIGHT_CSS_VARIABLES,
  LIGHT_PALETTE_TOKENS,
  LOCAL_CONNECTOR_HOST_NOTICE_ZH,
  REMOTE_CONNECTOR_HOST_NOTICE_ZH,
  ROLE_BADGE_TOKENS,
  ClientPlatformKindSchema,
  ControlEpochCheckErrorResponseSchema,
  PlatformCapabilitiesSchema,
  computeContrastRatio,
  containsMandatoryByosNotice,
  createControlEpochCheckErrorResponse,
  inspectUiCopy,
  isCapabilityAvailable,
  meetsWcagAA,
  parsePlatformCapabilitiesFailClosed,
  renderDesignTokensCss,
  resolvePlatformCapabilities,
  serializeEpochCheckSigningPayload,
  validateControlEpochCheckRequest,
  validatePermissionSegmentLabel,
  type ClientPlatformKind,
  type PlatformCapabilities,
  type UiCopySurface,
} from '@contracts/index';
import {
  signControlEpochCheckResponse,
  verifyControlEpochCheckResponseSignature,
} from '@contracts/control-plane-epoch-check-node';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const rootRequire = createRequire(path.join(ROOT_DIR, 'package.json'));

describe('P0-01 · Shared contracts/index.ts Zero node:* & Browser Bundleability Guard', () => {
  it('ensures contracts/index.ts never re-exports node-only modules and contains zero transitive node:* imports', () => {
    const indexSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'contracts/index.ts'),
      'utf8',
    );
    expect(indexSrc).not.toContain('control-plane-epoch-check-node');

    const exportedModules = [
      ...indexSrc.matchAll(/from\s+['"](\.\/[^'"]+)['"]/g),
    ].map((m) => m[1]!);
    expect(exportedModules.length).toBeGreaterThanOrEqual(15);

    for (const relMod of exportedModules) {
      const filePath = path.join(ROOT_DIR, 'contracts', `${relMod.slice(2)}.ts`);
      const src = fs.readFileSync(filePath, 'utf8');
      expect(
        src,
        `Shared contract ${relMod} re-exported by contracts/index.ts must not import node:*`,
      ).not.toMatch(/from\s+['"]node:[^'"]+['"]/);
    }
  });

  it('bundles real browser client entries (src/client-runtime/index.ts & features/shell/WorkbenchShell.tsx) via esbuild platform=browser with 0 errors', async () => {
    const tsxPkgPath = rootRequire.resolve('tsx/package.json');
    const esbuild = createRequire(tsxPkgPath)('esbuild') as {
      build: (opts: Record<string, unknown>) => Promise<{
        outputFiles: Array<{ path: string; contents: Uint8Array }>;
      }>;
    };

    for (const entry of [
      'src/client-runtime/index.ts',
      'features/shell/WorkbenchShell.tsx',
    ]) {
      const result = await esbuild.build({
        absWorkingDir: ROOT_DIR,
        entryPoints: [entry],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        write: false,
        logLevel: 'silent',
        outdir: 'out',
        external: ['react', 'next/*', 'lucide-react'],
      });
      expect(
        result.outputFiles.length,
        `Expected browser bundle output for ${entry}`,
      ).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('W1-I-Contracts · contracts/design-tokens.ts', () => {
  it('locks Six-Platform Design Constitution v0.2 Light & Dark palette values and layout rulers', () => {
    expect(LIGHT_PALETTE_TOKENS.rail).toBe('#fcfcfe');
    expect(LIGHT_PALETTE_TOKENS.panel).toBe('#f7f8fa');
    expect(LIGHT_PALETTE_TOKENS.canvas).toBe('#fdfdfe');
    expect(LIGHT_PALETTE_TOKENS.surface).toBe('#ffffff');
    expect(LIGHT_PALETTE_TOKENS.primary).toBe('#455bc4');
    expect(LIGHT_PALETTE_TOKENS.primaryHover).toBe('#4357bf');
    expect(LIGHT_PALETTE_TOKENS.selectedBg).toBe('#e9edff');
    expect(LIGHT_PALETTE_TOKENS.border).toBe('#e9ebf1');
    expect(LIGHT_PALETTE_TOKENS.textPrimary).toBe('#222632');
    expect(LIGHT_PALETTE_TOKENS.textSecondary).toBe('#565e70');

    expect(DARK_PALETTE_TOKENS.rail).toBe('#1c1e24');
    expect(DARK_PALETTE_TOKENS.panel).toBe('#23262e');
    expect(DARK_PALETTE_TOKENS.canvas).toBe('#191b24');
    expect(DARK_PALETTE_TOKENS.primary).toBe('#97a7fc');
    expect(DARK_PALETTE_TOKENS.solidPrimary).toBe('#5267d1');
    expect(DARK_PALETTE_TOKENS.selectedBg).toBe('#343d63');
    expect(DARK_PALETTE_TOKENS.border).toBe('#383d49');
    expect(DARK_PALETTE_TOKENS.textPrimary).toBe('#ecedf1');

    expect(ROLE_BADGE_TOKENS.map((r) => [r.labelZh, r.lightInk])).toEqual([
      ['幕僚长', '#6249d1'],
      ['研究员', '#3759bf'],
      ['需求专员', '#28796d'],
      ['工程师', '#a3530f'],
      ['发布专员', '#af416b'],
    ]);

    expect(LAYOUT_METRICS.desktopRailWidthPx).toBe(64);
    expect(LAYOUT_METRICS.desktopTreeWidthPx).toBe(224);
    expect(LAYOUT_METRICS.mobileBreakpointPx).toBe(768);
    expect(LAYOUT_METRICS.mobileBottomNavMaxSlots).toBe(4);
    expect(LAYOUT_METRICS.mobileBottomNavSlots).toHaveLength(4);
    expect(LAYOUT_METRICS.minTouchTargetPx).toBe(44);
    expect(LAYOUT_METRICS.mobileInputMinFontSizePx).toBe(16);
    expect(LAYOUT_METRICS.fifthNavigationSlotLabel).toBe('功能中心');
  });

  it('P1-04 & Bugbot #1: satisfies WCAG AA >= 4.5:1 across ALL real consumer Light & Dark normal + hover pairs', () => {
    for (const prefix of ['--wb30-', '--home-', '--chat-', '--p1-']) {
      expect(
        Object.keys(LIGHT_CSS_VARIABLES).some((k) => k.startsWith(prefix)),
      ).toBe(true);
      expect(
        Object.keys(DARK_CSS_VARIABLES).some((k) => k.startsWith(prefix)),
      ).toBe(true);
    }
    expect(Object.keys(LIGHT_CSS_VARIABLES).sort()).toEqual(
      Object.keys(DARK_CSS_VARIABLES).sort(),
    );

    const consumerPairs: Array<[string, string, string]> = [
      // Light consumer pairs
      ['light globals button normal (--inverse / --primary)', LIGHT_CSS_VARIABLES['--inverse']!, LIGHT_CSS_VARIABLES['--primary']!],
      ['light globals button hover (--inverse / --primaryHover)', LIGHT_CSS_VARIABLES['--inverse']!, LIGHT_CSS_VARIABLES['--primaryHover']!],
      ['light p1 button normal (--p1-primary-fg / --p1-primary)', LIGHT_CSS_VARIABLES['--p1-primary-fg']!, LIGHT_CSS_VARIABLES['--p1-primary']!],
      ['light p1 button hover (--p1-primary-fg / --p1-primary-hover)', LIGHT_CSS_VARIABLES['--p1-primary-fg']!, LIGHT_CSS_VARIABLES['--p1-primary-hover']!],
      ['light home button (--home-on-primary / --home-primary)', LIGHT_CSS_VARIABLES['--home-on-primary']!, LIGHT_CSS_VARIABLES['--home-primary']!],
      ['light chat button (--chat-primary-text / --chat-primary)', LIGHT_CSS_VARIABLES['--chat-primary-text']!, LIGHT_CSS_VARIABLES['--chat-primary']!],
      ['light text/canvas', LIGHT_CSS_VARIABLES['--wb30-text']!, LIGHT_CSS_VARIABLES['--home-bg']!],
      ['light secondary/panel', LIGHT_CSS_VARIABLES['--wb30-muted']!, LIGHT_CSS_VARIABLES['--wb30-panel']!],
      ['light accent/canvas', LIGHT_CSS_VARIABLES['--wb30-accent']!, LIGHT_CSS_VARIABLES['--home-bg']!],
      ['light selectedInk/selectedBg', LIGHT_CSS_VARIABLES['--activeInk']!, LIGHT_CSS_VARIABLES['--wb30-selected']!],
      // Dark consumer pairs (explicitly catches former 2.27:1 white-on-#97a7fc bug)
      ['dark globals button normal (--inverse / --primary)', DARK_CSS_VARIABLES['--inverse']!, DARK_CSS_VARIABLES['--primary']!],
      ['dark globals button hover (--inverse / --primaryHover)', DARK_CSS_VARIABLES['--inverse']!, DARK_CSS_VARIABLES['--primaryHover']!],
      ['dark p1 button normal (--p1-primary-fg / --p1-primary)', DARK_CSS_VARIABLES['--p1-primary-fg']!, DARK_CSS_VARIABLES['--p1-primary']!],
      ['dark p1 button hover (--p1-primary-fg / --p1-primary-hover)', DARK_CSS_VARIABLES['--p1-primary-fg']!, DARK_CSS_VARIABLES['--p1-primary-hover']!],
      ['dark home button (--home-on-primary / --home-primary)', DARK_CSS_VARIABLES['--home-on-primary']!, DARK_CSS_VARIABLES['--home-primary']!],
      ['dark chat button (--chat-primary-text / --chat-primary)', DARK_CSS_VARIABLES['--chat-primary-text']!, DARK_CSS_VARIABLES['--chat-primary']!],
      ['dark text/canvas', DARK_CSS_VARIABLES['--wb30-text']!, DARK_CSS_VARIABLES['--home-bg']!],
      ['dark secondary/panel', DARK_CSS_VARIABLES['--wb30-muted']!, DARK_CSS_VARIABLES['--wb30-panel']!],
      ['dark accent/canvas (--wb30-accent / --home-bg)', DARK_CSS_VARIABLES['--wb30-accent']!, DARK_CSS_VARIABLES['--home-bg']!],
      ['dark p1-accent/canvas (--p1-accent / --p1-bg)', DARK_CSS_VARIABLES['--p1-accent']!, DARK_CSS_VARIABLES['--p1-bg']!],
      ['dark primary text on canvas (--primary / --bg)', DARK_CSS_VARIABLES['--primary']!, DARK_CSS_VARIABLES['--bg']!],
      ['dark selectedInk/selectedBg', DARK_CSS_VARIABLES['--activeInk']!, DARK_CSS_VARIABLES['--wb30-selected']!],
    ];

    for (const role of ROLE_BADGE_TOKENS) {
      consumerPairs.push([`light role ${role.labelZh}`, role.lightInk, role.lightBg]);
      consumerPairs.push([`dark role ${role.labelZh}`, role.darkInk, role.darkBg]);
    }

    for (const [label, fg, bg] of consumerPairs) {
      const ratio = computeContrastRatio(fg, bg);
      expect(
        meetsWcagAA(fg, bg),
        `${label} (${fg} on ${bg}) contrast ${ratio.toFixed(4)}:1 must be >= 4.5:1`,
      ).toBe(true);
    }

    expect(renderDesignTokensCss()).toBe(renderDesignTokensCss());
  });

  it('N-P1-02: mechanically extracts same-rule background+color CSS variable pairs across all 5 real consumer stylesheets and verifies unrounded WCAG AA >= 4.5:1 in both Light and Dark', () => {
    expect(LIGHT_CSS_VARIABLES['--home-subtle']).toBe('#f5f6fa');
    expect(DARK_CSS_VARIABLES['--home-subtle']).toBe('#222635');

    const consumerCssFiles = [
      'src/ui/theme/globals.css',
      'packages/plane1-cockpit-ui/src/styles/plane1-cockpit.css',
      'app/cockpit/workbench.css',
      'features/today/wb30/home.module.css',
      'features/assignment/wb30/chat/chat.module.css',
    ];

    const extractedPairs: Array<{
      file: string;
      selector: string;
      fgVar: string;
      bgVar: string;
    }> = [];
    const seen = new Set<string>();

    for (const relPath of consumerCssFiles) {
      const css = fs
        .readFileSync(path.join(ROOT_DIR, relPath), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '');
      for (const match of css.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
        const selector = match[1]!.trim().replace(/\s+/g, ' ');
        const declarations = match[2]!
          .split(';')
          .map((d) => d.trim())
          .filter(Boolean);
        let bgVar: string | null = null;
        let fgVar: string | null = null;
        for (const decl of declarations) {
          const colonIdx = decl.indexOf(':');
          if (colonIdx === -1) continue;
          const prop = decl.slice(0, colonIdx).trim().toLowerCase();
          const val = decl.slice(colonIdx + 1).trim();
          if (prop === 'background' || prop === 'background-color') {
            const varMatch = val.match(/^var\(\s*(--[a-zA-Z0-9_-]+)/);
            if (varMatch) bgVar = varMatch[1]!;
          } else if (prop === 'color') {
            const varMatch = val.match(/^var\(\s*(--[a-zA-Z0-9_-]+)/);
            if (varMatch) fgVar = varMatch[1]!;
          }
        }
        if (
          bgVar &&
          fgVar &&
          LIGHT_CSS_VARIABLES[bgVar]?.startsWith('#') &&
          LIGHT_CSS_VARIABLES[fgVar]?.startsWith('#')
        ) {
          const key = `${relPath}|${fgVar}|${bgVar}`;
          if (!seen.has(key)) {
            seen.add(key);
            extractedPairs.push({ file: relPath, selector, fgVar, bgVar });
          }
        }
      }
    }

    // Must cover real consumer rules including `--home-subtle` background pairs
    expect(extractedPairs.length).toBeGreaterThanOrEqual(35);
    expect(
      extractedPairs.some(
        (p) => p.fgVar === '--home-muted' && p.bgVar === '--home-subtle',
      ),
    ).toBe(true);
    expect(
      extractedPairs.some(
        (p) => p.fgVar === '--home-accent' && p.bgVar === '--home-subtle',
      ),
    ).toBe(true);

    // Also include parent/child rule pair `.quote` (`--home-text` on `--home-subtle`)
    extractedPairs.push({
      file: 'features/today/wb30/home.module.css',
      selector: '.quote strong',
      fgVar: '--home-text',
      bgVar: '--home-subtle',
    });

    for (const pair of extractedPairs) {
      const lightFg = LIGHT_CSS_VARIABLES[pair.fgVar]!;
      const lightBg = LIGHT_CSS_VARIABLES[pair.bgVar]!;
      const darkFg = DARK_CSS_VARIABLES[pair.fgVar]!;
      const darkBg = DARK_CSS_VARIABLES[pair.bgVar]!;

      const lightRatio = computeContrastRatio(lightFg, lightBg);
      const darkRatio = computeContrastRatio(darkFg, darkBg);

      expect(
        meetsWcagAA(lightFg, lightBg),
        `Light consumer pair ${pair.file} (${pair.selector}): ${pair.fgVar}(${lightFg}) on ${pair.bgVar}(${lightBg}) = ${lightRatio.toFixed(4)}:1 < 4.5`,
      ).toBe(true);
      expect(
        meetsWcagAA(darkFg, darkBg),
        `Dark consumer pair ${pair.file} (${pair.selector}): ${pair.fgVar}(${darkFg}) on ${pair.bgVar}(${darkBg}) = ${darkRatio.toFixed(4)}:1 < 4.5`,
      ).toBe(true);
    }
  });

  it('P2-01: evaluates WCAG AA using unrounded contrast ratios on both sides of the 4.5 threshold', () => {
    // #7071af on #ffffff has exact ratio ~4.49676 < 4.5 (must NOT round up to 4.50)
    const belowRatio = computeContrastRatio('#7071af', '#ffffff');
    expect(belowRatio).toBeLessThan(4.5);
    expect(belowRatio).toBeGreaterThan(4.49);
    expect(meetsWcagAA('#7071af', '#ffffff')).toBe(false);

    // #6f70ae on #ffffff is strictly >= 4.5
    const aboveRatio = computeContrastRatio('#6f70ae', '#ffffff');
    expect(aboveRatio).toBeGreaterThanOrEqual(4.5);
    expect(meetsWcagAA('#6f70ae', '#ffffff')).toBe(true);
  });
});

describe('W1-I-Contracts · contracts/platform-capability.ts', () => {
  it('contains zero DOM or host global references in source', () => {
    const src = fs.readFileSync(
      path.join(ROOT_DIR, 'contracts/platform-capability.ts'),
      'utf8',
    );
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    expect(codeOnly).not.toMatch(
      /\b(?:window|document|navigator|__TAURI__|__TAURI_INTERNALS__|localStorage|sessionStorage)\b/,
    );
  });

  it('P1-03: enforces full 6-platform round-trip and rejects & locks single-field contradictions across all 6 platforms', () => {
    const allPlatforms: readonly ClientPlatformKind[] = [
      'macos',
      'windows',
      'desktop_web',
      'ios',
      'android',
      'h5',
    ];
    expect(ClientPlatformKindSchema.options).toEqual(allPlatforms);

    // Valid round-trip for every platform
    for (const platform of allPlatforms) {
      const resolved = resolvePlatformCapabilities(platform);
      expect(PlatformCapabilitiesSchema.safeParse(resolved).success).toBe(true);
      expect(parsePlatformCapabilitiesFailClosed(resolved)).toEqual(resolved);
    }

    // H5 single-field contradictions (all 9 inherent fields)
    const h5Base = resolvePlatformCapabilities('h5');
    const h5Contradictions: Array<Partial<PlatformCapabilities>> = [
      { isDesktopNative: true },
      { isMobileSurface: false },
      { isDesktopSurface: true },
      { defaultDetailSurfaceMode: 'side_drawer' },
      { supportsHardwareConfirmation: 'available' },
      { supportsNativeQuickCapture: true },
      { supportsLocalMcpbDrop: true },
      { supportsLocalSkillDirImport: true },
      { runsConnectorsOnHostOrAppliance: false },
    ];
    for (const mutation of h5Contradictions) {
      const key = Object.keys(mutation)[0] as keyof PlatformCapabilities;
      const badInput = { ...h5Base, ...mutation };
      expect(
        PlatformCapabilitiesSchema.safeParse(badInput).success,
        `Schema must reject H5 contradiction on ${key}`,
      ).toBe(false);
      const locked = parsePlatformCapabilitiesFailClosed(badInput);
      expect(
        locked[key],
        `Fail-closed parser must lock H5 inherent field ${key}`,
      ).toBe(h5Base[key]);
    }

    // Contradiction check on remaining 5 platforms (macos, windows, desktop_web, ios, android)
    for (const platform of ['macos', 'windows', 'desktop_web', 'ios', 'android'] as const) {
      const base = resolvePlatformCapabilities(platform);
      const flipped = {
        ...base,
        isDesktopNative: !base.isDesktopNative,
      };
      expect(PlatformCapabilitiesSchema.safeParse(flipped).success).toBe(false);
      expect(parsePlatformCapabilitiesFailClosed(flipped).isDesktopNative).toBe(
        base.isDesktopNative,
      );

      const badSurface = {
        ...base,
        defaultDetailSurfaceMode:
          base.defaultDetailSurfaceMode === 'side_drawer'
            ? ('bottom_sheet' as const)
            : ('side_drawer' as const),
      };
      expect(PlatformCapabilitiesSchema.safeParse(badSurface).success).toBe(false);
      expect(
        parsePlatformCapabilitiesFailClosed(badSurface).defaultDetailSurfaceMode,
      ).toBe(base.defaultDetailSurfaceMode);
    }

    // N-P2-03: connectorExecutionHostNotice MUST bind strictly to execution topology across ALL 6 platforms
    for (const platform of allPlatforms) {
      const base = resolvePlatformCapabilities(platform);
      const oppositeNotice = base.runsConnectorsOnHostOrAppliance
        ? LOCAL_CONNECTOR_HOST_NOTICE_ZH
        : REMOTE_CONNECTOR_HOST_NOTICE_ZH;
      for (const badNotice of [oppositeNotice, '连接器完全在本机运行']) {
        const tampered = {
          ...base,
          connectorExecutionHostNotice: badNotice,
        };
        expect(
          PlatformCapabilitiesSchema.safeParse(tampered).success,
          `Schema must reject mismatched connectorExecutionHostNotice for ${platform}`,
        ).toBe(false);
        const locked = parsePlatformCapabilitiesFailClosed(tampered);
        expect(
          locked.connectorExecutionHostNotice,
          `Fail-closed parser must lock connectorExecutionHostNotice for ${platform}`,
        ).toBe(base.connectorExecutionHostNotice);
      }
    }
  });

  it('Bugbot #2 & Omission: isCapabilityAvailable enforces strict key-specific own-property types (rejects prototype inheritance)', () => {
    const mac = resolvePlatformCapabilities('macos', {
      voiceMicAvailability: 'available',
      hardwareConfirmationAvailability: 'available',
      nativeQuickCaptureEnabled: true,
    });
    expect(isCapabilityAvailable(mac, 'supportsLocalMcpbDrop')).toBe(true);
    expect(isCapabilityAvailable(mac, 'supportsVoiceMicInput')).toBe(true);
    expect(isCapabilityAvailable(mac, 'supportsHardwareConfirmation')).toBe(true);
    expect(isCapabilityAvailable(mac, 'supportsNativeQuickCapture')).toBe(true);

    // Malformed runtime shapes must fail closed (never coerce string 'available' for boolean key or boolean true for enum key)
    const malformed = {
      supportsLocalMcpbDrop: 'available',
      supportsLocalSkillDirImport: 'available',
      supportsNativeQuickCapture: 'available',
      supportsVoiceMicInput: true,
      supportsHardwareConfirmation: true,
    } as unknown as Partial<PlatformCapabilities>;

    expect(isCapabilityAvailable(malformed, 'supportsLocalMcpbDrop')).toBe(false);
    expect(isCapabilityAvailable(malformed, 'supportsLocalSkillDirImport')).toBe(false);
    expect(isCapabilityAvailable(malformed, 'supportsNativeQuickCapture')).toBe(false);
    expect(isCapabilityAvailable(malformed, 'supportsVoiceMicInput')).toBe(false);
    expect(isCapabilityAvailable(malformed, 'supportsHardwareConfirmation')).toBe(false);
    expect(isCapabilityAvailable(null, 'supportsLocalMcpbDrop')).toBe(false);
    expect(isCapabilityAvailable(undefined, 'supportsVoiceMicInput')).toBe(false);

    // Inherited prototype properties MUST fail closed (`Object.hasOwn` guard)
    const inherited = Object.create({
      supportsLocalMcpbDrop: true,
      supportsVoiceMicInput: 'available',
    }) as Partial<PlatformCapabilities>;
    expect(isCapabilityAvailable(inherited, 'supportsLocalMcpbDrop')).toBe(false);
    expect(isCapabilityAvailable(inherited, 'supportsVoiceMicInput')).toBe(false);
  });
});

describe('W1-I-Contracts · contracts/ui-copy-guard.ts', () => {
  it('P1-06: blocks AccessPanel.tsx:359 sentence-scoped jargon, restricts 64-hex hashes strictly to verification_details, and preserves compliance notices across all 4 surfaces', () => {
    expect(AUTHORITATIVE_UI_LABELS.applicableProjects).toBe('适用项目');
    expect(AUTHORITATIVE_UI_LABELS.permission).toBe('权限');
    expect(AUTHORITATIVE_UI_LABELS.addSystem).toBe('+ 添加系统');
    expect(AUTHORITATIVE_UI_LABELS.fifthNavigationSlot).toBe('功能中心');
    expect(AUTHORITATIVE_PERMISSION_LABELS).toEqual({
      allow: '允许',
      confirm: '确认',
      deny: '禁用',
    });
    expect(AUTHORITATIVE_CHINESE_ROLE_NAMES).toEqual([
      '幕僚长',
      '研究员',
      '需求专员',
      '工程师',
      '发布专员',
    ]);

    expect(validatePermissionSegmentLabel('允许').ok).toBe(true);
    expect(validatePermissionSegmentLabel('确认').ok).toBe(true);
    expect(validatePermissionSegmentLabel('禁用').ok).toBe(true);
    expect(validatePermissionSegmentLabel('始终允许').ok).toBe(false);
    expect(validatePermissionSegmentLabel('每次确认').ok).toBe(false);
    expect(validatePermissionSegmentLabel('禁止').ok).toBe(false);

    // Real AccessPanel.tsx:359 first-clause excerpt (more than 10 chars between 策略 and 取交集)
    const accessPanelExcerpt =
      '加入项目后，按主体授权、项目策略、Bot 允许范围与本次确认取交集';
    const accessRes = inspectUiCopy(accessPanelExcerpt, 'main_card');
    expect(accessRes.ok).toBe(false);
    expect(accessRes.violations[0]?.ruleId).toBe('FORBIDDEN_ENGINEERING_JARGON');

    for (const badText of [
      '当前项目作用域：跨境业务',
      'Project Scope: alpha',
      '工具级策略交集生效中',
      '默认始终允许调用',
      '设置为每次确认',
      '点击导入 MCP Bundle',
      '从规范目录加载技能',
    ]) {
      const res = inspectUiCopy(badText, 'main_card');
      expect(res.ok, `Expected jargon rejection for: ${badText}`).toBe(false);
    }

    // Bare 64-hex hash rejected on main_card, approval_drawer, AND navigation; ONLY allowed on verification_details
    const sha64 = 'a'.repeat(64);
    const surfaces: readonly UiCopySurface[] = [
      'main_card',
      'approval_drawer',
      'navigation',
      'verification_details',
    ];
    for (const surface of surfaces) {
      const hashRes = inspectUiCopy(`校验指纹：${sha64}`, surface);
      expect(
        hashRes.ok,
        `Surface ${surface} hash policy mismatch`,
      ).toBe(surface === 'verification_details');

      // Compliance notice + demo mode + prose containing 禁止 passes on ALL 4 surfaces
      const compliantBanner = `${INTERNAL_SELF_USE_NOTICE} · 演示模式：禁止向外部客户发送真实邮件`;
      expect(containsMandatoryByosNotice(compliantBanner)).toBe(true);
      expect(
        inspectUiCopy(compliantBanner, surface).ok,
        `Compliance notice must not be blocked on ${surface}`,
      ).toBe(true);
    }

    expect(
      inspectUiCopy('{"canonicalPayloadSha256":"abc"}', 'approval_drawer').ok,
    ).toBe(false);
    expect(inspectUiCopy('票据协议 p1tkt.v2', 'navigation').ok).toBe(false);
  });
});

describe('W1-I-Contracts · contracts/control-plane-epoch-check.ts & node Ed25519 adapter', () => {
  it('P1-02: guarantees all 400 validation errors (including 18+ unknown fields & long field names) pass ControlEpochCheckErrorResponseSchema', () => {
    const baseReq = {
      tenantId: 'tenanta',
      opportunityId: null,
      partitionKey: 'tenanta:*',
      expectedMinControlEpoch: 3,
      targetSessionId: 'sess_001',
      nonce: 'nonce_1234567890abcd',
      requestedAt: new Date().toISOString(),
    };
    expect(validateControlEpochCheckRequest(baseReq).ok).toBe(true);

    const eighteenUnknown = Object.fromEntries(
      Array.from({ length: 18 }, (_, i) => [`removedClientAttribute${i}`, true]),
    );
    const superLongKey = { [`legacy_${'x'.repeat(350)}`]: true };

    const errorCases: Array<[string, unknown, 'INVALID_EPOCH_CHECK_SCHEMA' | 'PARTITION_KEY_MISMATCH']> = [
      ['18 unknown fields', { ...baseReq, ...eighteenUnknown }, 'INVALID_EPOCH_CHECK_SCHEMA'],
      ['350-char unknown field name', { ...baseReq, ...superLongKey }, 'INVALID_EPOCH_CHECK_SCHEMA'],
      ['uppercase TenantA:*', { ...baseReq, tenantId: 'TenantA', partitionKey: 'TenantA:*' }, 'INVALID_EPOCH_CHECK_SCHEMA'],
      ['partitionKey mismatch', { ...baseReq, opportunityId: 'opp_alpha', partitionKey: 'tenanta:*' }, 'PARTITION_KEY_MISMATCH'],
    ];

    for (const [label, input, expectedCode] of errorCases) {
      const res = validateControlEpochCheckRequest(input);
      expect(res.ok, `Expected rejection for ${label}`).toBe(false);
      if (!res.ok) {
        expect(res.error.status).toBe(400);
        expect(res.error.code).toBe(expectedCode);
        expect(res.error.message.length).toBeLessThanOrEqual(300);
        expect(
          ControlEpochCheckErrorResponseSchema.safeParse(res.error).success,
          `Error response must satisfy ControlEpochCheckErrorResponseSchema for ${label}`,
        ).toBe(true);
      }
    }

    // Direct error factory truncation test
    const longErr = createControlEpochCheckErrorResponse(
      'INVALID_EPOCH_CHECK_SCHEMA',
      'z'.repeat(600),
    );
    expect(longErr.message.length).toBe(300);
    expect(ControlEpochCheckErrorResponseSchema.safeParse(longErr).success).toBe(true);
  });

  it('P1-08: locks independent hand-written UTF-8 protocol vectors (null & non-null forms + reversed keys) and cross-verifies with WebCrypto Ed25519', async () => {
    const pair = generateKeyPairSync('ed25519');
    const otherPair = generateKeyPairSync('ed25519');
    const webCryptoPubKey = pair.publicKey.toCryptoKey('Ed25519', true, ['verify']);

    // Vector 1: null opportunityId / targetSessionId / targetSessionRevoked (407 bytes)
    const vector1Payload = {
      ok: true as const,
      endpoint: CONTROL_EPOCH_CHECK_PATH,
      deploymentId: 'demo-node',
      issuerFingerprint: 'c'.repeat(64),
      tenantId: 'tenanta',
      opportunityId: null,
      partitionKey: 'tenanta:*',
      currentControlEpoch: 2,
      globalControlEpoch: 7,
      targetSessionId: null,
      targetSessionRevoked: null,
      nonce: 'fixed_demo_test_01',
      checkedAt: '2026-12-31T00:00:00.000Z',
      signatureAlg: 'Ed25519' as const,
      keyId: 'demo-key',
    };
    const expectedVector1Utf8 = new TextEncoder().encode(
      [
        'opcorbit.control.epoch-check.v1',
        'endpoint=/control/v1/epoch-check',
        'deploymentId=demo-node',
        `issuerFingerprint=${'c'.repeat(64)}`,
        'tenantId=tenanta',
        'opportunityId=',
        'partitionKey=tenanta:*',
        'currentControlEpoch=2',
        'globalControlEpoch=7',
        'targetSessionId=',
        'targetSessionRevoked=null',
        'nonce=fixed_demo_test_01',
        'checkedAt=2026-12-31T00:00:00.000Z',
        'signatureAlg=Ed25519',
        'keyId=demo-key',
      ].join('\n'),
    );
    const expectedVector1Sha256 =
      '0daf2f4038f664c855efeca1723d5502920a23a057cc150e6e337cdcf63a714e';

    expect(expectedVector1Utf8.byteLength).toBe(407);
    expect(
      createHash('sha256').update(expectedVector1Utf8).digest('hex'),
    ).toBe(expectedVector1Sha256);

    // Reversed property order must produce exact identical bytes
    const reversed1 = Object.fromEntries(
      Object.entries(vector1Payload).reverse(),
    ) as typeof vector1Payload;
    const actual1 = serializeEpochCheckSigningPayload(reversed1);
    expect(Buffer.from(actual1)).toEqual(Buffer.from(expectedVector1Utf8));

    const signed1 = signControlEpochCheckResponse(vector1Payload, pair.privateKey);
    expect(
      verifyControlEpochCheckResponseSignature(signed1, pair.publicKey).ok,
    ).toBe(true);
    const subtleOk1 = await webcrypto.subtle.verify(
      'Ed25519',
      webCryptoPubKey,
      Buffer.from(signed1.signatureBase64Url, 'base64url'),
      expectedVector1Utf8,
    );
    expect(subtleOk1).toBe(true);

    // Vector 2: non-null opportunityId / targetSessionId / targetSessionRevoked
    const vector2Payload = {
      ok: true as const,
      endpoint: CONTROL_EPOCH_CHECK_PATH,
      deploymentId: 'opcorbit-selfhosted-01',
      issuerFingerprint: 'b'.repeat(64),
      tenantId: 'tenanta',
      opportunityId: 'opp_alpha_01',
      partitionKey: 'tenanta:opp_alpha_01',
      currentControlEpoch: 7,
      globalControlEpoch: 12,
      targetSessionId: 'sess_target_01',
      targetSessionRevoked: true,
      nonce: 'nonce_abcdef1234567890',
      checkedAt: '2026-12-31T01:00:00.000Z',
      signatureAlg: 'Ed25519' as const,
      keyId: 'ctrl-ed25519-k1',
    };
    const expectedVector2Utf8 = new TextEncoder().encode(
      [
        'opcorbit.control.epoch-check.v1',
        'endpoint=/control/v1/epoch-check',
        'deploymentId=opcorbit-selfhosted-01',
        `issuerFingerprint=${'b'.repeat(64)}`,
        'tenantId=tenanta',
        'opportunityId=opp_alpha_01',
        'partitionKey=tenanta:opp_alpha_01',
        'currentControlEpoch=7',
        'globalControlEpoch=12',
        'targetSessionId=sess_target_01',
        'targetSessionRevoked=true',
        'nonce=nonce_abcdef1234567890',
        'checkedAt=2026-12-31T01:00:00.000Z',
        'signatureAlg=Ed25519',
        'keyId=ctrl-ed25519-k1',
      ].join('\n'),
    );
    const reversed2 = Object.fromEntries(
      Object.entries(vector2Payload).reverse(),
    ) as typeof vector2Payload;
    const actual2 = serializeEpochCheckSigningPayload(reversed2);
    expect(Buffer.from(actual2)).toEqual(Buffer.from(expectedVector2Utf8));

    const signed2 = signControlEpochCheckResponse(vector2Payload, pair.privateKey);
    const subtleOk2 = await webcrypto.subtle.verify(
      'Ed25519',
      webCryptoPubKey,
      Buffer.from(signed2.signatureBase64Url, 'base64url'),
      expectedVector2Utf8,
    );
    expect(subtleOk2).toBe(true);

    // Wrong key & tampered field fail closed
    expect(
      verifyControlEpochCheckResponseSignature(signed2, otherPair.publicKey).ok,
    ).toBe(false);
    expect(
      verifyControlEpochCheckResponseSignature(
        { ...signed2, currentControlEpoch: 8 },
        pair.publicKey,
      ).ok,
    ).toBe(false);
  });
});

describe('Gate 1 · work/cross-platform-v0.1/hash-index.json On-Disk Parity & Privacy Guard', () => {
  it('matches every indexed in-repo file SHA-256 byte-for-byte with zero local machine paths and zero self-hash cycles', () => {
    const indexPath = path.join(
      ROOT_DIR,
      'work/cross-platform-v0.1/hash-index.json',
    );
    const rawJson = fs.readFileSync(indexPath, 'utf8');
    expect(rawJson).not.toMatch(/\/(?:Users|home)\/[A-Za-z0-9._-]+\//);

    const index = JSON.parse(rawJson) as {
      upstreamLockedDocuments: Array<{
        id: string;
        logicalRef: string;
        sha256: string;
        sha8: string;
      }>;
      inRepoMirrors: Array<{
        repoPath: string;
        inRepoSha256: string;
        inRepoSha8: string;
        externalAuthoritativeSha256: string;
      }>;
    };

    expect(index.upstreamLockedDocuments.length).toBeGreaterThanOrEqual(9);
    for (const doc of index.upstreamLockedDocuments) {
      expect(doc.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(doc.sha8).toBe(doc.sha256.slice(0, 8));
      expect(doc.logicalRef).not.toMatch(/\/(?:Users|home)\//);
    }

    expect(index.inRepoMirrors).toHaveLength(6);
    for (const mirror of index.inRepoMirrors) {
      const absPath = path.join(ROOT_DIR, mirror.repoPath);
      expect(fs.existsSync(absPath), `Missing indexed file: ${mirror.repoPath}`).toBe(
        true,
      );
      const bytes = fs.readFileSync(absPath);
      const actualSha256 = createHash('sha256').update(bytes).digest('hex');
      expect(actualSha256, `SHA-256 mismatch for ${mirror.repoPath}`).toBe(
        mirror.inRepoSha256,
      );
      expect(mirror.inRepoSha8).toBe(actualSha256.slice(0, 8));

      const text = bytes.toString('utf8');
      expect(text).not.toMatch(/\/(?:Users|home)\/[A-Za-z0-9._-]+\//);
      if (mirror.repoPath.endsWith('/plan.md')) {
        expect(text).toContain(mirror.externalAuthoritativeSha256);
        expect(text).not.toContain(mirror.inRepoSha256);
      }
    }
  });
});
