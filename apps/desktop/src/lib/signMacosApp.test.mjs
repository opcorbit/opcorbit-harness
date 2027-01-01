import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  E14_AD_HOC_STATUS,
  E14_SINGLE_CERT_STATUS,
  EXPECTED_MAIN_APP_ENTITLEMENTS,
  EXPECTED_NODE24_SIDECAR_ENTITLEMENTS,
  MAIN_APP_ENTITLEMENTS_PATH,
  MAIN_APP_FORBIDDEN_ENTITLEMENTS,
  NODE24_SIDECAR_ENTITLEMENTS_PATH,
  NODE24_SIDECAR_FORBIDDEN_ENTITLEMENTS,
  NODE24_SIDECAR_REQUIRED_ENTITLEMENTS,
  buildInsideOutSigningPlan,
  executeSigningPlan,
  parsePlistXmlFallback,
  validateEntitlementsFiles,
} from '../../scripts/sign-macos-app.mjs';

const SIGN_SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../scripts/sign-macos-app.mjs',
);

/** Builds a valid 32-byte 64-bit Mach-O MH_EXECUTE header (little-endian ARM64/x86_64). */
function createValidMachO64ExecFixture() {
  const buf = Buffer.alloc(64, 0);
  buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  buf.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  buf.writeUInt32LE(0x00000000, 8); // CPU_SUBTYPE_ARM64_ALL
  buf.writeUInt32LE(2, 12); // MH_EXECUTE
  return buf;
}

