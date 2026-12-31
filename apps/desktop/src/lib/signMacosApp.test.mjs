import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  E14_AD_HOC_STATUS,
  MAIN_APP_ENTITLEMENTS_PATH,
  MAIN_APP_FORBIDDEN_ENTITLEMENTS,
  NODE24_SIDECAR_ENTITLEMENTS_PATH,
  NODE24_SIDECAR_FORBIDDEN_ENTITLEMENTS,
  NODE24_SIDECAR_REQUIRED_ENTITLEMENTS,
  buildInsideOutSigningPlan,
  executeSigningPlan,
  validateEntitlementsFiles,
} from '../../scripts/sign-macos-app.mjs';

describe('D0-4: Parameterized macOS inside-out signing & dual entitlements (ADR-1 / T3)', () => {
  it('validates main-app.entitlements.plist (zero JIT) and node24-sidecar.entitlements.plist (minimal V8 JIT)', () => {
    const result = validateEntitlementsFiles();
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

  it('builds strict inside-out order in $0 ad-hoc mode and honestly reports E14 = SKIPPED / PENDING_CERT', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-sign-test-'));
    try {
      const appPath = path.join(tmpDir, 'OpcOrbit Desktop.app');
      const dylibPath = path.join(appPath, 'Contents', 'Frameworks', 'Sub.framework', 'libinner.dylib');
      const frameworkPath = path.join(appPath, 'Contents', 'Frameworks', 'Sub.framework');
      const nodeSidecarPath = path.join(appPath, 'Contents', 'Resources', 'sidecar', 'node');
      const helperPath = path.join(appPath, 'Contents', 'Helpers', 'egress-helper');
      const mainBinPath = path.join(appPath, 'Contents', 'MacOS', 'opcorbit-desktop');
      const infoPlistPath = path.join(appPath, 'Contents', 'Info.plist');

      fs.mkdirSync(path.dirname(dylibPath), { recursive: true });
      fs.mkdirSync(path.dirname(nodeSidecarPath), { recursive: true });
      fs.mkdirSync(path.dirname(helperPath), { recursive: true });
      fs.mkdirSync(path.dirname(mainBinPath), { recursive: true });
      fs.writeFileSync(dylibPath, 'dylib-stub');
      fs.writeFileSync(nodeSidecarPath, 'node-sidecar-stub');
      fs.writeFileSync(helperPath, 'helper-stub');
      fs.writeFileSync(mainBinPath, 'main-bin-stub');
      fs.writeFileSync(
        infoPlistPath,
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>opcorbit-desktop</string></dict></plist>',
      );

      const adHocPlan = buildInsideOutSigningPlan({
        appPath,
        signingIdentity: '-',
        dryRun: true,
      });

      expect(adHocPlan.isAdHoc).toBe(true);
      expect(adHocPlan.mode).toBe('ad_hoc_zero_cost');
      expect(adHocPlan.e14Status).toBe(E14_AD_HOC_STATUS);
      expect(adHocPlan.e14Status).toBe('SKIPPED / PENDING_CERT');

      // Verify exact inside-out stage order:
      // libinner.dylib -> Sub.framework -> node24 sidecar -> helper -> main .app -> codesign --verify
      expect(adHocPlan.steps.map((s) => s.target)).toEqual([
        dylibPath,
        frameworkPath,
        nodeSidecarPath,
        helperPath,
        appPath,
        appPath,
      ]);
      expect(adHocPlan.steps.map((s) => s.stage)).toEqual([
        '1_nested_libraries_and_frameworks',
        '1_nested_libraries_and_frameworks',
        '2_node24_sidecar_jit',
        '3_helper_binaries',
        '4_main_app_bundle',
        '5_verify_deep_strict',
      ]);

      // Ad-hoc uses --force --sign - (NO --options runtime / --timestamp)
      const sidecarStep = adHocPlan.steps[2];
      expect(sidecarStep.entitlements).toBe(NODE24_SIDECAR_ENTITLEMENTS_PATH);
      expect(sidecarStep.args).toEqual([
        '--force',
        '--sign',
        '-',
        '--entitlements',
        NODE24_SIDECAR_ENTITLEMENTS_PATH,
        nodeSidecarPath,
      ]);

      const mainStep = adHocPlan.steps[4];
      expect(mainStep.entitlements).toBe(MAIN_APP_ENTITLEMENTS_PATH);
      expect(mainStep.args).toEqual([
        '--force',
        '--sign',
        '-',
        '--entitlements',
        MAIN_APP_ENTITLEMENTS_PATH,
        appPath,
      ]);

      const verifyStep = adHocPlan.steps[5];
      expect(verifyStep.args).toEqual([
        '--verify',
        '--deep',
        '--strict',
        '--verbose=2',
        appPath,
      ]);

      // Even if execution runs in ad-hoc mode, E14 MUST remain SKIPPED / PENDING_CERT!
      const execMock = vi.fn(() => ({ status: 0 }));
      const liveAdHocPlan = buildInsideOutSigningPlan({
        appPath,
        signingIdentity: '-',
        dryRun: false,
      });
      if (process.platform === 'darwin') {
        const executed = executeSigningPlan(liveAdHocPlan, { execImpl: execMock });
        expect(executed.verified).toBe(true);
        expect(executed.e14Status).toBe('SKIPPED / PENDING_CERT');
        expect(execMock).toHaveBeenCalledTimes(6);
      }

      // Switching SIGNING_IDENTITY to official Developer ID automatically adds --options runtime --timestamp
      const certId = 'Developer ID Application: Example Corp (TEAMID1234)';
      const certPlan = buildInsideOutSigningPlan({
        appPath,
        signingIdentity: certId,
        dryRun: true,
      });
      expect(certPlan.isAdHoc).toBe(false);
      expect(certPlan.mode).toBe('apple_certificate_hardened_runtime');
      expect(certPlan.steps[2].args).toEqual([
        '--force',
        '--options',
        'runtime',
        '--timestamp',
        '--sign',
        certId,
        '--entitlements',
        NODE24_SIDECAR_ENTITLEMENTS_PATH,
        nodeSidecarPath,
      ]);
      expect(certPlan.steps[4].args).toEqual([
        '--force',
        '--options',
        'runtime',
        '--timestamp',
        '--sign',
        certId,
        '--entitlements',
        MAIN_APP_ENTITLEMENTS_PATH,
        appPath,
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
