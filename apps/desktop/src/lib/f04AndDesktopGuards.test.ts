import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SpeechDictationBridge } from '../components/SpeechDictationBridge';
import {
  App,
  DesktopRetryBootstrapButton,
  DesktopRuntimeHygienePopover,
  MANAGED_RUNTIME_WAKE_GRACE_MS,
  computePlane1HostMountKey,
  mergeRefreshedSessionMetadata,
  resolveLocalPlane1FetchTimeoutMs,
  runGuardedHygieneAction,
} from '../App';
import {
  UpdaterStatusModal,
  runGuardedUpdaterAction,
} from '../components/UpdaterStatusModal';
import {
  F04_DEFAULT_FILENAME,
  INTERNAL_SELF_USE_NOTICE,
} from '../data/syntheticFixtures';
import {
  fetchDesktopServerArtifactForExport,
  reopenAndVerifyBoundArtifact,
} from './apiClient';
import {
  clearPreviewArtifactVaultForTest,
  computeSha256Hex,
  normalizeSecurityError,
  saveVerifiedArtifact,
  tamperPreviewArtifactBytesForTest,
  type SanitizedSessionView,
} from './tauriBridge';
import {
  AUTHENTICATING_MAX_POLLS,
  AUTHENTICATING_POLL_DELAY_MS,
  MANAGED_BOOT_AUTHENTICATING_MAX_POLLS,
  canTriggerRuntimeBootstrapRetry,
  classifyDesktopSessionView,
  classifyNativeRevokeError,
  resolveAuthenticatingMaxPolls,
  startDesktopSessionBootPoll,
} from './desktopSessionUi';
import {
  applyThemePreferenceToDocument,
  computeWcagContrastRatio,
  cycleThemePreference,
  detectSystemDarkMode,
  resolveEffectiveTheme,
  shouldUseReloginModalForFocus,
  subscribeSystemColorScheme,
} from './themeMode';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = path.resolve(LIB_DIR, '../styles');

const ORIGIN = 'http://127.0.0.1:3000';
const SESSION_TOKEN = 'sess_f04_verified.hmac_sig_abcdef123456';
const ARTIFACT_ID = 'art_alpha_visible_001';
const RELEASE_ID = 'rel_alpha_visible_001';
const RECEIPT_ID = 'rcpt_f04_server_9001';
const APPROVED_ARTIFACT_BODY = [
  '# 合成电商运营核对服务（内部审阅单页）',
  '',
  '> 仅内部审阅使用 · 禁止对外发送客户',
  '',
  '## 交付范围边界',
  '内部品牌单页草稿（不含报价与客户隐私）',
  '',
  '## 内部校验水印',
  '放行编号：rel_alpha_visible_001 | 版本：v1 | 仅限内部签收',
].join('\n');

interface MockArtifactServerState {
  policyEpoch: number;
  controlEpoch: number;
  opportunityControlEpoch: number;
  revoked: boolean;
  releaseExpired: boolean;
  serverUnreachable: boolean;
  unauthorized: boolean;
}