describe('D0-4: Parameterized macOS inside-out signing & minimal entitlements (ADR-1 / T3 / P1-07 & P1-08)', () => {
  it('validates exact parsed dictionaries for main-app.entitlements.plist (zero JIT) and node24-sidecar.entitlements.plist (allow-jit ONLY)', () => {
    const result = validateEntitlementsFiles();
    expect(result.mainEntitlements).toEqual(EXPECTED_MAIN_APP_ENTITLEMENTS);
    expect(result.mainEntitlements).toEqual({
      'com.apple.security.network.client': true,
      'com.apple.security.device.audio-input': true,
    });
    expect([...MAIN_APP_FORBIDDEN_ENTITLEMENTS].sort()).toEqual([
      'com.apple.security.cs.allow-jit',
      'com.apple.security.cs.allow-unsigned-executable-memory',
      'com.apple.security.cs.disable-library-validation',
    ]);
    expect(result.sidecarEntitlements).toEqual(EXPECTED_NODE24_SIDECAR_ENTITLEMENTS);

    for (const forbidden of MAIN_APP_FORBIDDEN_ENTITLEMENTS) {
      expect(result.mainKeys).not.toContain(forbidden);
    }
    for (const required of NODE24_SIDECAR_REQUIRED_ENTITLEMENTS) {
      expect(result.sidecarKeys).toContain(required);
    }
    for (const forbidden of NODE24_SIDECAR_FORBIDDEN_ENTITLEMENTS) {
      expect(result.sidecarKeys).not.toContain(forbidden);
    }
  });

  it('orders nested Contents/Frameworks/Test.framework/Versions/A/Helpers/node24 strictly BEFORE Test.framework, main .app, and verify (P1-07)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-sign-nested-'));
    try {
      const appPath = path.join(tmpDir, 'OpcOrbit Desktop.app');
      const frameworkPath = path.join(appPath, 'Contents', 'Frameworks', 'Test.framework');
      const nestedNode24 = path.join(
        frameworkPath,
        'Versions',
        'A',
        'Helpers',
        'node24',
      );
      const nestedDylib = path.join(
        frameworkPath,
        'Versions',
        'A',
        'Libraries',
        'libinner.dylib',
      );
      const helperPath = path.join(appPath, 'Contents', 'Helpers', 'egress-helper');
      const mainBinPath = path.join(appPath, 'Contents', 'MacOS', 'opcorbit-desktop');
      const infoPlistPath = path.join(appPath, 'Contents', 'Info.plist');

      fs.mkdirSync(path.dirname(nestedNode24), { recursive: true });
      fs.mkdirSync(path.dirname(nestedDylib), { recursive: true });
      fs.mkdirSync(path.dirname(helperPath), { recursive: true });
      fs.mkdirSync(path.dirname(mainBinPath), { recursive: true });
      fs.writeFileSync(nestedNode24, createValidMachO64ExecFixture());
      fs.chmodSync(nestedNode24, 0o755);
      fs.writeFileSync(nestedDylib, 'dylib-stub');
      fs.writeFileSync(helperPath, 'helper-stub');
      fs.chmodSync(helperPath, 0o755);
      fs.writeFileSync(mainBinPath, createValidMachO64ExecFixture());
      fs.chmodSync(mainBinPath, 0o755);
      fs.writeFileSync(
        infoPlistPath,
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>opcorbit-desktop</string></dict></plist>',
      );

      for (const identity of ['-', 'Developer ID Application: Example Corp (TEAMID1234)']) {
        const plan = buildInsideOutSigningPlan({
          appPath,
          signingIdentity: identity,
          dryRun: true,
        });
        const targets = plan.steps.map((s) => s.target);
        const nodeIdx = targets.indexOf(nestedNode24);
        const dylibIdx = targets.indexOf(nestedDylib);
        const fwIdx = targets.indexOf(frameworkPath);
        const appSignIdx = plan.steps.findIndex((s) => s.stage === 'main_app_bundle');
        const verifyIdx = plan.steps.findIndex((s) => s.stage === 'verify_deep_strict');

        expect(nodeIdx).toBeGreaterThanOrEqual(0);
        expect(dylibIdx).toBeGreaterThanOrEqual(0);
        expect(fwIdx).toBeGreaterThan(nodeIdx);
        expect(fwIdx).toBeGreaterThan(dylibIdx);
        expect(appSignIdx).toBeGreaterThan(fwIdx);
        expect(verifyIdx).toBeGreaterThan(appSignIdx);

        // Node 24 sidecar gets node24-sidecar.entitlements.plist; main app gets main-app.entitlements.plist
        expect(plan.steps[nodeIdx]?.entitlements).toBe(NODE24_SIDECAR_ENTITLEMENTS_PATH);
        expect(plan.steps[appSignIdx]?.entitlements).toBe(MAIN_APP_ENTITLEMENTS_PATH);

        if (identity === '-') {
          expect(plan.e14Status).toBe(E14_AD_HOC_STATUS);
          expect(plan.steps[nodeIdx]?.args).toEqual([
            '--force',
            '--sign',
            '-',
            '--entitlements',
            NODE24_SIDECAR_ENTITLEMENTS_PATH,
            nestedNode24,
          ]);
        } else {
          expect(plan.steps[nodeIdx]?.args).toEqual([
            '--force',
            '--options',
            'runtime',
            '--timestamp',
            '--sign',
            identity,
            '--entitlements',
            NODE24_SIDECAR_ENTITLEMENTS_PATH,
            nestedNode24,
          ]);
          expect(plan.steps[appSignIdx]?.args).toEqual([
            '--force',
            '--options',
            'runtime',
            '--timestamp',
            '--sign',
            identity,
            '--entitlements',
            MAIN_APP_ENTITLEMENTS_PATH,
            appPath,
          ]);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ignores non-binary Resources/node24-sidecar.entitlements.plist, rejects unknown fallback XML plist value types, and returns CLI non-zero exit code when live signing fails (P1-07 / Bugbot #5108749412 & #5108749418)', () => {
    // 1. Bugbot #5108749418: fallback XML parser rejects integer/array/dict/data/date value types
    const validXml =
      '<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>';
    expect(parsePlistXmlFallback(validXml)).toEqual({
      'com.apple.security.cs.allow-jit': true,
    });
    for (const badVal of [
      '<integer>1</integer>',
      '<array><string>x</string></array>',
      '<dict><key>k</key><true/></dict>',
      '<data>AAAA</data>',
      '<date>2026-01-01T00:00:00Z</date>',
    ]) {
      const badXml = `<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>extra</key>${badVal}</dict></plist>`;
      expect(() => parsePlistXmlFallback(badXml, 'bad.plist')).toThrow(/Unsupported plist value type/);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-sign-empty-sidecar-'));
    try {
      const appPath = path.join(tmpDir, 'OpcOrbit Desktop.app');
      fs.mkdirSync(path.join(appPath, 'Contents', 'MacOS'), { recursive: true });
      fs.mkdirSync(path.join(appPath, 'Contents', 'Resources'), { recursive: true });
      const mainBin = path.join(appPath, 'Contents', 'MacOS', 'opcorbit-desktop');
      fs.writeFileSync(mainBin, 'stub');
      fs.chmodSync(mainBin, 0o755);

      // P1-07: Planting a plist inside Contents/Resources, an executable 0755 text script, OR a 0644 4-byte Mach-O stub
      // MUST NOT be misclassified as a valid Node 24 Mach-O executable!
      fs.writeFileSync(
        path.join(appPath, 'Contents', 'Resources', 'node24-sidecar.entitlements.plist'),
        validXml,
      );
      const fakeTextScript = path.join(appPath, 'Contents', 'Helpers', 'node24');
      fs.mkdirSync(path.dirname(fakeTextScript), { recursive: true });
      fs.writeFileSync(fakeTextScript, '#!/bin/sh\necho fake-node\n');
      fs.chmodSync(fakeTextScript, 0o755);

      const fakeTruncatedMachO = path.join(appPath, 'Contents', 'MacOS', 'node');
      fs.writeFileSync(fakeTruncatedMachO, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
      fs.chmodSync(fakeTruncatedMachO, 0o644);

      // P1-E: 0755 28-byte fake Fat32 Mach-O header with 1 all-zero arch entry (offset=0, size=0) MUST be rejected!
      const fakeZeroSliceFat = path.join(appPath, 'Contents', 'MacOS', 'node24-sidecar');
      const zeroFatBuf = Buffer.alloc(28, 0);
      zeroFatBuf.writeUInt32BE(0xcafebabe, 0); // FAT_MAGIC
      zeroFatBuf.writeUInt32BE(1, 4); // nfat_arch = 1 (all-zero arch entry)
      fs.writeFileSync(fakeZeroSliceFat, zeroFatBuf);
      fs.chmodSync(fakeZeroSliceFat, 0o755);

      // P1-E: 0755 Fat32 header pointing to non-Mach-O payload bytes MUST also be rejected!
      const fakeBadPayloadFat = path.join(appPath, 'Contents', 'Helpers', 'node-sidecar');
      const badPayloadFatBuf = Buffer.alloc(64, 0);
      badPayloadFatBuf.writeUInt32BE(0xcafebabe, 0);
      badPayloadFatBuf.writeUInt32BE(1, 4);
      badPayloadFatBuf.writeUInt32BE(28, 8 + 8); // offset = 28
      badPayloadFatBuf.writeUInt32BE(36, 8 + 12); // size = 36 (all zeros -> NOT MH_EXECUTE!)
      fs.writeFileSync(fakeBadPayloadFat, badPayloadFatBuf);
      fs.chmodSync(fakeBadPayloadFat, 0o755);

      const certId = 'Developer ID Application: Example Corp (TEAMID1234)';
      const missingSidecarPlan = buildInsideOutSigningPlan({
        appPath,
        signingIdentity: certId,
        dryRun: false,
      });
      expect(missingSidecarPlan.nodeSidecarCount).toBe(0);

      // Remove fake text script & stub before checking real Mach-O binary below
      fs.rmSync(fakeTextScript);
      fs.rmSync(fakeTruncatedMachO);
      fs.rmSync(fakeZeroSliceFat);
      fs.rmSync(fakeBadPayloadFat);

      const execMock = vi.fn(() => ({ status: 0 }));
      if (process.platform === 'darwin') {
        const resMissing = executeSigningPlan(missingSidecarPlan, { execImpl: execMock });
        expect(resMissing.verified).toBe(false);
        expect(resMissing.codesignVerified).toBe(false);
        expect(resMissing.failureCode).toBe('MISSING_NODE24_SIDECAR');
        expect(execMock).not.toHaveBeenCalled();

        // Bugbot #5108749412 / R2-P2-05: CLI live run on bundle without Node 24 sidecar MUST exit non-zero!
        const cliRes = spawnSync(process.execPath, [SIGN_SCRIPT_PATH, '--app', appPath, '--json'], {
          encoding: 'utf8',
          env: { ...process.env, SIGNING_IDENTITY: '-' },
        });
        expect(cliRes.status).toBe(1);
        const parsedCli = JSON.parse(cliRes.stdout);
        expect(parsedCli.failureCode).toBe('MISSING_NODE24_SIDECAR');
        expect(parsedCli.verified).toBe(false);

        // Positive control for P1-E: Valid Universal Fat32 Mach-O binary containing a real 64-bit MH_EXECUTE slice!
        const validFatPath = path.join(appPath, 'Contents', 'Helpers', 'node24');
        fs.mkdirSync(path.dirname(validFatPath), { recursive: true });
        const thinExec = createValidMachO64ExecFixture();
        const validFatBuf = Buffer.alloc(64 + thinExec.length, 0);
        validFatBuf.writeUInt32BE(0xcafebabe, 0);
        validFatBuf.writeUInt32BE(1, 4);
        validFatBuf.writeUInt32BE(0x0100000c, 8); // CPU_TYPE_ARM64
        validFatBuf.writeUInt32BE(0, 12);
        validFatBuf.writeUInt32BE(64, 16); // offset = 64 (>= headerEnd 28)
        validFatBuf.writeUInt32BE(thinExec.length, 20); // size = 64
        thinExec.copy(validFatBuf, 64);
        fs.writeFileSync(validFatPath, validFatBuf);
        fs.chmodSync(validFatPath, 0o755);

        const certPlan = buildInsideOutSigningPlan({
          appPath,
          signingIdentity: certId,
          dryRun: false,
        });
        expect(certPlan.nodeSidecarCount).toBe(1);
        const resCert = executeSigningPlan(certPlan, { execImpl: execMock });
        expect(resCert.codesignVerified).toBe(true);
        expect(resCert.e14Status).toBe(E14_SINGLE_CERT_STATUS);
        expect(resCert.e14Status).not.toBe('SIGNED_AND_VERIFIED_WITH_CERT');

        // Ad-hoc live run keeps E14 = SKIPPED / PENDING_CERT
        const adHocPlan = buildInsideOutSigningPlan({
          appPath,
          signingIdentity: '-',
          dryRun: false,
        });
        const resAdHoc = executeSigningPlan(adHocPlan, { execImpl: execMock });
        expect(resAdHoc.codesignVerified).toBe(true);
        expect(resAdHoc.e14Status).toBe(E14_AD_HOC_STATUS);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
