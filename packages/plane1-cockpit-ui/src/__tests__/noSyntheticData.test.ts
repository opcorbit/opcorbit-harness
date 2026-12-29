import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BYOS_INTERNAL_SELF_USE_NOTICE } from '../constants';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function collectRuntimeSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectRuntimeSourceFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe('static safety audit — zero synthetic demo data, zero fake approvals, zero leaks', () => {
  const sourceFiles = collectRuntimeSourceFiles(SRC_ROOT);

  it('scans a non-empty set of runtime source files and verifies exact 54-char BYOS notice', () => {
    expect(sourceFiles.length).toBeGreaterThanOrEqual(15);
    expect(BYOS_INTERNAL_SELF_USE_NOTICE.length).toBe(54);
  });

  it('contains zero hardcoded synthetic demo datasets or fake approval receipt builders', () => {
    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'syntheticFixtures import/reference', regex: /\bsyntheticFixtures\b/i },
      { label: 'INITIAL_MESSAGES demo constant', regex: /\bINITIAL_MESSAGES\b/ },
      { label: 'INITIAL_INBOX_ITEMS demo constant', regex: /\bINITIAL_INBOX_ITEMS\b/ },
      { label: 'INITIAL_WORKBOARD_RUNS demo constant', regex: /\bINITIAL_WORKBOARD_RUNS\b/ },
      { label: 'SYNTHETIC_TENANT demo constant', regex: /\bSYNTHETIC_TENANT\b/ },
      { label: 'opp_alpha hardcoded fixture id', regex: /\bopp_alpha\b/i },
      { label: 'mockApproval helper', regex: /\bmockApproval\b/i },
      { label: 'fakeReceipt helper', regex: /\bfakeReceipt\b/i },
      { label: 'generateFakeReceipt helper', regex: /\bgenerateFakeReceipt\b/i },
      { label: 'client-side receipt fabrication with serverVerified: true', regex: /serverVerified\s*:\s*true/ },
      { label: 'Math.random used in UI runtime', regex: /\bMath\.random\s*\(/ },
      { label: 'crypto.randomUUID minting in UI runtime', regex: /\brandomUUID\s*\(/ },
    ];

    for (const filePath of sourceFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(SRC_ROOT, filePath);

      for (const { label, regex } of forbiddenPatterns) {
        if (label.includes('serverVerified: true') && rel === 'types.ts') {
          // Type definition `serverVerified: true;` in types.ts is a type contract, not an object literal
          continue;
        }
        expect(
          regex.test(content),
          `Forbidden pattern (${label}) found in ${rel}`,
        ).toBe(false);
      }
    }
  });

  it('contains zero personal paths, private IPs, or real credentials (Apache-2.0 public repo guardrail)', () => {
    const leakPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'macOS personal path', regex: /\/Users\/[A-Za-z0-9._-]+/ },
      { label: 'RFC1918 192.168 IP', regex: /\b192\.168\.\d{1,3}\.\d{1,3}\b/ },
      { label: 'Tailscale/CGNAT 100.x IP', regex: /\b100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
      { label: 'Private key block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    ];

    for (const filePath of sourceFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(SRC_ROOT, filePath);
      for (const { label, regex } of leakPatterns) {
        expect(
          regex.test(content),
          `Leak pattern (${label}) found in ${rel}`,
        ).toBe(false);
      }
    }
  });
});
