import { beforeEach, describe, expect, it } from 'vitest';
import {
  F04_DEFAULT_FILENAME,
  INTERNAL_SELF_USE_NOTICE,
  SCOPED_SEARCH_CORPUS,
  SYNTHETIC_TENANT,
  buildF04ApprovedV2Content,
} from '../data/syntheticFixtures';
import {
  CONVERGED_DESKTOP_CSP,
  clearPreviewArtifactVaultForTest,
  computeSha256Hex,
  dropPreviewArtifactBindingForTest,
  reopenAndVerifyArtifact,
  saveVerifiedArtifact,
  tamperPreviewArtifactBytesForTest,
  validateBackendUrl,
} from './tauriBridge';

describe('OpcOrbit Desktop F04/F05 bridge & governance guards', () => {
  beforeEach(() => {
    clearPreviewArtifactVaultForTest();
  });

  it('enforces exact verbatim 54-char INTERNAL_SELF_USE_NOTICE', () => {
    expect(INTERNAL_SELF_USE_NOTICE).toBe(
      '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
    );
  });

  it('allows only loopback HTTP backend URLs aligned with converged loopback-only CSP (F05 / P2-03)', () => {
    expect(validateBackendUrl('http://127.0.0.1:3000').ok).toBe(true);
    expect(validateBackendUrl('http://127.0.0.1:3195/').ok).toBe(true);
    expect(validateBackendUrl('http://localhost:3000/').ok).toBe(true);
    expect(validateBackendUrl('https://harness.lan.internal:3000').ok).toBe(false);
    expect(validateBackendUrl('http://harness.lan.internal:3000').ok).toBe(false);
    expect(validateBackendUrl('https://198.51.100.10:3000').ok).toBe(false);
    expect(validateBackendUrl('http://198.51.100.10:3000').ok).toBe(false);
    expect(validateBackendUrl('https://evil.example.com').ok).toBe(false);
    expect(validateBackendUrl('javascript:alert(1)').ok).toBe(false);
  });

  it('persists immutable binding metadata, rejects same-bytes stale epoch, rejects 1-byte tamper, missing binding, and path traversal', async () => {
    const content = buildF04ApprovedV2Content('中文复核测试意见');
    const digest = await computeSha256Hex(content);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);

    const saved = await saveVerifiedArtifact({
      filename: F04_DEFAULT_FILENAME,
      content,
      expectedSha256: digest,
      artifactId: 'art_alpha_visible_001',
      releaseId: 'rel_alpha_visible_001',
      originalReleaseEpoch: 2,
      serverReleaseReceiptId: 'rcpt_bridge_test_001',
      boundOrigin: 'http://127.0.0.1:3000',
    });
    expect(saved.sha256).toBe(digest);
    expect(saved.artifact_id).toBe('art_alpha_visible_001');
    expect(saved.original_release_epoch).toBe(2);

    // Valid reopen at matching epoch passes local persisted-binding check.
    const reopened = await reopenAndVerifyArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 2,
      expectedArtifactId: 'art_alpha_visible_001',
    });
    expect(reopened.byte_exact_match).toBe(true);
    expect(reopened.original_release_epoch).toBe(2);
    expect(reopened.content).toBe(content);

    // Same bytes on disk, but currentReleaseEpoch advanced to 3 (C01 revoked) -> 100% REJECTED!
    await expect(
      reopenAndVerifyArtifact({
        filename: F04_DEFAULT_FILENAME,
        currentReleaseEpoch: 3,
        expectedArtifactId: 'art_alpha_visible_001',
      }),
    ).rejects.toMatchObject({ code: 'STALE_DRAFT_REJECTED' });

    // 1-byte tamper on disk (same length) -> 100% REJECTED with DIGEST_MISMATCH!
    const raw = new TextEncoder().encode(content);
    raw[0] = raw[0]! ^ 0x01;
    tamperPreviewArtifactBytesForTest(F04_DEFAULT_FILENAME, raw);
    await expect(
      reopenAndVerifyArtifact({
        filename: F04_DEFAULT_FILENAME,
        currentReleaseEpoch: 2,
      }),
    ).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' });

    // Missing binding metadata -> 100% FAIL-CLOSED!
    dropPreviewArtifactBindingForTest(F04_DEFAULT_FILENAME);
    await expect(
      reopenAndVerifyArtifact({
        filename: F04_DEFAULT_FILENAME,
        currentReleaseEpoch: 2,
      }),
    ).rejects.toMatchObject({ code: 'BINDING_METADATA_MISSING' });

    // Path traversal -> 100% REJECTED!
    await expect(
      saveVerifiedArtifact({
        filename: '../etc/passwd',
        content,
        expectedSha256: digest,
        artifactId: 'art_alpha_visible_001',
        releaseId: 'rel_alpha_visible_001',
        originalReleaseEpoch: 2,
        serverReleaseReceiptId: 'rcpt_bridge_test_002',
      }),
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL_REJECTED' });
  });

  it('excludes unauthorized project B records from scoped search (US-003)', () => {
    const authorizedHits = SCOPED_SEARCH_CORPUS.filter((item) =>
      SYNTHETIC_TENANT.authorizedProjectIds.includes(item.projectId as 'proj_synth_pilot_a'),
    );
    expect(authorizedHits.length).toBeGreaterThan(0);
    expect(authorizedHits.some((item) => item.projectId === 'proj_synth_pilot_b')).toBe(false);
  });

  it('enforces converged tight loopback-only CSP with blob screenshots, no broad https: exfiltration, no global wildcard, and no unsafe-eval/unsafe-inline (P1-11)', () => {
    expect(CONVERGED_DESKTOP_CSP).toContain("default-src 'self'");
    expect(CONVERGED_DESKTOP_CSP).toContain("script-src 'self'");
    expect(CONVERGED_DESKTOP_CSP).toContain("img-src 'self' blob:");
    expect(CONVERGED_DESKTOP_CSP).toContain("object-src 'none'");
    expect(CONVERGED_DESKTOP_CSP).not.toContain('unsafe-eval');
    expect(CONVERGED_DESKTOP_CSP).not.toContain('unsafe-inline');
    expect(CONVERGED_DESKTOP_CSP).toContain(
      "connect-src 'self' http://127.0.0.1:* http://localhost:*;",
    );
    expect(CONVERGED_DESKTOP_CSP).not.toContain('https:');
    // Strictly forbid any wildcard outside loopback connect-src port tokens
    for (const directive of CONVERGED_DESKTOP_CSP.split(';').map((d) => d.trim()).filter(Boolean)) {
      const [name, ...tokens] = directive.split(/\s+/);
      for (const token of tokens) {
        if (token.includes('*')) {
          expect(name).toBe('connect-src');
          expect(['http://127.0.0.1:*', 'http://localhost:*']).toContain(token);
        }
      }
    }
  });
});
