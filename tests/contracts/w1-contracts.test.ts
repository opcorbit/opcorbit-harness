/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * W1-I-Contracts Verification Suite (Role I Exclusive).
 * Covers:
 * 1. `contracts/design-tokens.ts` (Constitution v0.2 truth values, 5 role badges, rulers, WCAG AA)
 * 2. `contracts/platform-capability.ts` (pure types/functions, zero DOM refs, fail-closed)
 * 3. `contracts/ui-copy-guard.ts` (short labels, jargon/hash/JSON blocking, BYOS/demo exemptions)
 * 4. `contracts/control-plane-epoch-check.ts` (lowercase tenanta:*, two 400 errors, Ed25519 verify)
 * 5. `work/cross-platform-v0.1/hash-index.json` (on-disk byte-for-byte SHA-256 parity & zero local paths)
 */

import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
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
  ROLE_BADGE_TOKENS,
  ClientPlatformKindSchema,
  computeContrastRatio,
  containsMandatoryByosNotice,
  inspectUiCopy,
  isCapabilityAvailable,
  meetsWcagAA,
  parsePlatformCapabilitiesFailClosed,
  renderDesignTokensCss,
  resolvePlatformCapabilities,
  serializeEpochCheckSigningPayload,
  signControlEpochCheckResponse,
  validateControlEpochCheckRequest,
  validatePermissionSegmentLabel,
  verifyControlEpochCheckResponseSignature,
} from '@contracts/index';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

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
    expect(DARK_PALETTE_TOKENS.primaryHover).toBe('#5267d1');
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

  it('unifies --wb30-*, --home-*, --chat-*, --p1-* variables and passes WCAG AA >= 4.5:1 across Light & Dark pairs', () => {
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

    const pairs: Array<[string, string, string]> = [
      ['light text/canvas', LIGHT_PALETTE_TOKENS.textPrimary, LIGHT_PALETTE_TOKENS.canvas],
      ['light secondary/panel', LIGHT_PALETTE_TOKENS.textSecondary, LIGHT_PALETTE_TOKENS.panel],
      ['light on-primary/primary', LIGHT_PALETTE_TOKENS.primaryInk, LIGHT_PALETTE_TOKENS.primary],
      ['light on-primary/hover', LIGHT_PALETTE_TOKENS.primaryInk, LIGHT_PALETTE_TOKENS.primaryHover],
      ['light selectedInk/selectedBg', LIGHT_PALETTE_TOKENS.selectedInk, LIGHT_PALETTE_TOKENS.selectedBg],
      ['dark text/canvas', DARK_PALETTE_TOKENS.textPrimary, DARK_PALETTE_TOKENS.canvas],
      ['dark secondary/panel', DARK_PALETTE_TOKENS.textSecondary, DARK_PALETTE_TOKENS.panel],
      ['dark primary/canvas', DARK_PALETTE_TOKENS.primary, DARK_PALETTE_TOKENS.canvas],
      ['dark on-primary/primaryHover', DARK_PALETTE_TOKENS.primaryInk, DARK_PALETTE_TOKENS.primaryHover],
      ['dark selectedInk/selectedBg', DARK_PALETTE_TOKENS.selectedInk, DARK_PALETTE_TOKENS.selectedBg],
    ];

    for (const role of ROLE_BADGE_TOKENS) {
      pairs.push([`light role ${role.labelZh}`, role.lightInk, role.lightBg]);
      pairs.push([`dark role ${role.labelZh}`, role.darkInk, role.darkBg]);
    }

    for (const [label, fg, bg] of pairs) {
      const ratio = computeContrastRatio(fg, bg);
      expect(
        meetsWcagAA(fg, bg),
        `${label} (${fg} on ${bg}) contrast ${ratio}:1 must be >= 4.5:1`,
      ).toBe(true);
    }

    // Deterministic CSS output
    expect(renderDesignTokensCss()).toBe(renderDesignTokensCss());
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

  it('enforces honest desktop vs non-desktop capabilities and fail-closed defaults across all 6 platforms', () => {
    expect(ClientPlatformKindSchema.options).toEqual([
      'macos',
      'windows',
      'desktop_web',
      'ios',
      'android',
      'h5',
    ]);

    for (const desktop of ['macos', 'windows'] as const) {
      const caps = resolvePlatformCapabilities(desktop);
      expect(caps.isDesktopNative).toBe(true);
      expect(caps.supportsLocalMcpbDrop).toBe(true);
      expect(caps.supportsLocalSkillDirImport).toBe(true);
      expect(caps.defaultDetailSurfaceMode).toBe('side_drawer');
      // Unprobed runtime capabilities fail closed
      expect(caps.supportsVoiceMicInput).toBe('unavailable');
      expect(caps.supportsHardwareConfirmation).toBe('unavailable');
      expect(caps.supportsNativeQuickCapture).toBe(false);
      expect(isCapabilityAvailable(caps, 'supportsVoiceMicInput')).toBe(false);
    }

    for (const nonDesktop of ['desktop_web', 'ios', 'android', 'h5'] as const) {
      const caps = resolvePlatformCapabilities(nonDesktop);
      expect(caps.isDesktopNative).toBe(false);
      expect(caps.supportsLocalMcpbDrop).toBe(false);
      expect(caps.supportsLocalSkillDirImport).toBe(false);
      expect(caps.runsConnectorsOnHostOrAppliance).toBe(true);
      expect(caps.defaultDetailSurfaceMode).toBe(
        nonDesktop === 'desktop_web' ? 'side_drawer' : 'bottom_sheet',
      );
    }

    // Fail-closed parsing on untrusted/tampered payloads claiming non-desktop local .mcpb drop
    const tampered = parsePlatformCapabilitiesFailClosed({
      ...resolvePlatformCapabilities('h5'),
      supportsLocalMcpbDrop: true,
    });
    expect(tampered.supportsLocalMcpbDrop).toBe(false);
    expect(tampered.supportsLocalSkillDirImport).toBe(false);
    expect(isCapabilityAvailable(null, 'supportsLocalMcpbDrop')).toBe(false);
    expect(isCapabilityAvailable(undefined, 'supportsVoiceMicInput')).toBe(false);
  });
});

