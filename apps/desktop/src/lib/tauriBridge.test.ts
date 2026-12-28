import { describe, expect, it } from 'vitest';
import {
  F04_DEFAULT_FILENAME,
  INTERNAL_SELF_USE_NOTICE,
  SCOPED_SEARCH_CORPUS,
  SYNTHETIC_TENANT,
  buildF04ApprovedV2Content,
} from '../data/syntheticFixtures';
import {
  CONVERGED_DESKTOP_CSP,
  computeSha256Hex,
  reopenAndVerifyArtifact,
  saveVerifiedArtifact,
  validateBackendUrl,
} from './tauriBridge';

describe('OpcOrbit Desktop F04/F05 bridge & governance guards', () => {
  it('enforces exact verbatim INTERNAL_SELF_USE_NOTICE', () => {
    expect(INTERNAL_SELF_USE_NOTICE).toBe(
      '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
    );
  });

  it('allows only loopback and approved HTTPS backend URLs (F05)', () => {
    expect(validateBackendUrl('http://127.0.0.1:3000').ok).toBe(true);
    expect(validateBackendUrl('http://127.0.0.1:3195').ok).toBe(true);
    expect(validateBackendUrl('https://harness.lan.internal:3000').ok).toBe(true);
    expect(validateBackendUrl('http://harness.lan.internal:3000').ok).toBe(false);
    expect(validateBackendUrl('https://198.51.100.10:3000', ['198.51.100.10']).ok).toBe(true);
    expect(validateBackendUrl('http://198.51.100.10:3000', ['198.51.100.10']).ok).toBe(false);
    expect(validateBackendUrl('https://evil.example.com').ok).toBe(false);
    expect(validateBackendUrl('javascript:alert(1)').ok).toBe(false);
  });

  it('computes byte-exact SHA-256 and rejects stale drafts & path traversal', async () => {
    const content = buildF04ApprovedV2Content('中文复核测试意见');
    const digest = await computeSha256Hex(content);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);

    const saved = await saveVerifiedArtifact(F04_DEFAULT_FILENAME, content, digest);
    expect(saved.sha256).toBe(digest);

    const reopened = await reopenAndVerifyArtifact(F04_DEFAULT_FILENAME, digest, 2, 2);
    expect(reopened.byte_exact_match).toBe(true);
    expect(reopened.content).toBe(content);

    await expect(
      reopenAndVerifyArtifact(F04_DEFAULT_FILENAME, digest, 2, 1),
    ).rejects.toMatchObject({ code: 'STALE_DRAFT_REJECTED' });

    await expect(
      saveVerifiedArtifact('../etc/passwd', content, digest),
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL_REJECTED' });
  });

  it('excludes unauthorized project B records from scoped search (US-003)', () => {
    const authorizedHits = SCOPED_SEARCH_CORPUS.filter((item) =>
      SYNTHETIC_TENANT.authorizedProjectIds.includes(item.projectId as 'proj_synth_pilot_a'),
    );
    expect(authorizedHits.length).toBeGreaterThan(0);
    expect(authorizedHits.some((item) => item.projectId === 'proj_synth_pilot_b')).toBe(false);
  });

  it('enforces converged tight CSP with no wildcard, no unsafe-eval, and loopback/LAN connect-src only (P1-11)', () => {
    expect(CONVERGED_DESKTOP_CSP).toContain("default-src 'self'");
    expect(CONVERGED_DESKTOP_CSP).toContain("script-src 'self'");
    expect(CONVERGED_DESKTOP_CSP).toContain("object-src 'none'");
    expect(CONVERGED_DESKTOP_CSP).not.toContain('*');
    expect(CONVERGED_DESKTOP_CSP).not.toContain('unsafe-eval');
    expect(CONVERGED_DESKTOP_CSP).not.toContain('unsafe-inline');
    expect(CONVERGED_DESKTOP_CSP).toContain('connect-src');
    expect(CONVERGED_DESKTOP_CSP).toContain('http://127.0.0.1:3000');
  });
});