function createServerArtifactFetch(
  state: MockArtifactServerState,
  artifactSha256: string,
): typeof fetch {
  const byteLength = new TextEncoder().encode(APPROVED_ARTIFACT_BODY).byteLength;
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (state.serverUnreachable) {
      throw new TypeError('fetch failed: ECONNREFUSED');
    }
    const url = typeof input === 'string' ? input : input.toString();
    const headers = (init?.headers ?? {}) as Record<string, string>;

    if (state.unauthorized || headers.Authorization !== `Bearer ${SESSION_TOKEN}`) {
      return new Response(
        JSON.stringify({
          ok: false,
          status: 401,
          code: 'UNAUTHORIZED',
          message: 'Bearer session revoked or missing',
          clearClientCache: true,
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // GET /api/v1/artifacts/<id>?mode=download or mode=preview
    if (url.includes(`/api/v1/artifacts/${ARTIFACT_ID}?mode=`)) {
      if (state.revoked) {
        return new Response(
          JSON.stringify({
            ok: false,
            status: 410,
            code: 'ARTIFACT_REVOKED_OR_SUPERSEDED',
            message: '该交付件因证据换版或放行撤销已失效，系统内禁止再次取回旧内容',
            clearClientCache: false,
          }),
          { status: 410, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (state.releaseExpired) {
        return new Response(
          JSON.stringify({
            ok: false,
            status: 410,
            code: 'RELEASE_INVALID_OR_EXPIRED',
            message: '关联放行许可已过有效期，禁止继续访问或下载',
            clearClientCache: false,
          }),
          { status: 410, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          meta: {
            workRev: 1,
            policyEpoch: state.policyEpoch,
            controlEpoch: Math.max(state.controlEpoch, state.opportunityControlEpoch),
          },
          data: {
            artifact: {
              artifactId: ARTIFACT_ID,
              tenantId: 'tenant_synth_001',
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              releaseId: RELEASE_ID,
              artifactKind: 'brand_onepager_04',
              version: 1,
              sha256Digest: artifactSha256,
              byteLength,
              storageZone: 'isolated_immutable_vault',
              evidenceVersion: 1,
              policyEpoch: state.policyEpoch,
              approvalStatus: 'approved_internal_only',
              externalDistributionForbidden: true,
              createdAt: '2026-12-28T00:00:00.000Z',
            },
            contentUtf8: APPROVED_ARTIFACT_BODY,
            receipt: {
              serverReleaseReceiptId: RECEIPT_ID,
              artifactId: ARTIFACT_ID,
              releaseId: RELEASE_ID,
              serverReleasedSha256: artifactSha256,
              byteLength,
              serverReceiptOnlyDoesNotProveLocalSave: true,
              issuedAt: '2026-12-28T00:05:00.000Z',
            },
            authCheck: {
              artifactId: ARTIFACT_ID,
              releaseId: RELEASE_ID,
              currentPolicyEpoch: state.policyEpoch,
              artifactPolicyEpoch: state.policyEpoch,
            },
            localSaveProofRequired: true,
          },
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Content-SHA256': artifactSha256,
            'X-Server-Release-Receipt': RECEIPT_ID,
          },
        },
      );
    }

    // POST /api/v1/artifacts/<id>/verify-reopen
    if (
      url.endsWith(`/api/v1/artifacts/${ARTIFACT_ID}/verify-reopen`) &&
      init?.method === 'POST'
    ) {
      expect(headers['Idempotency-Key']).toBeTruthy();
      expect(headers['x-opcorbit-actor']).toBeUndefined();

      if (state.revoked) {
        return new Response(
          JSON.stringify({
            ok: false,
            status: 410,
            code: 'ARTIFACT_REVOKED_OR_SUPERSEDED',
            message: '交付件已失效或已被替代，禁止继续核验旧版下载回执',
            clearClientCache: false,
          }),
          { status: 410, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const body = JSON.parse(String(init.body ?? '{}')) as {
        releaseId: string;
        serverReleaseReceiptId: string;
        reopenedContentUtf8: string;
      };
      const reopenedLocalSha256 = await computeSha256Hex(body.reopenedContentUtf8);
      const verified = reopenedLocalSha256 === artifactSha256;

      return new Response(
        JSON.stringify({
          ok: true,
          meta: {
            policyEpoch: state.policyEpoch,
            controlEpoch: state.controlEpoch,
          },
          data: {
            verification: {
              artifactId: ARTIFACT_ID,
              releaseId: body.releaseId,
              serverReleaseReceiptId: body.serverReleaseReceiptId,
              serverReleasedSha256: artifactSha256,
              reopenedLocalSha256,
              reopenedByteLength: new TextEncoder().encode(body.reopenedContentUtf8).byteLength,
              serverReceiptOnlyDoesNotProveLocalSave: true,
              verified,
              verifiedAt: '2026-12-28T00:06:00.000Z',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ ok: false, message: 'Unhandled route' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('R0-04a: Desktop F04 true epoch & immutable artifact dual verification', () => {
  beforeEach(() => {
    clearPreviewArtifactVaultForTest();
  });

  it('1) passes reopen verification when disk bytes are untampered and server artifact/epoch remain active', async () => {
    const sha = await computeSha256Hex(APPROVED_ARTIFACT_BODY);
    const serverState: MockArtifactServerState = {
      policyEpoch: 1,
      controlEpoch: 1,
      opportunityControlEpoch: 1,
      revoked: false,
      releaseExpired: false,
      serverUnreachable: false,
      unauthorized: false,
    };
    const fetchMock = createServerArtifactFetch(serverState, sha);

    const exported = await fetchDesktopServerArtifactForExport({
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      artifactId: ARTIFACT_ID,
      fetchImpl: fetchMock,
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error(exported.message);
    expect(exported.exported.originalReleaseEpoch).toBe(1);

    const saved = await saveVerifiedArtifact({
      filename: F04_DEFAULT_FILENAME,
      content: exported.exported.contentUtf8,
      expectedSha256: exported.exported.sha256Digest,
      artifactId: exported.exported.artifactId,
      releaseId: exported.exported.releaseId,
      originalReleaseEpoch: exported.exported.originalReleaseEpoch,
      serverReleaseReceiptId: exported.exported.serverReleaseReceiptId,
      boundOrigin: exported.exported.boundOrigin,
    });
    expect(saved.original_release_epoch).toBe(1);
    expect(saved.sha256).toBe(sha);

    const reopened = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 1,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      fetchImpl: fetchMock,
    });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) throw new Error(reopened.message);
    expect(reopened.localReceipt.content).toBe(APPROVED_ARTIFACT_BODY);
    expect(reopened.localReceipt.sha256).toBe(sha);
    expect(reopened.localReceipt.original_release_epoch).toBe(1);
    expect(reopened.serverVerification.verified).toBe(true);
    expect(reopened.serverVerification.authoritativeServerEpoch).toBe(1);
  });

  it('2) 100% rejects SAME-BYTES artifact when original epoch is revoked by C01 (controlEpoch bump, opportunity-partition bump, or HTTP 410)', async () => {
    const sha = await computeSha256Hex(APPROVED_ARTIFACT_BODY);
    const serverState: MockArtifactServerState = {
      policyEpoch: 1,
      controlEpoch: 1,
      opportunityControlEpoch: 1,
      revoked: false,
      releaseExpired: false,
      serverUnreachable: false,
      unauthorized: false,
    };
    const fetchMock = createServerArtifactFetch(serverState, sha);

    const exported = await fetchDesktopServerArtifactForExport({
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      artifactId: ARTIFACT_ID,
      fetchImpl: fetchMock,
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error(exported.message);

    await saveVerifiedArtifact({
      filename: F04_DEFAULT_FILENAME,
      content: exported.exported.contentUtf8,
      expectedSha256: exported.exported.sha256Digest,
      artifactId: exported.exported.artifactId,
      releaseId: exported.exported.releaseId,
      originalReleaseEpoch: exported.exported.originalReleaseEpoch,
      serverReleaseReceiptId: exported.exported.serverReleaseReceiptId,
      boundOrigin: exported.exported.boundOrigin,
    });

    // Case 2a: Tenant-wide C01 revoke bumps server controlEpoch 1 -> 2 while client local epoch is STILL 1 & bytes are IDENTICAL!
    serverState.controlEpoch = 2;
    const c01TenantRejected = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 1,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      fetchImpl: fetchMock,
    });
    expect(c01TenantRejected.ok).toBe(false);
    if (!c01TenantRejected.ok) {
      expect(c01TenantRejected.code).toBe('STALE_DRAFT_REJECTED');
      expect(c01TenantRejected.authoritativeServerEpoch).toBe(2);
      expect('localReceipt' in c01TenantRejected).toBe(false);
    }

    // Case 2b: Opportunity-specific C01 partition revoke (wildcard still 1, opp partition bumped to 2) -> caught via preview check!
    serverState.controlEpoch = 1;
    serverState.opportunityControlEpoch = 2;
    const c01OppRejected = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 1,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      fetchImpl: fetchMock,
    });
    expect(c01OppRejected.ok).toBe(false);
    if (!c01OppRejected.ok) {
      expect(c01OppRejected.code).toBe('STALE_DRAFT_REJECTED');
      expect(c01OppRejected.authoritativeServerEpoch).toBe(2);
    }

    // Case 2c: Server release/artifact explicitly revoked (HTTP 410 ARTIFACT_REVOKED_OR_SUPERSEDED) -> 100% REJECTED!
    serverState.opportunityControlEpoch = 1;
    serverState.revoked = true;
    const revoked410 = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 1,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      fetchImpl: fetchMock,
    });
    expect(revoked410.ok).toBe(false);
    if (!revoked410.ok) {
      expect(revoked410.status).toBe(410);
      expect(revoked410.code).toBe('ARTIFACT_REVOKED_OR_SUPERSEDED');
    }

    // Case 2d: Local UI currentReleaseEpoch already bumped to 2 -> Rust/local gate rejects BEFORE even calling server!
    serverState.revoked = false;
    const localEpochRejected = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 2,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      fetchImpl: fetchMock,
    });
    expect(localEpochRejected.ok).toBe(false);
    if (!localEpochRejected.ok) {
      expect(localEpochRejected.code).toBe('STALE_DRAFT_REJECTED');
    }
  });

  it('3) 100% rejects artifact when tampered by exactly 1 byte on disk (DIGEST_MISMATCH)', async () => {
    const sha = await computeSha256Hex(APPROVED_ARTIFACT_BODY);
    const serverState: MockArtifactServerState = {
      policyEpoch: 1,
      controlEpoch: 1,
      opportunityControlEpoch: 1,
      revoked: false,
      releaseExpired: false,
      serverUnreachable: false,
      unauthorized: false,
    };
    const fetchMock = createServerArtifactFetch(serverState, sha);

    await saveVerifiedArtifact({
      filename: F04_DEFAULT_FILENAME,
      content: APPROVED_ARTIFACT_BODY,
      expectedSha256: sha,
      artifactId: ARTIFACT_ID,
      releaseId: RELEASE_ID,
      originalReleaseEpoch: 1,
      serverReleaseReceiptId: RECEIPT_ID,
      boundOrigin: ORIGIN,
    });

    // Mutate exactly 1 byte (same byte length).
    const tampered = new TextEncoder().encode(APPROVED_ARTIFACT_BODY);
    tampered[0] = tampered[0]! ^ 0x01;
    tamperPreviewArtifactBytesForTest(F04_DEFAULT_FILENAME, tampered);

    const result = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 1,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      fetchImpl: fetchMock,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('DIGEST_MISMATCH');
      expect('localReceipt' in result).toBe(false);
    }
  });

  it('4) fails closed 100% when server is unreachable, unauthenticated, or local binding forges a future epoch', async () => {
    const sha = await computeSha256Hex(APPROVED_ARTIFACT_BODY);
    const serverState: MockArtifactServerState = {
      policyEpoch: 1,
      controlEpoch: 1,
      opportunityControlEpoch: 1,
      revoked: false,
      releaseExpired: false,
      serverUnreachable: true,
      unauthorized: false,
    };
    const fetchMock = createServerArtifactFetch(serverState, sha);

    await saveVerifiedArtifact({
      filename: F04_DEFAULT_FILENAME,
      content: APPROVED_ARTIFACT_BODY,
      expectedSha256: sha,
      artifactId: ARTIFACT_ID,
      releaseId: RELEASE_ID,
      originalReleaseEpoch: 1,
      serverReleaseReceiptId: RECEIPT_ID,
      boundOrigin: ORIGIN,
    });

    // Server unreachable -> fail-closed!
    const offline = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 1,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      fetchImpl: fetchMock,
    });
    expect(offline.ok).toBe(false);
    if (!offline.ok) {
      expect(offline.code).toBe('SERVER_UNREACHABLE_FAIL_CLOSED');
    }

    // Missing auth token -> fail-closed!
    serverState.serverUnreachable = false;
    const noAuth = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 1,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: null,
      sessionOrigin: null,
      fetchImpl: fetchMock,
    });
    expect(noAuth.ok).toBe(false);
    if (!noAuth.ok) {
      expect(noAuth.code).toBe('SERVER_AUTH_REQUIRED');
    }

    // Forged future local epoch (99 > server epoch 1) -> fail-closed BINDING_MISMATCH!
    await saveVerifiedArtifact({
      filename: F04_DEFAULT_FILENAME,
      content: APPROVED_ARTIFACT_BODY,
      expectedSha256: sha,
      artifactId: ARTIFACT_ID,
      releaseId: RELEASE_ID,
      originalReleaseEpoch: 99,
      serverReleaseReceiptId: RECEIPT_ID,
      boundOrigin: ORIGIN,
    });
    const forgedFuture = await reopenAndVerifyBoundArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 1,
      expectedArtifactId: ARTIFACT_ID,
      serverUrl: ORIGIN,
      sessionToken: SESSION_TOKEN,
      sessionOrigin: ORIGIN,
      fetchImpl: fetchMock,
    });
    expect(forgedFuture.ok).toBe(false);
    if (!forgedFuture.ok) {
      expect(forgedFuture.code).toBe('BINDING_MISMATCH');
    }
  });
});

describe('R0-04b & Item 102 C5/C6: Persistent BYOS top bar, narrow-window re-login, and system dark mode', () => {
  it('renders BYOS 54-char verbatim banner inside independent outer top container outside scroll area with >= 4.5:1 contrast', () => {
    const html = renderToStaticMarkup(createElement(App));

    // Verbatim 54-char notice is present inside the independent outer top bar.
    expect(html).toContain(INTERNAL_SELF_USE_NOTICE);
    const outerFrameIdx = html.indexOf('data-testid="desktop-app-frame"');
    const topBarIdx = html.indexOf('data-testid="byos-persistent-top-bar"');
    const noticeIdx = html.indexOf('data-testid="byos-verbatim-notice"');
    const shellIdx = html.indexOf('class="orbit-shell"');
    const scrollIdx = html.indexOf('data-testid="desktop-stage-scroll"');

    expect(outerFrameIdx).toBeGreaterThan(-1);
    expect(topBarIdx).toBeGreaterThan(outerFrameIdx);
    expect(noticeIdx).toBeGreaterThan(topBarIdx);
    expect(shellIdx).toBeGreaterThan(noticeIdx);
    expect(scrollIdx).toBeGreaterThan(shellIdx);

    // Layout CSS guarantees non-scrolling outer frame and independent inner scrolling.
    const globalsCss = fs.readFileSync(path.join(STYLES_DIR, 'globals.css'), 'utf8');
    expect(globalsCss).toMatch(/\.desktop-app-frame\s*\{[^}]*height:\s*100vh[^}]*overflow:\s*hidden/s);
    expect(globalsCss).toMatch(/\.top-governance-bar\s*\{[^}]*flex:\s*none[^}]*flex-shrink:\s*0/s);
    expect(globalsCss).toMatch(/\.stage-scroll\s*\{[^}]*flex:\s*1[^}]*overflow-y:\s*auto/s);

    // WCAG AA >= 4.5:1 contrast check on both light & dark tokens from tokens.css
    const tokensCss = fs.readFileSync(path.join(STYLES_DIR, 'tokens.css'), 'utf8');
    const extractBlock = (pattern: RegExp): string => {
      const m = tokensCss.match(pattern);
      expect(m).not.toBeNull();
      return m![0];
    };
    const readVar = (block: string, name: string): string => {
      const m = block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
      expect(m).not.toBeNull();
      return m![1]!;
    };

    const lightBlock = extractBlock(/:root,\s*:root\[data-theme='light'\]\s*\{[^}]*\}/s);
    const darkMediaBlock = extractBlock(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?:root:not\(\[data-theme='light'\]\)\s*\{[^}]*\}/s);
    const darkExplicitBlock = extractBlock(/:root\[data-theme='dark'\]\s*\{[^}]*\}/s);

    const lightWarnRatio = computeWcagContrastRatio(
      readVar(lightBlock, 'warn'),
      readVar(lightBlock, 'warnBg'),
    );
    const lightGoodRatio = computeWcagContrastRatio(
      readVar(lightBlock, 'good'),
      readVar(lightBlock, 'goodBg'),
    );
    const darkMediaWarnRatio = computeWcagContrastRatio(
      readVar(darkMediaBlock, 'warn'),
      readVar(darkMediaBlock, 'warnBg'),
    );
    const darkExplicitWarnRatio = computeWcagContrastRatio(
      readVar(darkExplicitBlock, 'warn'),
      readVar(darkExplicitBlock, 'warnBg'),
    );
    const darkExplicitGoodRatio = computeWcagContrastRatio(
      readVar(darkExplicitBlock, 'good'),
      readVar(darkExplicitBlock, 'goodBg'),
    );

    expect(lightWarnRatio).toBeGreaterThanOrEqual(4.5);
    expect(lightGoodRatio).toBeGreaterThanOrEqual(4.5);
    expect(darkMediaWarnRatio).toBeGreaterThanOrEqual(4.5);
    expect(darkExplicitWarnRatio).toBeGreaterThanOrEqual(4.5);
    expect(darkExplicitGoodRatio).toBeGreaterThanOrEqual(4.5);
  });

  it('provides always-visible re-login entries outside hidden <=1120px tree and routes narrow-window focus to Re-Login Modal (Item 102 C5)', () => {
    const html = renderToStaticMarkup(createElement(App));

    // Always-visible masthead, rail, and strip triggers live OUTSIDE <aside class="tree">
    expect(html).toContain('data-testid="masthead-auth-trigger"');
    expect(html).toContain('data-testid="rail-auth-trigger"');
    expect(html).toContain('data-testid="strip-relogin-trigger"');

    const treeStart = html.indexOf('<aside class="tree"');
    const treeEnd = html.indexOf('</aside>', treeStart);
    const treeSlice = html.slice(treeStart, treeEnd);
    expect(treeSlice).not.toContain('data-testid="masthead-auth-trigger"');
    expect(treeSlice).not.toContain('data-testid="rail-auth-trigger"');
    expect(treeSlice).not.toContain('data-testid="strip-relogin-trigger"');

    // Narrow windows <= 1120px and focus mode route re-login focus to modal instead of hidden .tree input
    expect(
      shouldUseReloginModalForFocus({ viewportWidth: 1120, focusMode: false, sidebarInputVisible: false }),
    ).toBe(true);
    expect(
      shouldUseReloginModalForFocus({ viewportWidth: 1024, focusMode: false, sidebarInputVisible: false }),
    ).toBe(true);
    expect(
      shouldUseReloginModalForFocus({ viewportWidth: 980, focusMode: false, sidebarInputVisible: false }),
    ).toBe(true);
    expect(
      shouldUseReloginModalForFocus({ viewportWidth: 1440, focusMode: true, sidebarInputVisible: false }),
    ).toBe(true);
    expect(
      shouldUseReloginModalForFocus({ viewportWidth: 1380, focusMode: false, sidebarInputVisible: true }),
    ).toBe(false);
  });

  it('follows system prefers-color-scheme reactively in tokens.css & themeMode helpers (Item 102 C6)', () => {
    const tokensCss = fs.readFileSync(path.join(STYLES_DIR, 'tokens.css'), 'utf8');
    const globalsCss = fs.readFileSync(path.join(STYLES_DIR, 'globals.css'), 'utf8');
    expect(tokensCss).toContain('@media (prefers-color-scheme: dark)');
    expect(tokensCss).toContain(":root:not([data-theme='light'])");
    expect(globalsCss).toContain("@media (prefers-color-scheme: dark)");

    let listeners: Array<(e: { matches: boolean }) => void> = [];
    let darkActive = true;
    const fakeMatchMedia = () => ({
      get matches() {
        return darkActive;
      },
      addEventListener: (_: 'change', fn: (e: { matches: boolean }) => void) => {
        listeners.push(fn);
      },
      removeEventListener: (_: 'change', fn: (e: { matches: boolean }) => void) => {
        listeners = listeners.filter((item) => item !== fn);
      },
    });

    expect(detectSystemDarkMode(fakeMatchMedia)).toBe(true);
    expect(resolveEffectiveTheme('system', true)).toBe('dark');
    expect(resolveEffectiveTheme('system', false)).toBe('light');
    expect(resolveEffectiveTheme('light', true)).toBe('light');
    expect(resolveEffectiveTheme('dark', false)).toBe('dark');

    const attrs = new Map<string, string>();
    const fakeRoot = {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    };

    // Following system dark removes explicit data-theme so @media (prefers-color-scheme: dark) wins natively
    applyThemePreferenceToDocument(fakeRoot, 'system', 'dark');
    expect(attrs.has('data-theme')).toBe(false);
    expect(attrs.get('data-theme-mode')).toBe('system');
    expect(attrs.get('data-resolved-theme')).toBe('dark');

    // Manual override sets explicit data-theme
    const nextPref = cycleThemePreference('system', 'dark');
    expect(nextPref).toBe('light');
    applyThemePreferenceToDocument(fakeRoot, nextPref, 'light');
    expect(attrs.get('data-theme')).toBe('light');

    // Live OS color-scheme change notifications propagate cleanly
    const observed: boolean[] = [];
    const unsubscribe = subscribeSystemColorScheme((v) => observed.push(v), fakeMatchMedia);
    darkActive = false;
    listeners.forEach((fn) => fn({ matches: false }));
    darkActive = true;
    listeners.forEach((fn) => fn({ matches: true }));
    expect(observed).toEqual([false, true]);
    unsubscribe();
    expect(listeners.length).toBe(0);
  });

  it('R1-08 & R2-06: cold-start desktop shell renders zero synthetic TodayPane/AssistantPane samples and provides F04/F05 drawer triggers', () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('data-testid="desktop-plane1-offline-state"');
    expect(html).toContain('data-testid="desktop-open-f04-btn"');
    expect(html).toContain('data-testid="desktop-open-f05-btn"');
    expect(html).not.toContain('TodayPane');
    expect(html).not.toContain('AssistantPane');
    expect(html).not.toContain('合成试点项目甲');
  });

  it('P0-01 & P1-01: under Tauri runtime, unauthenticated cold start AND #f04-verify hash mount 0 cockpit/F04 business shells, disable revoke, and expose 0 plaintext password inputs', () => {
    const previousWindow = (globalThis as Record<string, unknown>).window;
    try {
      const invokeSpy = vi.fn(async () => null);
      (globalThis as Record<string, unknown>).window = {
        location: { origin: 'tauri://localhost', hash: '#f04-verify' },
        __TAURI_INTERNALS__: {
          invoke: invokeSpy,
        },
      };
      const html = renderToStaticMarkup(createElement(App));
      expect(html).toContain('data-testid="desktop-plane1-offline-state"');
      expect(html).toContain('data-testid="desktop-f04-auth-locked-gate"');
      expect(html).not.toContain('data-testid="plane1-cockpit-shell"');
      expect(html).not.toContain('执行本地与服务端双核验');
      expect(html).not.toContain('type="password"');
      expect(html).toContain('Tauri 2 原生宿主');
      // Unauthenticated revoke button is disabled in Tauri mode, and retry button is disabled while loading (P2-A)
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="desktop-c01-revoke-btn"/);
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="desktop-retry-bootstrap-btn"/);
      expect(invokeSpy).not.toHaveBeenCalled();
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = previousWindow;
      }
    }
  });

  it('P2-A + Bugbot #5109416163 + P2-B: retries authenticating view until authenticated, cancels late poll on revoke, and clears in-progress revoke copy on admission refusal', async () => {
    const baseView: SanitizedSessionView = {
      connected: false,
      runtime_connected: false,
      authenticated: false,
      locked: false,
      lock_reason: 'BOOT_AUTH_IN_PROGRESS',
      session_generation: 2,
      issuer_fingerprint: 'a'.repeat(64),
      principal_summary: null,
      execution_mode: 'byos_internal_self_use',
      transport_mode: 'tauri_ipc_zero_credential',
      api_base_url: null,
      browser_target_url: null,
      runtime_pid: null,
      allowed_origins: ['tauri://localhost'],
      clean_exit_state: 'authenticating',
      pending_revoke_locked: false,
    };
    const authedView: SanitizedSessionView = {
      ...baseView,
      connected: true,
      runtime_connected: true,
      authenticated: true,
      lock_reason: null,
      principal_summary: 'owner@local',
      api_base_url: 'http://127.0.0.1:19640',
      clean_exit_state: 'dirty',
    };

    // 1. P2-A: authenticating view schedules retry (NOT terminal UNAUTHENTICATED), then resolves authenticated!
    expect(classifyDesktopSessionView(baseView, 0).kind).toBe('authenticating_retry');
    vi.useFakeTimers();
    try {
      let currentGen = 1;
      const loadingHistory: boolean[] = [];
      const terminalFailures: string[] = [];
      let authedResult: SanitizedSessionView | null = null;
      let calls = 0;

      const ctrl = startDesktopSessionBootPoll({
        expectedGeneration: 1,
        getCurrentGeneration: () => currentGen,
        fetchSessionState: async () => {
          calls += 1;
          return calls === 1 ? baseView : authedView;
        },
        normalizeError: normalizeSecurityError,
        onIssuerFingerprint: () => {},
        onLoadingChange: (l) => loadingHistory.push(l),
        onAuthenticated: (v) => {
          authedResult = v;
        },
        onTerminalFailure: (m) => terminalFailures.push(m),
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      expect(terminalFailures).toEqual([]);
      expect(authedResult).toBeNull();
      expect(loadingHistory).toEqual([true]);

      await vi.advanceTimersByTimeAsync(120);
      expect(calls).toBe(2);
      expect(terminalFailures).toEqual([]);
      expect(authedResult).toEqual(authedView);
      expect(loadingHistory).toEqual([true, false]);
      ctrl.cancel();

      // 2. P2-A + P0-02: Revoke bumping generation during authenticating backoff cancels retry and NEVER mounts cockpit!
      let gen2 = 5;
      let revokeAuthedMounted = false;
      let revokeCalls = 0;
      const ctrl2 = startDesktopSessionBootPoll({
        expectedGeneration: 5,
        getCurrentGeneration: () => gen2,
        fetchSessionState: async () => {
          revokeCalls += 1;
          return revokeCalls === 1 ? baseView : authedView;
        },
        normalizeError: normalizeSecurityError,
        onIssuerFingerprint: () => {},
        onLoadingChange: () => {},
        onAuthenticated: () => {
          revokeAuthedMounted = true;
        },
        onTerminalFailure: () => {},
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(revokeCalls).toBe(1);
      // Simulate revoke bumping sessionViewGenerationRef before timer fires
      gen2 = 6;
      await vi.advanceTimersByTimeAsync(240);
      expect(revokeCalls).toBe(1);
      expect(revokeAuthedMounted).toBe(false);
      ctrl2.cancel();
    } finally {
      vi.useRealTimers();
    }

    // 3. P2-B: Admission rejections clear "正在执行原生撤权…" and request authoritative state refresh;
    //    disk persistence failure stays locked without clearing lock!
    for (const refusalCode of [
      'INVALID_TARGET_CONTROL_EPOCH',
      'REVOKE_SCOPE_MISMATCH',
      'REVOKE_TARGET_MISMATCH',
      'REVOKE_LOCK_CONFLICT',
      'UNAUTHENTICATED',
    ]) {
      const plan = classifyNativeRevokeError(refusalCode);
      expect(plan.refreshAuthoritativeState).toBe(true);
      expect(plan.panelError).not.toContain('正在执行原生撤权');
      expect(plan.bannerMessage).toContain(refusalCode);
    }
    const persistFail = classifyNativeRevokeError('REVOKE_LOCK_PERSIST_FAILED');
    expect(persistFail.refreshAuthoritativeState).toBe(false);
    expect(persistFail.panelError).toContain('SESSION_LOCKED');
    expect(persistFail.panelError).toContain('REVOKE_LOCK_PERSIST_FAILED');
  });

  it('E-R5-05 (R5-04 + S2-14): disables bootstrap retry during revoke, invalidates late authenticated poll on revoke completion, and locks synchronous zero-await revoke finally', async () => {
    // 1. Pure guard truth table
    expect(canTriggerRuntimeBootstrapRetry({ plane1Loading: false, revokePending: false })).toBe(true);
    expect(canTriggerRuntimeBootstrapRetry({ plane1Loading: false, revokePending: true })).toBe(false);
    expect(canTriggerRuntimeBootstrapRetry({ plane1Loading: true, revokePending: false })).toBe(false);
    expect(canTriggerRuntimeBootstrapRetry({ plane1Loading: true, revokePending: true })).toBe(false);

    // 2. Rendered retry button strictly disabled while revokePending=true even when plane1Loading=false
    const disabledDuringRevokeHtml = renderToStaticMarkup(
      createElement(DesktopRetryBootstrapButton, {
        plane1Loading: false,
        revokePending: true,
        onRetry: () => {},
      }),
    );
    expect(disabledDuringRevokeHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="desktop-retry-bootstrap-btn"/,
    );

    const enabledIdleHtml = renderToStaticMarkup(
      createElement(DesktopRetryBootstrapButton, {
        plane1Loading: false,
        revokePending: false,
        onRetry: () => {},
      }),
    );
    expect(enabledIdleHtml).toContain('data-testid="desktop-retry-bootstrap-btn"');
    expect(enabledIdleHtml).not.toContain('disabled=""');

    // 3. In-flight getDesktopSessionState returning authenticated=true AFTER revoke completion bumps generation is discarded!
    let currentGen = 10;
    let resolveInFlight!: (v: SanitizedSessionView) => void;
    const inFlightPromise = new Promise<SanitizedSessionView>((resolve) => {
      resolveInFlight = resolve;
    });
    let mounted = false;
    const loadingEvents: boolean[] = [];

    const ctrl = startDesktopSessionBootPoll({
      expectedGeneration: 10,
      getCurrentGeneration: () => currentGen,
      fetchSessionState: () => inFlightPromise,
      normalizeError: normalizeSecurityError,
      onIssuerFingerprint: () => {},
      onLoadingChange: (l) => loadingEvents.push(l),
      onAuthenticated: () => {
        mounted = true;
      },
      onTerminalFailure: () => {},
    });

    // Simulate revoke completion advancing sessionViewGenerationRef before late read resolves
    currentGen = 11;
    resolveInFlight({
      connected: true,
      runtime_connected: true,
      authenticated: true,
      locked: false,
      lock_reason: null,
      session_generation: 2,
      issuer_fingerprint: 'b'.repeat(64),
      principal_summary: 'owner@local',
      execution_mode: 'byos_internal_self_use',
      transport_mode: 'tauri_ipc_zero_credential',
      api_base_url: 'http://127.0.0.1:19640',
      browser_target_url: null,
      runtime_pid: null,
      allowed_origins: ['tauri://localhost'],
      clean_exit_state: 'dirty',
      pending_revoke_locked: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(mounted).toBe(false);
    expect(loadingEvents).toEqual([]);
    ctrl.cancel();

    // 4. Source invariants for App.tsx wiring + S2-14 synchronous zero-await revoke finally block
    const appSrc = fs.readFileSync(path.resolve(LIB_DIR, '../App.tsx'), 'utf8');
    const bootEffectMatch = appSrc.match(
      /useEffect\(\(\) => \{([\s\S]*?)startDesktopSessionBootPoll\(/,
    );
    expect(bootEffectMatch).not.toBeNull();
    expect(bootEffectMatch![1]).toMatch(/if\s*\(\s*revokePendingRef\.current\s*\)\s*\{\s*return;\s*\}/);

    expect(appSrc).toMatch(
      /revokeDesktopSessionNative\([\s\S]*?sessionViewGenerationRef\.current\s*\+=\s*1;\s*setPlane1Loading\(false\);/,
    );
    expect(appSrc).toMatch(
      /<DesktopRetryBootstrapButton[\s\S]*?!revokePendingRef\.current[\s\S]*?canTriggerRuntimeBootstrapRetry/,
    );

    const revokeFnStart = appSrc.indexOf('const handleRevokeClearAll = async () => {');
    const revokeFnEnd = appSrc.indexOf('const handleConfirmExecutionMode = async () => {', revokeFnStart);
    expect(revokeFnStart).toBeGreaterThan(-1);
    expect(revokeFnEnd).toBeGreaterThan(revokeFnStart);
    const revokeFnBody = appSrc.slice(revokeFnStart, revokeFnEnd);
    const finallyMatch = revokeFnBody.match(/\}\s*finally\s*\{([\s\S]*?)\n\s*\}\s*\n\s*\};/);
    expect(finallyMatch).not.toBeNull();
    const finallyBody = finallyMatch![1]!;
    expect(finallyBody).toContain('revokePendingRef.current = false');
    // Strip comments before checking zero `await` so explanatory comments mentioning `await` don't false-trigger
    const finallyCodeOnly = finallyBody
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    expect(finallyCodeOnly).not.toMatch(/\bawait\b/);
  });

  it('E-R5-06 (#5109642356): authenticating poll window >= 6s (55x120ms=6600ms), converges on 36th poll, and fails closed on 56th', async () => {
    expect(AUTHENTICATING_MAX_POLLS).toBe(55);
    expect(AUTHENTICATING_MAX_POLLS * AUTHENTICATING_POLL_DELAY_MS).toBeGreaterThanOrEqual(6000);

    const authenticatingView: SanitizedSessionView = {
      connected: false,
      runtime_connected: false,
      authenticated: false,
      locked: false,
      lock_reason: 'BOOT_AUTH_IN_PROGRESS',
      session_generation: 3,
      issuer_fingerprint: 'c'.repeat(64),
      principal_summary: null,
      execution_mode: 'byos_internal_self_use',
      transport_mode: 'tauri_ipc_zero_credential',
      api_base_url: null,
      browser_target_url: null,
      runtime_pid: null,
      allowed_origins: ['tauri://localhost'],
      clean_exit_state: 'authenticating',
      pending_revoke_locked: false,
    };
    const authedView: SanitizedSessionView = {
      ...authenticatingView,
      connected: true,
      runtime_connected: true,
      authenticated: true,
      lock_reason: null,
      principal_summary: 'owner@local',
      api_base_url: 'http://127.0.0.1:19641',
      clean_exit_state: 'dirty',
    };

    vi.useFakeTimers();
    try {
      // 1. 35 consecutive authenticating responses -> 36th converges & mounts cleanly!
      let calls36 = 0;
      let mounted36: SanitizedSessionView | null = null;
      const failures36: string[] = [];
      let lastLoading36 = true;
      const ctrl36 = startDesktopSessionBootPoll({
        expectedGeneration: 1,
        getCurrentGeneration: () => 1,
        fetchSessionState: async () => {
          calls36 += 1;
          return calls36 <= 35 ? authenticatingView : authedView;
        },
        normalizeError: normalizeSecurityError,
        onIssuerFingerprint: () => {},
        onLoadingChange: (l) => {
          lastLoading36 = l;
        },
        onAuthenticated: (v) => {
          mounted36 = v;
        },
        onTerminalFailure: (m) => failures36.push(m),
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(calls36).toBe(1);
      for (let i = 0; i < 34; i += 1) {
        await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS);
      }
      expect(calls36).toBe(35);
      expect(mounted36).toBeNull();
      expect(failures36).toEqual([]);
      expect(lastLoading36).toBe(true);

      await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS);
      expect(calls36).toBe(36);
      expect(mounted36).toEqual(authedView);
      expect(failures36).toEqual([]);
      expect(lastLoading36).toBe(false);
      ctrl36.cancel();

      // 2. 55 authenticating retries -> 56th authenticating triggers Fail-Closed terminal state!
      let calls56 = 0;
      let mounted56 = false;
      const failures56: string[] = [];
      let lastLoading56 = true;
      const ctrl56 = startDesktopSessionBootPoll({
        expectedGeneration: 2,
        getCurrentGeneration: () => 2,
        fetchSessionState: async () => {
          calls56 += 1;
          return authenticatingView;
        },
        normalizeError: normalizeSecurityError,
        onIssuerFingerprint: () => {},
        onLoadingChange: (l) => {
          lastLoading56 = l;
        },
        onAuthenticated: () => {
          mounted56 = true;
        },
        onTerminalFailure: (m) => failures56.push(m),
      });

      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 54; i += 1) {
        await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS);
      }
      expect(calls56).toBe(55);
      expect(failures56).toEqual([]);
      expect(mounted56).toBe(false);

      // 56th call (attempt === 55 === AUTHENTICATING_MAX_POLLS) fails closed
      await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS);
      expect(calls56).toBe(56);
      expect(mounted56).toBe(false);
      expect(lastLoading56).toBe(false);
      expect(failures56).toHaveLength(1);
      expect(failures56[0]).toContain('UNAUTHENTICATED');

      // Advancing further timers schedules 0 additional polls
      await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS * 5);
      expect(calls56).toBe(56);
      ctrl56.cancel();

      // 3. Configurable maxPolls override stays supported for PR-1b managed boot budget
      expect(classifyDesktopSessionView(authenticatingView, 55, 170).kind).toBe(
        'authenticating_retry',
      );
      expect(classifyDesktopSessionView(authenticatingView, 170, 170).kind).toBe(
        'terminal_unauthenticated',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('E-R5-06 (PR-1b · S2-03 + S2-R2-04): locks managed boot 170x120ms (>=20s) budget, converges slow StrictMode double-mount, and fails closed on 171st poll', async () => {
    expect(MANAGED_BOOT_AUTHENTICATING_MAX_POLLS).toBe(170);
    expect(
      MANAGED_BOOT_AUTHENTICATING_MAX_POLLS * AUTHENTICATING_POLL_DELAY_MS,
    ).toBeGreaterThanOrEqual(20_000);
    expect(resolveAuthenticatingMaxPolls()).toBe(AUTHENTICATING_MAX_POLLS);
    expect(resolveAuthenticatingMaxPolls({ managedBoot: true })).toBe(
      MANAGED_BOOT_AUTHENTICATING_MAX_POLLS,
    );
    expect(resolveAuthenticatingMaxPolls({ managedBoot: true, maxPolls: 90 })).toBe(90);
    expect(resolveAuthenticatingMaxPolls({ managedBoot: true, maxPolls: 0 })).toBe(
      MANAGED_BOOT_AUTHENTICATING_MAX_POLLS,
    );
    expect(resolveAuthenticatingMaxPolls({ maxPolls: -5 })).toBe(AUTHENTICATING_MAX_POLLS);

    const authenticatingView: SanitizedSessionView = {
      connected: false,
      runtime_connected: false,
      authenticated: false,
      locked: false,
      lock_reason: 'BOOT_AUTH_IN_PROGRESS',
      session_generation: 4,
      issuer_fingerprint: 'd'.repeat(64),
      principal_summary: null,
      execution_mode: 'byos_internal_self_use',
      transport_mode: 'tauri_ipc_zero_credential',
      api_base_url: null,
      browser_target_url: null,
      runtime_pid: null,
      allowed_origins: ['tauri://localhost'],
      clean_exit_state: 'authenticating',
      pending_revoke_locked: false,
    };
    const authedView: SanitizedSessionView = {
      ...authenticatingView,
      connected: true,
      runtime_connected: true,
      authenticated: true,
      lock_reason: null,
      principal_summary: 'operator@local',
      api_base_url: 'http://127.0.0.1:19642',
      clean_exit_state: 'dirty',
    };

    vi.useFakeTimers();
    try {
      // 1. React dev StrictMode double-mount with slow 16.2s managed daemon spawn (135 polls > 55-poll window):
      //    Mount 1 (gen=1) initiates boot and is cancelled on StrictMode cleanup; Mount 2 (gen=2) polls
      //    with `managedBoot: true` (170x120ms=20.4s) and converges cleanly on poll 136 while Mount 1's
      //    late resolution is discarded (exactly 1 mount, 0 premature timeouts)!
      let currentGen = 1;
      let resolveMount1!: (v: SanitizedSessionView) => void;
      const mount1Promise = new Promise<SanitizedSessionView>((resolve) => {
        resolveMount1 = resolve;
      });
      let mountedCount = 0;
      let mountedView: SanitizedSessionView | null = null;
      const mount1Failures: string[] = [];

      const ctrl1 = startDesktopSessionBootPoll({
        expectedGeneration: 1,
        getCurrentGeneration: () => currentGen,
        fetchSessionState: () => mount1Promise,
        normalizeError: normalizeSecurityError,
        onIssuerFingerprint: () => {},
        onLoadingChange: () => {},
        onAuthenticated: (v) => {
          mountedCount += 1;
          mountedView = v;
        },
        onTerminalFailure: (m) => mount1Failures.push(m),
        managedBoot: true,
      });

      // StrictMode unmounts effect #1 and immediately mounts effect #2 with incremented generation
      ctrl1.cancel();
      currentGen = 2;

      let mount2Calls = 0;
      const mount2Failures: string[] = [];
      let mount2Loading = true;
      const ctrl2 = startDesktopSessionBootPoll({
        expectedGeneration: 2,
        getCurrentGeneration: () => currentGen,
        fetchSessionState: async () => {
          mount2Calls += 1;
          return mount2Calls <= 135 ? authenticatingView : authedView;
        },
        normalizeError: normalizeSecurityError,
        onIssuerFingerprint: () => {},
        onLoadingChange: (l) => {
          mount2Loading = l;
        },
        onAuthenticated: (v) => {
          mountedCount += 1;
          mountedView = v;
        },
        onTerminalFailure: (m) => mount2Failures.push(m),
        managedBoot: true,
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(mount2Calls).toBe(1);
      for (let i = 0; i < 134; i += 1) {
        await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS);
      }
      expect(mount2Calls).toBe(135);
      expect(mountedCount).toBe(0);
      expect(mount2Failures).toEqual([]);
      expect(mount2Loading).toBe(true);

      // Slow spawn finishes on Mount 1 promise right before poll 136 -> Mount 1 MUST be discarded,
      // and Mount 2's 136th poll converges cleanly!
      resolveMount1(authedView);
      await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS);
      expect(mount2Calls).toBe(136);
      expect(mountedCount).toBe(1);
      expect(mountedView).toEqual(authedView);
      expect(mount1Failures).toEqual([]);
      expect(mount2Failures).toEqual([]);
      expect(mount2Loading).toBe(false);
      ctrl2.cancel();

      // 2. Managed boot ceiling Fail-Closed: 170 authenticating retries -> 171st terminates cleanly!
      let calls171 = 0;
      let mounted171 = false;
      const failures171: string[] = [];
      let loading171 = true;
      const ctrl171 = startDesktopSessionBootPoll({
        expectedGeneration: 3,
        getCurrentGeneration: () => 3,
        fetchSessionState: async () => {
          calls171 += 1;
          return authenticatingView;
        },
        normalizeError: normalizeSecurityError,
        onIssuerFingerprint: () => {},
        onLoadingChange: (l) => {
          loading171 = l;
        },
        onAuthenticated: () => {
          mounted171 = true;
        },
        onTerminalFailure: (m) => failures171.push(m),
        maxPolls: MANAGED_BOOT_AUTHENTICATING_MAX_POLLS,
      });

      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < MANAGED_BOOT_AUTHENTICATING_MAX_POLLS - 1; i += 1) {
        await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS);
      }
      expect(calls171).toBe(170);
      expect(failures171).toEqual([]);
      expect(mounted171).toBe(false);

      await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS);
      expect(calls171).toBe(171);
      expect(mounted171).toBe(false);
      expect(loading171).toBe(false);
      expect(failures171).toHaveLength(1);
      expect(failures171[0]).toContain('UNAUTHENTICATED');

      await vi.advanceTimersByTimeAsync(AUTHENTICATING_POLL_DELAY_MS * 5);
      expect(calls171).toBe(171);
      ctrl171.cancel();

      // 3. PR1B-R1-P1-02 / Grok P1-01 / Bugbot #5110997411: Production App.tsx boot poll MUST wire `managedBoot: true`!
      const appSrc = fs.readFileSync(path.resolve(LIB_DIR, '../App.tsx'), 'utf8');
      const bootCallMatch = appSrc.match(/startDesktopSessionBootPoll\(\{([\s\S]*?)\}\);/);
      expect(bootCallMatch).not.toBeNull();
      expect(bootCallMatch![1]).toMatch(/\bmanagedBoot:\s*true\b/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('W4 PR-a (E-W4A-07 + P1-03 + P2-01): unmounts hygiene pill when unauthenticated, keeps popover z-index < 100 below 54-char BYOS bar, wires wakeGraceMs, and preserves host mount key across wake port rotation', () => {
    // 1. Unauthenticated App MUST NOT mount runtime hygiene pill or popover
    const unauthHtml = renderToStaticMarkup(createElement(App));
    expect(unauthHtml).not.toContain('data-testid="desktop-hygiene-pill"');
    expect(unauthHtml).not.toContain('data-testid="desktop-hygiene-popover"');
    expect(unauthHtml).toContain(INTERNAL_SELF_USE_NOTICE);

    // 2. Popover renders sanitized hygiene snapshot strictly with z-index < 100 and zero raw paths/secrets
    const popoverHtml = renderToStaticMarkup(
      createElement(DesktopRuntimeHygienePopover, {
        snapshot: {
          lifecycle_phase: 'running_managed',
          runtime_ownership: 'managed',
          accept_first_mouse_enabled: true,
          idle_timeout_secs: 1800,
          idle_elapsed_secs: 25,
          hibernation_count: 1,
          wake_count: 1,
          last_hibernated_at_ms: 1_700_000_000_000,
          last_woke_at_ms: 1_700_000_020_000,
          active_fetch_count: 0,
          active_sse_count: 0,
          in_flight_human_confirms: 0,
          host_pid: 4242,
          managed_runtime_pid: 4343,
          host_rss_bytes: 84 * 1024 * 1024,
          host_phys_footprint_bytes: 52 * 1024 * 1024,
          managed_rss_bytes: 40 * 1024 * 1024,
          managed_phys_footprint_bytes: 31 * 1024 * 1024,
          cache_scope: 'app_cache/opcorbit-cache',
          cache_bytes: 2 * 1024 * 1024,
          cache_files: 6,
          cache_max_bytes: 256 * 1024 * 1024,
          cache_ttl_secs: 604800,
          last_cleanup: null,
          refreshed_session_view: null,
        },
        loading: false,
        error: null,
        onRunAction: () => {},
        onClose: () => {},
      }),
    );
    expect(popoverHtml).toContain('data-testid="desktop-hygiene-popover"');
    expect(popoverHtml).toContain('z-index:45');
    expect(popoverHtml).toContain('app_cache/opcorbit-cache');
    expect(popoverHtml).toContain('已开启');
    expect(popoverHtml).not.toContain('/Users/');
    expect(popoverHtml).not.toContain('session_token');

    // 3. P1-03 + Bugbot #5114470336: tauri_ipc_zero_credential includes 21s wakeGraceMs (5000 + 21000 = 26000ms > 20500ms Rust worst-case)
    expect(MANAGED_RUNTIME_WAKE_GRACE_MS).toBe(21_000);
    expect(resolveLocalPlane1FetchTimeoutMs('tauri_ipc_zero_credential')).toBe(26_000);
    expect(resolveLocalPlane1FetchTimeoutMs('browser_preview_bridge')).toBe(5_000);

    // 4. P2-01: Waking onto a new random loopback port preserves <Plane1ThinHostApp> mount key (0 unmount / 0 adapter rebuild)
    const beforeWake: SanitizedSessionView = {
      connected: true,
      runtime_connected: true,
      authenticated: true,
      locked: false,
      lock_reason: null,
      session_generation: 7,
      issuer_fingerprint: 'e'.repeat(64),
      principal_summary: 'owner@local',
      execution_mode: 'byos_internal_self_use',
      transport_mode: 'tauri_ipc_zero_credential',
      api_base_url: 'http://127.0.0.1:50001',
      browser_target_url: 'http://127.0.0.1:50001/__local-browser-target?tag=desktop-live',
      runtime_pid: 1111,
      allowed_origins: ['tauri://localhost'],
      clean_exit_state: 'dirty',
      pending_revoke_locked: false,
    };
    const afterWake: SanitizedSessionView = {
      ...beforeWake,
      api_base_url: 'http://127.0.0.1:50099',
      browser_target_url: 'http://127.0.0.1:50099/__local-browser-target?tag=desktop-live',
      runtime_pid: 2222,
    };
    const merged = mergeRefreshedSessionMetadata(beforeWake, afterWake)!;
    expect(merged.api_base_url).toBe('http://127.0.0.1:50099');
    expect(merged.runtime_pid).toBe(2222);
    expect(computePlane1HostMountKey(beforeWake, 0)).toBe(computePlane1HostMountKey(merged, 0));
    expect(computePlane1HostMountKey(merged, 0)).toBe('ipc-gen-7:0');

    // 5. Source wiring invariants in App.tsx
    const appSrc = fs.readFileSync(path.resolve(LIB_DIR, '../App.tsx'), 'utf8');
    expect(appSrc).toContain('wakeGraceMs: MANAGED_RUNTIME_WAKE_GRACE_MS');
    expect(appSrc).toContain('deferHealthTimeoutSignalDuringWake: true');
    expect(appSrc).toContain('key={plane1HostMountKey}');
  });

  it('W4 PR-a (PR-A-P1-01): mergeRefreshedSessionMetadata is strictly Fail-Closed and stale hygiene/wake responses cannot resurrect C01-revoked sessions', async () => {
    const afterWake: SanitizedSessionView = {
      connected: true,
      runtime_connected: true,
      authenticated: true,
      locked: false,
      lock_reason: null,
      session_generation: 7,
      issuer_fingerprint: 'e'.repeat(64),
      principal_summary: 'owner@local',
      execution_mode: 'byos_internal_self_use',
      transport_mode: 'tauri_ipc_zero_credential',
      api_base_url: 'http://127.0.0.1:50099',
      browser_target_url: 'http://127.0.0.1:50099/__local-browser-target?tag=desktop-live',
      runtime_pid: 2222,
      allowed_origins: ['tauri://localhost'],
      clean_exit_state: 'dirty',
      pending_revoke_locked: false,
    };

    // 1. prev === null (after C01 revoke cleared plane1Session) MUST stay null — NEVER resurrect!
    expect(mergeRefreshedSessionMetadata(null, afterWake)).toBeNull();

    // 2. prev.locked === true MUST stay locked unchanged!
    const lockedSession: SanitizedSessionView = {
      ...afterWake,
      authenticated: false,
      locked: true,
      lock_reason: 'SESSION_REVOKED_OR_LOCKED',
      api_base_url: null,
      runtime_pid: null,
    };
    expect(mergeRefreshedSessionMetadata(lockedSession, afterWake)).toBe(lockedSession);

    // 3. prev.authenticated === false (even if locked=false) MUST return prev unchanged!
    const unauthSession: SanitizedSessionView = {
      ...afterWake,
      authenticated: false,
      locked: false,
    };
    expect(mergeRefreshedSessionMetadata(unauthSession, afterWake)).toBe(unauthSession);

    // 4. Mismatched session_generation or transport_mode MUST return prev unchanged!
    const newerGenSession: SanitizedSessionView = {
      ...afterWake,
      session_generation: 8,
      api_base_url: 'http://127.0.0.1:51000',
      runtime_pid: 3333,
    };
    expect(mergeRefreshedSessionMetadata(newerGenSession, afterWake)).toBe(newerGenSession);

    const diffTransportSession: SanitizedSessionView = {
      ...afterWake,
      transport_mode: 'browser_preview_bridge',
    };
    expect(mergeRefreshedSessionMetadata(diffTransportSession, afterWake)).toBe(diffTransportSession);

    // 5. Stale view-generation guard: C01 revoke bumps sessionViewGenerationRef while wake is in-flight ->
    //    late resolve MUST NOT write snapshot, session, error, or loading!
    let viewGen = 10;
    let resolveWake!: (snap: import('./tauriBridge').RuntimeHygieneSnapshot) => void;
    const wakePromise = new Promise<import('./tauriBridge').RuntimeHygieneSnapshot>((resolve) => {
      resolveWake = resolve;
    });
    const loadingCalls: boolean[] = [];
    const errorCalls: Array<string | null> = [];
    const snapshotCalls: unknown[] = [];
    const refreshedCalls: SanitizedSessionView[] = [];

    const runningResolve = runGuardedHygieneAction({
      action: { action: 'wake_managed_runtime' },
      expectedViewGen: viewGen,
      getCurrentViewGen: () => viewGen,
      runHygiene: () => wakePromise,
      setLoading: (l) => loadingCalls.push(l),
      setError: (e) => errorCalls.push(e),
      setSnapshot: (s) => snapshotCalls.push(s),
      onRefreshedSessionView: (v) => refreshedCalls.push(v),
    });

    expect(loadingCalls).toEqual([true]);
    expect(errorCalls).toEqual([null]);

    // Simulate C01 revoke bumping view generation before wake resolves
    viewGen = 11;
    resolveWake({
      lifecycle_phase: 'running_managed',
      runtime_ownership: 'managed',
      accept_first_mouse_enabled: true,
      idle_timeout_secs: 1800,
      idle_elapsed_secs: 0,
      hibernation_count: 1,
      wake_count: 1,
      last_hibernated_at_ms: 1_700_000_000_000,
      last_woke_at_ms: 1_700_000_010_000,
      active_fetch_count: 0,
      active_sse_count: 0,
      in_flight_human_confirms: 0,
      host_pid: 4242,
      managed_runtime_pid: 2222,
      host_rss_bytes: 50_000_000,
      host_phys_footprint_bytes: 40_000_000,
      managed_rss_bytes: 30_000_000,
      managed_phys_footprint_bytes: 20_000_000,
      cache_scope: 'app_cache/opcorbit-cache',
      cache_bytes: 0,
      cache_files: 0,
      cache_max_bytes: 256 * 1024 * 1024,
      cache_ttl_secs: 604800,
      last_cleanup: null,
      refreshed_session_view: afterWake,
    });
    await runningResolve;

    expect(snapshotCalls).toEqual([]);
    expect(refreshedCalls).toEqual([]);
    expect(errorCalls).toEqual([null]);
    expect(loadingCalls).toEqual([true]); // finally MUST skip setLoading(false) on stale viewGen!

    // 6. Same guard on rejection path: stale error after revoke MUST NOT overwrite hygieneError or loading!
    let rejectWake!: (err: unknown) => void;
    const failPromise = new Promise<import('./tauriBridge').RuntimeHygieneSnapshot>((_, reject) => {
      rejectWake = reject;
    });
    const errLoadingCalls: boolean[] = [];
    const errErrorCalls: Array<string | null> = [];
    const runningReject = runGuardedHygieneAction({
      action: { action: 'inspect' },
      expectedViewGen: viewGen,
      getCurrentViewGen: () => viewGen,
      runHygiene: () => failPromise,
      setLoading: (l) => errLoadingCalls.push(l),
      setError: (e) => errErrorCalls.push(e),
      setSnapshot: () => {},
      onRefreshedSessionView: () => {},
    });
    viewGen = 12;
    rejectWake({ code: 'SESSION_REVOKED_OR_LOCKED', message: 'revoked' });
    await runningReject;
    expect(errErrorCalls).toEqual([null]);
    expect(errLoadingCalls).toEqual([true]);

    // 7. Source wiring check: App.tsx handleRunHygieneAction MUST capture sessionViewGenerationRef before awaiting!
    const appSrc = fs.readFileSync(path.resolve(LIB_DIR, '../App.tsx'), 'utf8');
    expect(appSrc).toMatch(
      /handleRunHygieneAction[\s\S]*?const expectedViewGen = sessionViewGenerationRef\.current;[\s\S]*?runGuardedHygieneAction\(/,
    );
  });

  it('W4 PR-b (E-W4B-01 + E-W4B-06 + E-W4B-08): UpdaterStatusModal unmounts when unauthenticated, keeps z-index < 100 below 54-char BYOS banner, displays Fail-Closed default-off or verified CTA, and blocks C01 stale resurrection', async () => {
    const viewGenRef = { current: 1 };

    // 1. Unauthenticated App & UpdaterStatusModal MUST NOT render pill or modal
    const unauthAppHtml = renderToStaticMarkup(createElement(App));
    expect(unauthAppHtml).not.toContain('data-testid="desktop-updater-pill"');
    expect(unauthAppHtml).not.toContain('data-testid="desktop-updater-modal"');
    expect(unauthAppHtml).toContain(INTERNAL_SELF_USE_NOTICE);

    const unauthModalHtml = renderToStaticMarkup(
      createElement(UpdaterStatusModal, {
        isAuthenticated: false,
        sessionViewGenerationRef: viewGenRef,
        initialOpen: true,
      }),
    );
    expect(unauthModalHtml).toBe('');

    // 2. Authenticated unconfigured modal displays verbatim Fail-Closed copy, z-index < 100, and NO install CTA
    const unconfiguredHtml = renderToStaticMarkup(
      createElement(UpdaterStatusModal, {
        isAuthenticated: true,
        sessionViewGenerationRef: viewGenRef,
        initialOpen: true,
        initialSnapshot: {
          configured: false,
          state: 'not_configured',
          current_version: '0.1.0',
          update_available: false,
          reason_code: 'UPDATER_NOT_CONFIGURED',
          message: '未配置发布公钥（Fail-Closed 默认关闭）',
          pending_update: null,
          checked_at_ms: null,
          cleaned_stale_staging_dirs: 0,
        },
      }),
    );
    expect(unconfiguredHtml).toContain('data-testid="desktop-updater-pill"');
    expect(unconfiguredHtml).toContain('data-testid="desktop-updater-modal"');
    expect(unconfiguredHtml).toContain('未配置发布公钥（Fail-Closed 默认关闭）');
    expect(unconfiguredHtml).toContain('z-index:80');
    expect(unconfiguredHtml).not.toContain('data-testid="desktop-updater-confirm-btn"');
    expect(unconfiguredHtml).not.toContain('/Users/');

    // 3. Authenticated verified update modal renders version, release notes, SHA-256 prefix & human CTA
    const availableHtml = renderToStaticMarkup(
      createElement(UpdaterStatusModal, {
        isAuthenticated: true,
        sessionViewGenerationRef: viewGenRef,
        initialOpen: true,
        initialSnapshot: {
          configured: true,
          state: 'update_available',
          current_version: '0.1.0',
          update_available: true,
          reason_code: null,
          message: '发现已验真新版本 v0.2.0',
          pending_update: {
            channel: 'stable',
            version: '0.2.0',
            pub_date: '2027-01-01T12:00:00Z',
            min_os_version: '13.0',
            arch: 'aarch64',
            artifact_sha256_prefix: '0123456789abcdef',
            artifact_sha256: '0123456789abcdef'.repeat(4),
            artifact_size_bytes: 12 * 1024 * 1024,
            release_notes: 'Security hardening release v0.2.0',
            pending_token: 'test-placeholder',
          },
          checked_at_ms: 1_700_000_000_000,
          cleaned_stale_staging_dirs: 0,
        },
      }),
    );
    expect(availableHtml).toContain('v0.2.0');
    expect(availableHtml).toContain('0123456789abcdef');
    expect(availableHtml).toContain('Security hardening release v0.2.0');
    expect(availableHtml).toContain('data-testid="desktop-updater-confirm-btn"');

    // 4. Fail-Closed sessionViewGenerationRef guard discards late updater resolve/reject after C01 revoke
    let currentGen = 20;
    let resolveUpdater!: (snap: import('./tauriBridge').UpdaterStatusSnapshot) => void;
    const inflight = new Promise<import('./tauriBridge').UpdaterStatusSnapshot>((r) => {
      resolveUpdater = r;
    });
    const snapshots: unknown[] = [];
    const errors: Array<string | null> = [];
    const loadings: boolean[] = [];

    const running = runGuardedUpdaterAction({
      action: { action: 'check' },
      expectedViewGen: currentGen,
      getCurrentViewGen: () => currentGen,
      runUpdaterAction: () => inflight,
      setLoading: (l) => loadings.push(l),
      setConfirming: () => {},
      setError: (e) => errors.push(e),
      setSnapshot: (s) => snapshots.push(s),
    });

    // Simulate C01 revoke incrementing sessionViewGenerationRef before IPC resolves
    currentGen = 21;
    resolveUpdater({
      configured: true,
      state: 'up_to_date',
      current_version: '0.1.0',
      update_available: false,
      reason_code: null,
      message: 'ok',
      pending_update: null,
      checked_at_ms: 1_700_000_000_000,
      cleaned_stale_staging_dirs: 0,
    });
    await running;

    expect(snapshots).toEqual([]);
    expect(errors).toEqual([null]);
    expect(loadings).toEqual([true]);

    // 4b. PR-B-S2-01 + Option A + PR-B-R3-P1-01: Install failures (UPDATE_NETWORK_ERROR,
    //     UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP, UPDATE_WORKSPACE_PERMISSIONS_INVALID) clear stale
    //     pending card without leaking raw OS/internal text; user cancel retains retry card!
    let clearedCount = 0;
    const errList: Array<string | null> = [];
    await runGuardedUpdaterAction({
      action: { action: 'confirm_install_and_relaunch', pending_token: 'test-placeholder' },
      expectedViewGen: 21,
      getCurrentViewGen: () => 21,
      runUpdaterAction: async () => {
        throw {
          code: 'UPDATE_NETWORK_ERROR',
          message: 'raw network drop /Users/hidden/net',
        };
      },
      setLoading: () => {},
      setConfirming: () => {},
      setError: (e) => errList.push(e),
      setSnapshot: () => {},
      onClearPendingOnInstallFailure: () => {
        clearedCount += 1;
      },
    });
    expect(clearedCount).toBe(1);
    expect(errList.at(-1)).toBe('UPDATE_NETWORK_ERROR: UPDATE_NETWORK_ERROR');
    expect(errList.at(-1)).not.toContain('/Users/hidden/net');

    await runGuardedUpdaterAction({
      action: { action: 'confirm_install_and_relaunch', pending_token: 'test-placeholder' },
      expectedViewGen: 21,
      getCurrentViewGen: () => 21,
      runUpdaterAction: async () => {
        throw {
          code: 'UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP',
          message: 'raw errno=45 /Users/hidden/path',
        };
      },
      setLoading: () => {},
      setConfirming: () => {},
      setError: (e) => errList.push(e),
      setSnapshot: () => {},
      onClearPendingOnInstallFailure: () => {
        clearedCount += 1;
      },
    });
    expect(clearedCount).toBe(2);
    expect(errList.at(-1)).toContain('UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP');
    expect(errList.at(-1)).not.toContain('/Users/hidden/path');

    await runGuardedUpdaterAction({
      action: { action: 'confirm_install_and_relaunch', pending_token: 'test-placeholder' },
      expectedViewGen: 21,
      getCurrentViewGen: () => 21,
      runUpdaterAction: async () => {
        throw {
          code: 'UPDATE_WORKSPACE_PERMISSIONS_INVALID',
          message: 'raw mode 0755 /Users/hidden/ws',
        };
      },
      setLoading: () => {},
      setConfirming: () => {},
      setError: (e) => errList.push(e),
      setSnapshot: () => {},
      onClearPendingOnInstallFailure: () => {
        clearedCount += 1;
      },
    });
    expect(clearedCount).toBe(3);
    expect(errList.at(-1)).toBe(
      'UPDATE_WORKSPACE_PERMISSIONS_INVALID: UPDATE_WORKSPACE_PERMISSIONS_INVALID',
    );

    await runGuardedUpdaterAction({
      action: { action: 'confirm_install_and_relaunch', pending_token: 'test-placeholder' },
      expectedViewGen: 21,
      getCurrentViewGen: () => 21,
      runUpdaterAction: async () => {
        throw { code: 'UPDATE_USER_CANCELLED', message: 'cancelled' };
      },
      setLoading: () => {},
      setConfirming: () => {},
      setError: (e) => errList.push(e),
      setSnapshot: () => {},
      onClearPendingOnInstallFailure: () => {
        clearedCount += 1;
      },
    });
    expect(clearedCount).toBe(3); // User cancel MUST preserve pending card for retry!

    // 5. Verify App.tsx mounts UpdaterStatusModal minimally (anti-collision with PR-2c)
    const appSrc = fs.readFileSync(path.resolve(LIB_DIR, '../App.tsx'), 'utf8');
    expect(appSrc).toContain("from './components/UpdaterStatusModal'");
    expect(appSrc).toContain('<UpdaterStatusModal');
  });
});

it('E-W4C-07 mounts below the notice only for an authenticated runtime session', () => {
  const src = fs.readFileSync(path.resolve(LIB_DIR, '../App.tsx'), 'utf8');
  expect(src).toMatch(/className="desktop-workspace-area"[\s\S]+?isTauriAuthenticated && isRuntimeSessionAuthenticated && \(\s*<SpeechDictationBridge/);
  expect(renderToStaticMarkup(createElement(App))).not.toContain('data-testid="speech-dictation"');
  expect(renderToStaticMarkup(createElement(SpeechDictationBridge, {
    isAuthenticated: false, sessionViewGenerationRef: { current: 1 },
  }))).toBe('');
});

// This runs React in a real DOM. Only the Tauri transport is simulated.
async function withSpeechPage(run: (page: import('@playwright/test').Page) => Promise<void>) {
  const { chromium } = await import('@playwright/test');
  const { build } = await import('vite');
  const entry = path.resolve(LIB_DIR, 'speech-browser-entry.js');
  const bundle = await build({
    configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic', jsxDev: false },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'speech-browser-fixture',
      resolveId(id) { return id === entry ? entry : null; },
      load(id) {
        if (id !== entry) return;
        return `
          import { createElement as h, useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { SpeechDictationBridge, injectTranscriptIntoComposer } from '../components/SpeechDictationBridge';
          const generation = { current: 1 };
          let callback, id = 0;
          window.actions = [];
          window.unlistens = 0;
          window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
          window.__TAURI_INTERNALS__ = {
            transformCallback(fn) { callback = fn; return 1; },
            async invoke(cmd, args) {
              if (cmd === 'plugin:event|listen') return 1;
              if (cmd === 'plugin:event|unlisten') { window.unlistens++; return; }
              if (cmd !== 'desktop_speech_action') throw Error(cmd);
              window.actions.push(args.action.action);
              if (window.responses?.[args.action.action]) return window.responses[args.action.action]();
              if (args.action.action === 'check_status') return { state:'degraded', reason_code:'SPEECH_PERMISSION_DENIED' };
              if (args.action.action === 'start') return { state:'listening', session_id:++id };
              if (args.action.action === 'stop') return { state:'stopping', session_id:id };
            }
          };
          window.emit = (kind, text, offset=0) => callback({ payload:{ kind, text, session_id:id+offset } });
          window.revoke = () => generation.current++;
          window.counts = { changes:0, enter:0, sends:0 };
          window.missing = () => injectTranscriptIntoComposer(document, 'unmounted');
          function Composer({ isAuthenticated }) {
            const [draft,set] = useState('请帮我审查');
            const [disabled,toggle] = useState(false);
            return h('div', { style: { position:'relative', height:480 } },
              h('section', { 'data-testid':'queued-composer', style:{ position:'absolute', right:0, bottom:0, height:120 } },
              h('textarea', { 'data-testid':'composer-textarea', disabled, value:draft,
                onChange:e => { window.counts.changes++; set(e.target.value); },
                onKeyDown:e => { if (e.key === 'Enter') window.counts.enter++; } }),
              h('output', null, draft),
              h('button',{onClick:()=>window.counts.sends++},'发送'),
              h('button',{onClick:()=>toggle(!disabled)},'切换输入')),
              h(SpeechDictationBridge, { isAuthenticated, sessionViewGenerationRef:generation }));
          }
          const root = createRoot(document.querySelector('main'));
          window.mount = isAuthenticated => root.render(h(Composer, { isAuthenticated }));
          window.mount(true);
        `;
      },
    }],
    build: { write: false, minify: false, rollupOptions: { input: entry, output: { format: 'iife', inlineDynamicImports: true } } },
  });
  if (Array.isArray(bundle) || !('output' in bundle)) throw Error('Missing browser bundle');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.setContent('<main></main>');
    await page.addScriptTag({ content: bundle.output[0].code });
    await run(page);
  } finally {
    await browser.close();
  }
}

it('E-W4C-02/07 previews, appends through React, recovers drafts and rejects stale callbacks', async () => {
  await withSpeechPage(async (page) => {
    const input = page.getByTestId('composer-textarea');
    const speech = page.getByTestId('speech-dictation');
    const start = page.getByRole('button', { name: '听写', exact: true });
    await speech.getByText(/听写权限未开启/).waitFor();
    expect(await input.isEnabled()).toBe(true);
    expect(await speech.evaluate(el => Number(getComputedStyle(el).zIndex))).toBeLessThan(100);
    expect(await speech.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(
      await page.getByTestId('queued-composer').evaluate(el => el.getBoundingClientRect().top),
    );
    await start.click();
    await page.evaluate("emit('partial', '临时文本')");
    await speech.getByText('临时文本').waitFor();
    expect(await input.inputValue()).toBe('请帮我审查');
    await page.getByText('停止听写').click();
    await page.evaluate("emit('final', 'PR 安全性'); emit('final', 'duplicate')");
    await page.locator('output').getByText('请帮我审查 PR 安全性').waitFor();
    expect(await input.inputValue()).toBe('请帮我审查 PR 安全性');
    await page.getByText('切换输入').click();
    await start.click();
    await page.evaluate("emit('final','旧会话',-1); emit('final','继续复核')");
    await speech.getByText('继续复核').waitFor();
    expect(await input.inputValue()).toBe('请帮我审查 PR 安全性');
    await page.getByText('切换输入').click();
    await page.getByText('填入听写草稿').click();
    await start.click();
    await page.evaluate("emit('discarded',''); emit('final','迟到')");
    await start.click();
    await page.evaluate("revoke(); emit('final','撤权后')");
    expect(await input.inputValue()).toBe('请帮我审查 PR 安全性 继续复核');
    expect(await page.evaluate('window.counts')).toEqual({ changes: 2, enter: 0, sends: 0 });
    await input.evaluate(el => el.remove());
    expect(await page.evaluate('window.missing()')).toBe(false);
  });
}, 30000);

it('stops native listening and in-flight permission requests on unmount, even after revoke', async () => {
  await withSpeechPage(async (page) => {
    const start = page.getByRole('button', { name: '听写', exact: true });
    await start.click();
    await page.getByText('停止听写').waitFor();
    await page.evaluate('revoke(); mount(false)');
    await page.waitForFunction('unlistens === 1');
    expect(await page.evaluate('actions')).toEqual(['check_status', 'start', 'stop']);
    await page.evaluate(`window.responses = {
      start: () => new Promise(resolve => { window.finishStart = resolve; })
    }; mount(true)`);
    await start.click();
    await page.waitForFunction('!!window.finishStart');
    await page.evaluate('mount(false)');
    await page.waitForFunction('unlistens === 2');
    expect(await page.evaluate('actions.slice(3)')).toEqual(['check_status', 'start', 'stop']);
    // The cleanup Stop can reach the host before the pending Start.
    await page.evaluate(`responses.check_status = () => ({state:'listening', session_id:2});
      finishStart({state:'listening', session_id:2}); emit('final','卸载后')`);
    await page.waitForFunction('actions.length === 8');
    expect(await page.evaluate('actions.slice(6)')).toEqual(['check_status', 'stop']);
    expect(await page.getByTestId('composer-textarea').inputValue()).toBe('请帮我审查');
  });
}, 30000);

it('stops orphaned listening and requesting sessions before enabling a remounted bridge', async () => {
  await withSpeechPage(async (page) => {
    const start = page.getByRole('button', { name: '听写', exact: true });
    await page.getByText(/听写权限未开启/).waitFor();
    for (const [index, state] of ['listening', 'requesting_permission'].entries()) {
      const before = await page.evaluate('actions.length');
      await page.evaluate('mount(false)');
      await page.waitForFunction(`unlistens === ${index + 1}`);
      expect(await page.evaluate('actions.length')).toBe(before);
      await page.evaluate(`window.responses = {
        check_status: () => ({ state:'${state}', session_id:1 }),
        stop: () => new Promise(resolve => { window.finishStop = resolve; })
      }; window.finishStop = null; mount(true)`);
      await page.waitForFunction('!!window.finishStop');
      expect(await start.isDisabled()).toBe(true);
      expect(await page.evaluate('actions.slice(-2)')).toEqual(['check_status', 'stop']);
      await page.evaluate("finishStop({state:'stopping', session_id:1})");
      await page.waitForFunction('!!document.querySelector("aside button:enabled")');
      await page.evaluate("emit('final','上次听写',1)");
      expect(await page.getByTestId('composer-textarea').inputValue()).toBe('请帮我审查');
    }
  });
}, 30000);

it('allows discarding a draft and recovers from degraded or rejected stop without late injection', async () => {
  await withSpeechPage(async (page) => {
    const start = page.getByRole('button', { name: '听写', exact: true });
    await page.getByText('切换输入').click();
    await start.click();
    await page.evaluate("emit('final','放弃的草稿')");
    await page.getByRole('button', { name: '丢弃听写草稿' }).click();
    await page.getByText('切换输入').click();
    for (const stop of [
      "() => ({ state:'degraded', reason_code:'SPEECH_RECOGNITION_FAILED' })",
      "() => { throw Error('private path'); }",
    ]) {
      await page.evaluate(`window.responses = { stop: ${stop} }`);
      await start.click();
      await page.getByText('停止听写').click();
      await page.getByRole('status').getByText(/可继续打字/).waitFor();
      expect(await start.isEnabled()).toBe(true);
      await page.evaluate("emit('final','迟到')");
      expect(await page.getByTestId('composer-textarea').inputValue()).toBe('请帮我审查');
    }
  });
}, 30000);
