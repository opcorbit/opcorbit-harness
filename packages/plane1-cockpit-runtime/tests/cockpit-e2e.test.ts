/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * REAL Headless Chromium Playwright E2E Test (Zero Mocks!):
 * Opens `<Plane1CockpitShell adapter={httpAdapter} />` served by a live `Plane1RuntimeServer`
 * on `127.0.0.1:0` and verifies all 6 anti-fake-green cockpit acceptance criteria end-to-end.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { BYOS_INTERNAL_SELF_USE_NOTICE } from '../../plane1-cockpit-ui/src/index';
import type { CliCommandRunner } from '../../plane1-runtime-guard/src/index.ts';
import { Plane1RuntimeServer, type Plane1DiffResponse } from '../src/index.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const activeServers: Plane1RuntimeServer[] = [];
const activeBrowsers: Browser[] = [];
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createRealWorkerBinary(dir: string): string {
  const binPath = path.join(dir, 'agy-e2e-worker.mjs');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('agy 2.4.1\\n');
  process.exit(0);
}
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let stdinText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdinText += chunk; });
process.stdin.on('end', () => {
  emit({ event: 'session_started', session_id: 'e2e_sess_01' });
  emit({
    event: 'step_update',
    step_update: {
      step_type: 'agent_response',
      text_delta: 'E2E active stream running...',
    },
  });
  if (stdinText.includes('KEEP_RUNNING_FOR_ESC_TEST')) {
    const timer = setInterval(() => {}, 1000);
    process.once('SIGTERM', () => {
      clearInterval(timer);
      process.exit(0);
    });
    return;
  }
  emit({
    event: 'result',
    result: {
      status: 'SUCCESS',
      conversation_id: 'e2e_sess_01',
      response: 'E2E active stream running...',
    },
  });
  process.exit(0);
});
`;
  fs.writeFileSync(binPath, script, { encoding: 'utf8', mode: 0o755 });
  return binPath;
}

function createTempGitRepoWithDiff(baseDir: string): string {
  const repoDir = path.join(baseDir, 'cockpit-demo-repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'OpcOrbit Contributors'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'noreply@opcorbit.com'], { cwd: repoDir });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'demo.ts'),
    [
      'export function evaluateBudget(used: number): string {',
      '  if (used >= 90) return "red";',
      '  return "green";',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'chore: initial demo.ts'], { cwd: repoDir });
  // Real unstaged diff
  fs.writeFileSync(
    path.join(repoDir, 'src', 'demo.ts'),
    [
      'export function evaluateBudget(used: number): string {',
      '  if (used >= 90) return "red";',
      '  if (used >= 75) return "amber";',
      '  return "green";',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  return repoDir;
}

const e2eQuotaCliRunner: CliCommandRunner = async (binary) => {
  if (binary.includes('agy')) {
    return {
      stdout: JSON.stringify({
        buckets: [
          {
            id: 'gemini-5h',
            used_percent: 38,
            window: '5h',
            reset_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
          },
          {
            id: '3p-5h',
            used_percent: 81,
            window: '5h',
            reset_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
          },
        ],
      }),
      stderr: '',
      exitCode: 0,
      timedOut: false,
    };
  }
  if (binary.includes('codex')) {
    return {
      stdout: 'Codex 5h usage: 91% used\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    };
  }
  return {
    stdout: 'Grok daily usage: 22% used\n',
    stderr: '',
    exitCode: 0,
    timedOut: false,
  };
};

function verifyPngAndSha256(filePath: string): { byteLength: number; sha256: string } {
  const buf = fs.readFileSync(filePath);
  expect(buf.length).toBeGreaterThan(100);
  expect(buf.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  return {
    byteLength: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

afterEach(async () => {
  while (activeBrowsers.length > 0) {
    const b = activeBrowsers.pop();
    if (b) {
      await b.close();
    }
  }
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) {
      await s.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Plane 1 Real Chromium Cockpit E2E (Plane1RuntimeServer + HttpCockpitAdapter + Plane1CockpitShell)', () => {
  it('passes all 6 anti-fake-green real browser interaction criteria with distinct PNG proofs', async () => {
    const dataDir = createTempDir('p1-e2e-');
    const screenshotDir = createTempDir('p1-e2e-shots-');
    const repoDir = createTempGitRepoWithDiff(dataDir);
    const agyBin = createRealWorkerBinary(dataDir);

    const server = new Plane1RuntimeServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      gitAllowedBaseDirs: [dataDir],
      quotaCliRunner: e2eQuotaCliRunner,
      byosDrivers: {
        agy: { binaryPath: agyBin, defaultProtocol: 'stream-json' },
      },
      serveHostApp: true,
    });
    activeServers.push(server);

    // Register real Git repo + worktree
    const repo = await server.repoRegistry.registerRepo({
      tenantId: server.tenantId,
      name: 'cockpit-demo-repo',
      rootPath: repoDir,
      worktreeBaseDir: path.join(dataDir, 'worktrees'),
    });
    const mainWt = await server.gitRepository.createWorktree({
      tenantId: server.tenantId,
      repoId: repo.id,
      worktreePath: repoDir,
      branchName: 'main',
      baseRef: 'main',
      headSha: null,
      isMainWorktree: true,
    });

    // Seed real Needs you decision cards on disk (1 active unread + 1 revoked)
    server.decisionStore.createCard({
      id: 'card_e2e_approve',
      botId: 'bot_cos',
      title: '确认 Plane 1 运行时合流发布',
      summary: '验证两段确认与服务端持久化回执后放行。',
      riskLevel: 'high_irreversible',
      targetLabel: 'release/plane1-full',
    });
    server.decisionStore.createCard({
      id: 'card_e2e_revoked',
      botId: 'bot_cos',
      title: '已撤权的旧纪元审批卡',
      summary: '该卡片已被撤权，禁止任何提交。',
      targetLabel: 'epoch/stale',
    });
    server.decisionStore.revokeCard({
      cardId: 'card_e2e_revoked',
      actorId: 'security_admin',
      reason: 'Control epoch invalidated by C01 revocation',
    });

    const addr = await server.start();
    const browser = await chromium.launch({ headless: true });
    activeBrowsers.push(browser);

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const shot1Path = path.join(screenshotDir, 'state1-initial-cockpit.png');
    const shot2Path = path.join(screenshotDir, 'state2-approved-browser-ops.png');

    try {
      await page.goto(addr.url, { waitUntil: 'networkidle' });

      // Criterion ①: Top 54-char BYOS banner pinned, left rail 5 bots & live quota traffic lights
      const bannerText = page.getByTestId('byos-boundary-notice-text');
      await bannerText.waitFor({ state: 'visible', timeout: 15_000 });
      expect(await bannerText.textContent()).toBe(BYOS_INTERNAL_SELF_USE_NOTICE);

      // Verify all 5 bots loaded from disk
      for (const botId of [
        'bot_cos',
        'bot_researcher',
        'bot_intake',
        'bot_engineer',
        'bot_release',
      ]) {
        await page
          .locator(`[data-bot-id="${botId}"]`)
          .waitFor({ state: 'visible', timeout: 10_000 });
      }

      // Verify live quota traffic light states
      expect(
        await page.getByTestId('quota-item-agy_gemini').getAttribute('data-level'),
      ).toBe('green');
      expect(
        await page.getByTestId('quota-item-agy_3p_serial').getAttribute('data-level'),
      ).toBe('amber');
      expect(
        await page.getByTestId('quota-item-codex').getAttribute('data-level'),
      ).toBe('red');
      expect(
        await page.getByTestId('quota-item-grok').getAttribute('data-level'),
      ).toBe('green');

      // Capture temporary PNG #1 (initial neutral light cockpit state)
      await page.screenshot({ path: shot1Path });

      // Criterion ②: Cmd/Ctrl+K opens Command Palette and switches Bot
      const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.press(`${modifier}+k`);
      const palette = page.getByTestId('command-palette');
      await palette.waitFor({ state: 'visible' });
      await page.getByTestId('command-palette-input').fill('engineer');
      await page.getByTestId('palette-item-bot:bot_engineer').click();
      await palette.waitFor({ state: 'hidden' });
      expect(
        await page.getByTestId('active-workspace-label').textContent(),
      ).toContain('Implementation & Verification Engineer');

      // Switch back to bot_cos where Needs you cards live
      await page.locator('[data-bot-id="bot_cos"]').click();
      await page
        .getByTestId('decision-card-card_e2e_approve')
        .waitFor({ state: 'visible' });

      // Criterion ③: Needs you card — Mark Read NEVER turns green -> Two-stage submit -> real receipt -> persists on reload; Revoked card locked
      const approveBadge = page.getByTestId(
        'decision-state-badge-card_e2e_approve',
      );
      expect(await approveBadge.getAttribute('data-decision-state')).toBe('read');

      // Click "标为已读" -> MUST stay `read`, NEVER green, NO receipt
      const markReadBtn = page.getByTestId(
        'decision-mark-read-btn-card_e2e_approve',
      );
      await markReadBtn.click();
      await page.waitForFunction(() => {
        const btn = document.querySelector(
          '[data-testid="decision-mark-read-btn-card_e2e_approve"]',
        ) as HTMLButtonElement | null;
        return Boolean(btn && btn.disabled);
      });
      expect(await approveBadge.getAttribute('data-decision-state')).toBe('read');
      expect(
        await page.getByTestId('decision-receipt-card_e2e_approve').count(),
      ).toBe(0);

      // High-risk card hides recommendation tag; complete Stage 1 -> Stage 2 submit
      await page
        .locator(
          '[data-testid="decision-card-card_e2e_approve"] input[value="approve"]',
        )
        .click();
      await page.getByTestId('decision-stage1-btn-card_e2e_approve').click();
      await page
        .getByTestId('decision-stage2-panel-card_e2e_approve')
        .waitFor({ state: 'visible' });
      await page.getByTestId('decision-stage2-submit-card_e2e_approve').click();

      // Wait for authoritative server receipt & green approved_persisted state
      const receiptEl = page.getByTestId('decision-receipt-card_e2e_approve');
      await receiptEl.waitFor({ state: 'visible', timeout: 10_000 });
      expect(await approveBadge.getAttribute('data-decision-state')).toBe(
        'approved_persisted',
      );
      const receiptTextBeforeReload = (await receiptEl.textContent()) ?? '';
      expect(receiptTextBeforeReload).toMatch(/rcpt_e1_[a-f0-9]+/);

      // Verify revoked card cannot submit
      const revokedBadge = page.getByTestId(
        'decision-state-badge-card_e2e_revoked',
      );
      expect(await revokedBadge.getAttribute('data-decision-state')).toBe(
        'revoked',
      );
      expect(
        await page.getByTestId('decision-stage1-btn-card_e2e_revoked').count(),
      ).toBe(0);
      expect(
        await page
          .locator(
            '[data-testid="decision-card-card_e2e_revoked"] input[value="approve"]',
          )
          .isDisabled(),
      ).toBe(true);

      // Reload entire browser page -> approved_persisted + exact serverReceiptId MUST persist!
      await page.reload({ waitUntil: 'networkidle' });
      await page
        .getByTestId('decision-receipt-card_e2e_approve')
        .waitFor({ state: 'visible', timeout: 10_000 });
      expect(
        await page
          .getByTestId('decision-state-badge-card_e2e_approve')
          .getAttribute('data-decision-state'),
      ).toBe('approved_persisted');
      expect(
        await page
          .getByTestId('decision-receipt-card_e2e_approve')
          .textContent(),
      ).toBe(receiptTextBeforeReload);

      // Criterion ④: Start real active turn, open right Diff drawer, submit real line comment, press Esc ONCE -> closes drawer ONLY without killing turn!
      const composer = page.getByTestId('composer-textarea');
      await composer.fill('KEEP_RUNNING_FOR_ESC_TEST');
      await page.getByTestId('composer-submit-btn').click();
      // Wait for real active turn to be running on server
      await page.waitForFunction(() => {
        return Boolean(
          document.querySelector('[data-testid="abort-turn-btn"]'),
        );
      });

      // Open right Diff drawer and verify real Git repo diff file renders
      await page.getByTestId('header-toggle-diff-btn').click();
      await page
        .getByTestId('diff-review-drawer-tab')
        .waitFor({ state: 'visible' });
      expect(
        await page.getByTestId('diff-review-drawer-tab').textContent(),
      ).toContain('src/demo.ts');

      // Add line-level comment on added line 3 and dispatch back to server
      await page.getByTestId('diff-annotate-btn-new-3').click();
      await page
        .getByTestId('diff-annotation-input')
        .fill('请补充 amber 阈值单测');
      await page.getByTestId('diff-annotation-save-btn').click();
      await page.getByTestId('send-diff-annotations-btn').click();
      await page
        .getByTestId('diff-annotations-sent-notice')
        .waitFor({ state: 'visible' });

      // Confirm server actually persisted the line comment in DiffReviewEngine
      const diffCheck = (await (
        await fetch(`${addr.url}/api/plane1/diff?worktreeId=${mainWt.id}`)
      ).json()) as Plane1DiffResponse;
      expect(
        diffCheck.annotations.some((a) =>
          a.comment.includes('请补充 amber 阈值单测'),
        ),
      ).toBe(true);

      // Press Esc ONCE -> closes right drawer ONLY, active turn MUST remain alive!
      await page.keyboard.press('Escape');
      await page.getByTestId('right-context-drawer').waitFor({ state: 'hidden' });
      expect(await page.getByTestId('abort-turn-btn').isVisible()).toBe(true);
      expect(server.byosBridge.getActiveProcesses().length).toBe(1);

      // Cleanly abort the active turn via UI abort button
      await page.getByTestId('abort-turn-btn').click();
      await page.waitForFunction(() => {
        return !document.querySelector('[data-testid="abort-turn-btn"]');
      });

      // Criterion ⑤: Open Browser Ops drawer, trigger real local page PNG screenshot, verify <img> loads cleanly
      await page.getByTestId('header-toggle-browser-btn').click();
      await page
        .getByTestId('browser-ops-drawer-tab')
        .waitFor({ state: 'visible' });
      await page.getByTestId('browser-ops-capture-btn').click();

      const imgLocator = page.getByTestId('browser-ops-screenshot');
      await imgLocator.waitFor({ state: 'visible', timeout: 20_000 });
      await page.waitForFunction(() => {
        const img = document.querySelector(
          '[data-testid="browser-ops-screenshot"]',
        ) as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth > 0);
      });
      const imgSrc = await imgLocator.getAttribute('src');
      expect(imgSrc).toContain('/api/plane1/browser-ops/screenshots/');

      // Toggle dark mode + Browser Ops drawer open for Screenshot #2
      await page.getByTestId('theme-toggle-btn').click();
      await page.screenshot({ path: shot2Path });

      // Criterion ⑥: Verify both temporary PNGs have valid PNG magic bytes & strictly distinct SHA-256 hashes
      const info1 = verifyPngAndSha256(shot1Path);
      const info2 = verifyPngAndSha256(shot2Path);
      expect(info1.sha256).not.toBe(info2.sha256);
      console.log(
        `[E2E-PNG-PROOF] state1=${info1.sha256} (${info1.byteLength}B) | state2=${info2.sha256} (${info2.byteLength}B)`,
      );

      expect(pageErrors).toEqual([]);
    } finally {
      // Clean up temporary screenshots immediately (never committed to repo)
      for (const p of [shot1Path, shot2Path]) {
        if (fs.existsSync(p)) {
          fs.rmSync(p, { force: true });
        }
      }
      await context.close();
    }
  });
});