describe('W1-I-Contracts · contracts/ui-copy-guard.ts', () => {
  it('enforces authoritative short vocabulary, rejects jargon/hashes/JSON, and preserves compliance notices', () => {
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

    // Exact permission segment label validation
    expect(validatePermissionSegmentLabel('允许').ok).toBe(true);
    expect(validatePermissionSegmentLabel('确认').ok).toBe(true);
    expect(validatePermissionSegmentLabel('禁用').ok).toBe(true);
    expect(validatePermissionSegmentLabel('始终允许').ok).toBe(false);
    expect(validatePermissionSegmentLabel('每次确认').ok).toBe(false);
    expect(validatePermissionSegmentLabel('禁止').ok).toBe(false);

    // Forbidden engineering jargon blocked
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
      expect(res.violations[0]?.ruleId).toBe('FORBIDDEN_ENGINEERING_JARGON');
    }

    // Bare 64-hex hash forbidden on main_card & approval_drawer, allowed in verification_details
    const sha64 = 'a'.repeat(64);
    expect(inspectUiCopy(`指纹 ${sha64}`, 'main_card').ok).toBe(false);
    expect(inspectUiCopy(`指纹 ${sha64}`, 'approval_drawer').ok).toBe(false);
    expect(inspectUiCopy(`校验指纹：${sha64}`, 'verification_details').ok).toBe(
      true,
    );

    // Raw JSON/protocol leakage blocked on primary surfaces
    expect(
      inspectUiCopy('{"canonicalPayloadSha256":"abc"}', 'approval_drawer').ok,
    ).toBe(false);
    expect(inspectUiCopy('票据协议 p1tkt.v2', 'main_card').ok).toBe(false);

    // Compliance notices (BYOS + demo mode + prose containing 禁止) MUST NOT be falsely blocked
    const compliantBanner = `${INTERNAL_SELF_USE_NOTICE} · 演示模式：禁止向外部客户发送真实邮件`;
    expect(containsMandatoryByosNotice(compliantBanner)).toBe(true);
    expect(inspectUiCopy(compliantBanner, 'main_card').ok).toBe(true);
  });
});

describe('W1-I-Contracts · contracts/control-plane-epoch-check.ts', () => {
  it('enforces strict lowercase tenanta:* partition validation and two 400 error codes', () => {
    const validReq = {
      tenantId: 'tenanta',
      opportunityId: null,
      partitionKey: 'tenanta:*',
      expectedMinControlEpoch: 3,
      targetSessionId: 'sess_001',
      nonce: 'nonce_1234567890abcd',
      requestedAt: new Date().toISOString(),
    };
    const ok = validateControlEpochCheckRequest(validReq);
    expect(ok.ok).toBe(true);

    // Error class 1: 400 INVALID_EPOCH_CHECK_SCHEMA (uppercase TenantA:*)
    const upperTenant = validateControlEpochCheckRequest({
      ...validReq,
      tenantId: 'TenantA',
      partitionKey: 'TenantA:*',
    });
    expect(upperTenant.ok).toBe(false);
    if (!upperTenant.ok) {
      expect(upperTenant.error.status).toBe(400);
      expect(upperTenant.error.code).toBe('INVALID_EPOCH_CHECK_SCHEMA');
    }

    // Error class 2: 400 PARTITION_KEY_MISMATCH
    const mismatch = validateControlEpochCheckRequest({
      ...validReq,
      opportunityId: 'opp_alpha',
      partitionKey: 'tenanta:*',
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.status).toBe(400);
      expect(mismatch.error.code).toBe('PARTITION_KEY_MISMATCH');
    }
  });

  it('deterministically serializes, signs, and verifies Ed25519 epoch-check responses and fails closed on tampering', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const otherPair = generateKeyPairSync('ed25519');

    const unsigned = {
      ok: true as const,
      endpoint: CONTROL_EPOCH_CHECK_PATH,
      deploymentId: 'opcorbit-selfhosted-01',
      issuerFingerprint: 'b'.repeat(64),
      tenantId: 'tenanta',
      opportunityId: null,
      partitionKey: 'tenanta:*',
      currentControlEpoch: 7,
      globalControlEpoch: 12,
      targetSessionId: 'sess_target_01',
      targetSessionRevoked: true,
      nonce: 'nonce_abcdef1234567890',
      checkedAt: new Date().toISOString(),
      signatureAlg: 'Ed25519' as const,
      keyId: 'ctrl-ed25519-k1',
    };

    expect(serializeEpochCheckSigningPayload(unsigned)).toEqual(
      serializeEpochCheckSigningPayload(unsigned),
    );

    const signed = signControlEpochCheckResponse(unsigned, privateKey);
    const verified = verifyControlEpochCheckResponseSignature(signed, publicKey);
    expect(verified.ok).toBe(true);

    // Wrong key fails closed
    expect(
      verifyControlEpochCheckResponseSignature(signed, otherPair.publicKey).ok,
    ).toBe(false);

    // Tampered epoch fails closed
    expect(
      verifyControlEpochCheckResponseSignature(
        { ...signed, currentControlEpoch: 8 },
        publicKey,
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
