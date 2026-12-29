/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright';
import { BrowserOpsEventEmitter } from './events.ts';
import {
  BrowserActionGuard,
  computeInputValueSha256,
  type CaptchaPageProbeInput,
} from './guard.ts';
import {
  type ActionTraceEntry,
  type BrowserOpsEngineOptions,
  type BrowserPrimitiveName,
  type CaptchaHumanTakeoverResult,
  type ClickInput,
  ClickInputSchema,
  type ClickResult,
  type CloseSessionInput,
  CloseSessionInputSchema,
  type CloseSessionResult,
  type ConsoleErrorEntry,
  type ElementSemantics,
  type FillInput,
  FillInputSchema,
  type FillResult,
  type NetworkFailureEntry,
  type OpenUrlInput,
  OpenUrlInputSchema,
  type OpenUrlResult,
  type PolicyBlockedResult,
  type PreviewStateInput,
  PreviewStateInputSchema,
  type PreviewStateResult,
  REDACTED_VALUE,
  type ScreenshotArtifact,
  type ScreenshotFullPageInput,
  ScreenshotFullPageInputSchema,
  type ScreenshotResult,
  type ScreenshotViewportInput,
  ScreenshotViewportInputSchema,
  type SnapshotElement,
  type SnapshotInput,
  SnapshotInputSchema,
  type SnapshotResult,
  type TypeInput,
  TypeInputSchema,
  type TypeResult,
  type WaitForInput,
  WaitForInputSchema,
  type WaitForResult,
} from './types.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_INLINE_PREVIEW_BYTES = 512 * 1024;
const MAX_CONSOLE_ERRORS_STORED = 100;
const MAX_NETWORK_FAILURES_STORED = 100;
const MAX_TRACE_ENTRIES_STORED = 200;

interface ManagedSession {
  sessionId: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  ownsBrowser: boolean;
  artifactDir: string;
  screenshotSeq: number;
  viewport: { width: number; height: number };
  status: 'active' | 'waiting_human_confirmation' | 'paused_captcha' | 'closed';
  latestScreenshot: ScreenshotArtifact | null;
  consoleErrors: ConsoleErrorEntry[];
  networkFailures: NetworkFailureEntry[];
  actionTrace: ActionTraceEntry[];
  pendingHumanConfirmation: {
    targetUrl: string;
    selector: string;
    reason: string;
    requestedAt: string;
  } | null;
  captchaPaused: boolean;
  updatedAt: string;
}

function makeTraceId(): string {
  return `trc_${crypto.randomUUID().replace(/-/g, '')}`;
}

function sanitizeFileSegment(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'capture';
}

function parsePngDimensions(buffer: Buffer): { width: number; height: number } {
  if (buffer.byteLength < 24 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Captured screenshot buffer is not a valid PNG binary');
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return { width, height };
}

export class BrowserOpsEngine {
  readonly guard: BrowserActionGuard;
  readonly events: BrowserOpsEventEmitter;

  private readonly sessions = new Map<string, ManagedSession>();
  private readonly artifactRootDir: string;
  private readonly defaultViewport: { width: number; height: number };
  private readonly headless: boolean;
  private readonly launchArgs: string[];
  private readonly executablePath?: string;
  private readonly cdpEndpointUrl?: string;
  private readonly locale: string;
  private readonly timezoneId: string;
  private readonly maxInlinePreviewBytes: number;
  private readonly defaultTimeoutMs: number;

  constructor(
    options: BrowserOpsEngineOptions = {},
    events?: BrowserOpsEventEmitter,
  ) {
    this.guard = new BrowserActionGuard(options.policy);
    this.events = events ?? new BrowserOpsEventEmitter();
    this.artifactRootDir =
      options.artifactDir ?? path.join(os.tmpdir(), 'opcorbit-browser-ops');
    this.defaultViewport = options.viewport ?? DEFAULT_VIEWPORT;
    this.headless = options.headless ?? true;
    this.launchArgs = options.launchArgs ?? [];
    this.executablePath = options.executablePath;
    this.cdpEndpointUrl = options.cdpEndpointUrl;
    this.locale = options.locale ?? 'zh-CN';
    this.timezoneId = options.timezoneId ?? 'Asia/Shanghai';
    this.maxInlinePreviewBytes =
      options.maxInlinePreviewBytes ?? DEFAULT_MAX_INLINE_PREVIEW_BYTES;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  listActiveSessionIds(): string[] {
    return [...this.sessions.keys()];
  }

  async closeAllSessions(options: { purgeArtifacts?: boolean } = {}): Promise<void> {
    const ids = [...this.sessions.keys()];
    for (const sessionId of ids) {
      await this.closeSession({
        sessionId,
        purgeArtifacts: options.purgeArtifacts,
      });
    }
  }

  private async ensureSession(sessionId: string): Promise<ManagedSession> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.status !== 'closed') {
      return existing;
    }

    const sessionArtifactDir = path.join(
      this.artifactRootDir,
      sanitizeFileSegment(sessionId),
    );
    await fs.mkdir(sessionArtifactDir, { recursive: true });

    let browser: Browser;
    let ownsBrowser = true;
    if (this.cdpEndpointUrl) {
      browser = await chromium.connectOverCDP(this.cdpEndpointUrl);
      ownsBrowser = false;
    } else {
      browser = await chromium.launch({
        headless: this.headless,
        executablePath: this.executablePath,
        args: ['--no-first-run', '--disable-gpu', ...this.launchArgs],
      });
    }

    const context = await browser.newContext({
      viewport: this.defaultViewport,
      locale: this.locale,
      timezoneId: this.timezoneId,
    });

    // Enforce URL policy at the network/navigation boundary so blocked hosts or redirects cannot load.
    await context.route('**/*', async (route: Route) => {
      const req = route.request();
      const reqUrl = req.url();
      if (reqUrl === 'about:blank') {
        await route.continue();
        return;
      }
      const decision = await this.guard.validateUrlWithDns(reqUrl);
      if (!decision.allowed) {
        await route.abort('blockedbyclient');
        return;
      }
      await route.continue();
    });

    const page = await context.newPage();

    const session: ManagedSession = {
      sessionId,
      browser,
      context,
      page,
      ownsBrowser,
      artifactDir: sessionArtifactDir,
      screenshotSeq: 0,
      viewport: { ...this.defaultViewport },
      status: 'active',
      latestScreenshot: null,
      consoleErrors: [],
      networkFailures: [],
      actionTrace: [],
      pendingHumanConfirmation: null,
      captchaPaused: false,
      updatedAt: new Date().toISOString(),
    };

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const loc = msg.location();
        const entry: ConsoleErrorEntry = {
          timestamp: new Date().toISOString(),
          type: 'console.error',
          message: msg.text().slice(0, 500),
          location: loc.url ? `${loc.url}:${loc.lineNumber}` : null,
        };
        session.consoleErrors.push(entry);
        if (session.consoleErrors.length > MAX_CONSOLE_ERRORS_STORED) {
          session.consoleErrors.shift();
        }
        session.updatedAt = entry.timestamp;
        this.events.publish({
          sessionId,
          type: 'console_error',
          url: page.url(),
          payload: { ...entry },
        });
      }
    });

    page.on('pageerror', (err) => {
      const entry: ConsoleErrorEntry = {
        timestamp: new Date().toISOString(),
        type: 'pageerror',
        message: err.message.slice(0, 500),
        location: null,
      };
      session.consoleErrors.push(entry);
      if (session.consoleErrors.length > MAX_CONSOLE_ERRORS_STORED) {
        session.consoleErrors.shift();
      }
      session.updatedAt = entry.timestamp;
      this.events.publish({
        sessionId,
        type: 'console_error',
        url: page.url(),
        payload: { ...entry },
      });
    });

    page.on('requestfailed', (req) => {
      const entry: NetworkFailureEntry = {
        timestamp: new Date().toISOString(),
        url: req.url().slice(0, 512),
        method: req.method(),
        status: null,
        failureText: req.failure()?.errorText ?? 'request_failed',
      };
      session.networkFailures.push(entry);
      if (session.networkFailures.length > MAX_NETWORK_FAILURES_STORED) {
        session.networkFailures.shift();
      }
      session.updatedAt = entry.timestamp;
      this.events.publish({
        sessionId,
        type: 'network_failure',
        url: page.url(),
        payload: { ...entry },
      });
    });

    page.on('response', (res) => {
      if (res.status() >= 400) {
        const entry: NetworkFailureEntry = {
          timestamp: new Date().toISOString(),
          url: res.url().slice(0, 512),
          method: res.request().method(),
          status: res.status(),
          failureText: `HTTP ${res.status()} ${res.statusText()}`.trim(),
        };
        session.networkFailures.push(entry);
        if (session.networkFailures.length > MAX_NETWORK_FAILURES_STORED) {
          session.networkFailures.shift();
        }
        session.updatedAt = entry.timestamp;
        this.events.publish({
          sessionId,
          type: 'network_failure',
          url: page.url(),
          payload: { ...entry },
        });
      }
    });

    this.sessions.set(sessionId, session);
    this.events.publish({
      sessionId,
      type: 'session_opened',
      url: 'about:blank',
      payload: {
        viewport: session.viewport,
        mode: this.cdpEndpointUrl ? 'cdp' : 'playwright_local',
      },
    });

    return session;
  }

  private getSessionOrBlocked(
    sessionId: string,
    action: BrowserPrimitiveName,
    traceId: string,
  ): { session: ManagedSession } | { blocked: PolicyBlockedResult } {
    const session = this.sessions.get(sessionId);
    if (!session || session.status === 'closed') {
      return {
        blocked: {
          ok: false,
          code: 'SESSION_NOT_FOUND',
          action,
          sessionId,
          reason: `No active browser session found for sessionId "${sessionId}". Call openUrl first.`,
          traceId,
        },
      };
    }
    return { session };
  }

  private recordTrace(
    session: ManagedSession,
    entry: Omit<ActionTraceEntry, 'timestamp' | 'sessionId'>,
  ): ActionTraceEntry {
    const full: ActionTraceEntry = {
      ...entry,
      sessionId: session.sessionId,
      timestamp: new Date().toISOString(),
    };
    session.actionTrace.push(full);
    if (session.actionTrace.length > MAX_TRACE_ENTRIES_STORED) {
      session.actionTrace.shift();
    }
    session.updatedAt = full.timestamp;
    return full;
  }

  private async captureScreenshotArtifact(
    session: ManagedSession,
    kind: 'viewport' | 'full_page',
    label?: string,
    includeInlineDataUri = false,
  ): Promise<ScreenshotArtifact> {
    session.screenshotSeq += 1;
    const seq = String(session.screenshotSeq).padStart(4, '0');
    const safeLabel = label ? `-${sanitizeFileSegment(label)}` : '';
    const fileName = `${seq}-${kind}${safeLabel}.png`;
    const filePath = path.join(session.artifactDir, fileName);

    const pngBuffer = await session.page.screenshot({
      fullPage: kind === 'full_page',
      type: 'png',
    });

    const { width, height } = parsePngDimensions(pngBuffer);
    const sha256 = crypto.createHash('sha256').update(pngBuffer).digest('hex');

    await fs.writeFile(filePath, pngBuffer);

    const canInline = includeInlineDataUri && pngBuffer.byteLength <= this.maxInlinePreviewBytes;
    const artifact: ScreenshotArtifact = {
      path: filePath,
      fileName,
      kind,
      mimeType: 'image/png',
      width,
      height,
      byteLength: pngBuffer.byteLength,
      sha256,
      capturedAt: new Date().toISOString(),
      url: session.page.url(),
      label: label ?? null,
      inlinePreview: {
        mimeType: 'image/png',
        encoding: 'base64',
        byteLength: pngBuffer.byteLength,
        truncated: includeInlineDataUri && !canInline,
        dataUri: canInline ? `data:image/png;base64,${pngBuffer.toString('base64')}` : null,
      },
    };

    session.latestScreenshot = artifact;
    session.updatedAt = artifact.capturedAt;

    this.events.publish({
      sessionId: session.sessionId,
      type: 'screenshot_captured',
      url: artifact.url,
      payload: {
        kind: artifact.kind,
        fileName: artifact.fileName,
        path: artifact.path,
        width: artifact.width,
        height: artifact.height,
        byteLength: artifact.byteLength,
        sha256: artifact.sha256,
        label: artifact.label,
      },
    });

    return artifact;
  }

  private async probeCaptcha(
    session: ManagedSession,
    action: BrowserPrimitiveName,
    traceId: string,
    startedAt: number,
  ): Promise<CaptchaHumanTakeoverResult | null> {
    const probe: CaptchaPageProbeInput = await session.page.evaluate(() => {
      const captchaSelectors = [
        '.g-recaptcha',
        '#g-recaptcha',
        '.h-captcha',
        '.cf-turnstile',
        '#challenge-running',
        '#cf-challenge-running',
        'altcha-widget',
        '[data-captcha]',
        '[data-sitekey]',
        '#captcha-box',
        '.geetest_holder',
      ];
      const matchedDomSelectors = captchaSelectors.filter((sel) => {
        try {
          return document.querySelector(sel) !== null;
        } catch {
          return false;
        }
      });

      const iframeSrcs = Array.from(document.querySelectorAll('iframe'))
        .map((el) => el.getAttribute('src') ?? '')
        .filter(Boolean);

      return {
        url: window.location.href,
        title: document.title ?? '',
        bodyTextSnippet: (document.body?.innerText ?? '').slice(0, 2000),
        iframeSrcs,
        matchedDomSelectors,
      };
    });

    const result = this.guard.detectCaptcha(probe);
    if (!result.detected) {
      session.captchaPaused = false;
      return null;
    }

    session.captchaPaused = true;
    session.status = 'paused_captcha';
    const screenshot = await this.captureScreenshotArtifact(
      session,
      'viewport',
      'captcha-pause',
      false,
    );

    const message =
      'CAPTCHA or anti-bot human verification detected. Automation paused immediately; human takeover required (bypass forbidden).';

    this.recordTrace(session, {
      traceId,
      action,
      status: 'paused_captcha',
      durationMs: Date.now() - startedAt,
      url: session.page.url(),
      summary: `${message} [${result.indicators.join(', ')}]`,
      redacted: false,
      metadata: {
        indicatorCount: result.indicators.length,
        screenshotSha256: screenshot.sha256,
      },
    });

    this.events.publish({
      sessionId: session.sessionId,
      type: 'captcha_detected',
      url: session.page.url(),
      payload: {
        action,
        indicators: result.indicators,
        screenshotPath: screenshot.path,
        screenshotSha256: screenshot.sha256,
        message,
      },
    });

    return {
      ok: false,
      code: 'CAPTCHA_HUMAN_TAKEOVER_REQUIRED',
      action,
      sessionId: session.sessionId,
      url: session.page.url(),
      indicators: result.indicators,
      message,
      preActionScreenshot: screenshot,
      traceId,
    };
  }

  private async inspectElementSemantics(
    page: Page,
    selector: string,
    timeoutMs: number,
  ): Promise<ElementSemantics> {
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: 'attached', timeout: timeoutMs });

    return locator.evaluate((el) => {
      const htmlEl = el as HTMLElement;
      const tagName = el.tagName.toLowerCase();
      const inputEl = el as HTMLInputElement;
      const typeAttr = el.getAttribute('type');
      const roleAttr = el.getAttribute('role');
      const ariaLabel = el.getAttribute('aria-label') ?? '';
      const titleAttr = el.getAttribute('title') ?? '';
      const placeholderAttr = el.getAttribute('placeholder') ?? '';
      const autocompleteAttr = (el.getAttribute('autocomplete') ?? '').toLowerCase();
      const nameAttr = el.getAttribute('name') ?? '';
      const idAttr = el.getAttribute('id') ?? '';
      const textContent = (htmlEl.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();

      let associatedLabel = '';
      if (idAttr) {
        const labelEl = document.querySelector(`label[for="${CSS.escape(idAttr)}"]`);
        if (labelEl) {
          associatedLabel = (labelEl.textContent ?? '').replace(/\s+/g, ' ').trim();
        }
      }
      if (!associatedLabel) {
        const parentLabel = el.closest('label');
        if (parentLabel) {
          associatedLabel = (parentLabel.textContent ?? '').replace(/\s+/g, ' ').trim();
        }
      }

      const valueForButton =
        tagName === 'input' && (typeAttr === 'submit' || typeAttr === 'button')
          ? inputEl.value
          : '';

      const accessibleName = (
        ariaLabel ||
        associatedLabel ||
        textContent ||
        valueForButton ||
        titleAttr ||
        placeholderAttr
      ).slice(0, 160);

      const style = window.getComputedStyle(htmlEl);
      const rect = htmlEl.getBoundingClientRect();
      const visible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number(style.opacity) !== 0 &&
        rect.width > 0 &&
        rect.height > 0;

      const disabled =
        el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';

      const inferredRole =
        roleAttr ||
        (tagName === 'a'
          ? 'link'
          : tagName === 'button'
            ? 'button'
            : tagName === 'textarea'
              ? 'textbox'
              : tagName === 'select'
                ? 'combobox'
                : tagName === 'input'
                  ? typeAttr === 'checkbox'
                    ? 'checkbox'
                    : typeAttr === 'radio'
                      ? 'radio'
                      : typeAttr === 'submit' || typeAttr === 'button'
                        ? 'button'
                        : 'textbox'
                  : tagName);

      const isSensitiveInput =
        (tagName === 'input' && (typeAttr ?? '').toLowerCase() === 'password') ||
        autocompleteAttr.includes('password') ||
        /password|passwd|pwd|secret|token|cvv|passcode|密码|口令/i.test(
          `${nameAttr} ${idAttr} ${ariaLabel} ${associatedLabel}`,
        );

      return {
        tagName,
        role: inferredRole,
        type: typeAttr,
        accessibleName,
        textSnippet: textContent.slice(0, 160),
        inForm: el.closest('form') !== null,
        disabled,
        visible,
        isSensitiveInput,
      };
    });
  }

  // =========================================================================
  // 1. openUrl
  // =========================================================================
  async openUrl(rawInput: OpenUrlInput): Promise<OpenUrlResult> {
    const input = OpenUrlInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();

    const policyDecision = await this.guard.validateUrlWithDns(input.url);
    if (!policyDecision.allowed) {
      const existing = this.sessions.get(input.sessionId);
      if (existing) {
        this.recordTrace(existing, {
          traceId,
          action: 'openUrl',
          status: 'blocked_policy',
          durationMs: Date.now() - startedAt,
          url: input.url,
          summary: `Blocked URL navigation: ${policyDecision.reason}`,
          redacted: false,
        });
      }
      this.events.publish({
        sessionId: input.sessionId,
        type: 'action_blocked',
        url: input.url,
        payload: {
          action: 'openUrl',
          code: 'POLICY_URL_BLOCKED',
          reason: policyDecision.reason,
        },
      });
      return {
        ok: false,
        code: 'POLICY_URL_BLOCKED',
        action: 'openUrl',
        sessionId: input.sessionId,
        targetUrl: input.url,
        reason: policyDecision.reason,
        traceId,
      };
    }

    const session = await this.ensureSession(input.sessionId);
    this.events.publish({
      sessionId: input.sessionId,
      type: 'action_started',
      url: input.url,
      payload: { action: 'openUrl', waitUntil: input.waitUntil ?? 'domcontentloaded' },
    });

    const response = await session.page.goto(input.url, {
      waitUntil: input.waitUntil ?? 'domcontentloaded',
      timeout: input.timeoutMs ?? this.defaultTimeoutMs,
    });

    const finalUrl = session.page.url();
    const postDecision = await this.guard.validateUrlWithDns(finalUrl);
    if (!postDecision.allowed) {
      await session.page.goto('about:blank').catch(() => undefined);
      this.recordTrace(session, {
        traceId,
        action: 'openUrl',
        status: 'blocked_policy',
        durationMs: Date.now() - startedAt,
        url: finalUrl,
        summary: `Blocked post-redirect URL: ${postDecision.reason}`,
        redacted: false,
      });
      this.events.publish({
        sessionId: input.sessionId,
        type: 'action_blocked',
        url: finalUrl,
        payload: {
          action: 'openUrl',
          code: 'POLICY_URL_BLOCKED',
          reason: postDecision.reason,
        },
      });
      return {
        ok: false,
        code: 'POLICY_URL_BLOCKED',
        action: 'openUrl',
        sessionId: input.sessionId,
        targetUrl: finalUrl,
        reason: `Redirect destination blocked: ${postDecision.reason}`,
        traceId,
      };
    }

    const captchaPause = await this.probeCaptcha(session, 'openUrl', traceId, startedAt);
    if (captchaPause) {
      return captchaPause;
    }

    const title = await session.page.title();
    session.status = 'active';
    session.pendingHumanConfirmation = null;
    const durationMs = Date.now() - startedAt;

    this.recordTrace(session, {
      traceId,
      action: 'openUrl',
      status: 'succeeded',
      durationMs,
      url: finalUrl,
      summary: `Opened ${finalUrl} (${title || 'untitled'})`,
      redacted: false,
      metadata: { httpStatus: response?.status() ?? null },
    });

    this.events.publish({
      sessionId: input.sessionId,
      type: 'navigation',
      url: finalUrl,
      payload: { title, httpStatus: response?.status() ?? null, durationMs },
    });

    return {
      ok: true,
      action: 'openUrl',
      sessionId: input.sessionId,
      url: finalUrl,
      title,
      httpStatus: response?.status() ?? null,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 2. click
  // =========================================================================
  async click(rawInput: ClickInput): Promise<ClickResult> {
    const input = ClickInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'click', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const captchaBefore = await this.probeCaptcha(session, 'click', traceId, startedAt);
    if (captchaBefore) {
      return captchaBefore;
    }

    const timeout = input.timeoutMs ?? this.defaultTimeoutMs;
    const urlBefore = session.page.url();
    const element = await this.inspectElementSemantics(session.page, input.selector, timeout);

    const evaluation = this.guard.evaluateAction({
      sessionId: input.sessionId,
      action: 'click',
      targetUrl: urlBefore,
      selector: input.selector,
      element,
      requireHumanConfirm: input.requireHumanConfirm,
      risk: input.risk,
      humanConfirmationReceipt: input.humanConfirmationReceipt,
    });

    if (evaluation.decision === 'needs_human_confirmation') {
      const preActionScreenshot = await this.captureScreenshotArtifact(
        session,
        'viewport',
        'pre-confirm-click',
        false,
      );
      session.status = 'waiting_human_confirmation';
      session.pendingHumanConfirmation = {
        targetUrl: urlBefore,
        selector: input.selector,
        reason: evaluation.reason,
        requestedAt: new Date().toISOString(),
      };

      this.recordTrace(session, {
        traceId,
        action: 'click',
        status: 'needs_human_confirmation',
        durationMs: Date.now() - startedAt,
        url: urlBefore,
        selector: input.selector,
        summary: `Paused click on "${element.accessibleName || input.selector}": human confirmation required`,
        redacted: false,
        metadata: {
          signals: evaluation.matchedSignals.join(','),
          preActionScreenshotSha256: preActionScreenshot.sha256,
        },
      });

      this.events.publish({
        sessionId: input.sessionId,
        type: 'human_confirmation_required',
        url: urlBefore,
        payload: {
          action: 'click',
          selector: input.selector,
          reason: evaluation.reason,
          matchedSignals: evaluation.matchedSignals,
          elementSemantics: element,
          preActionScreenshot: {
            path: preActionScreenshot.path,
            sha256: preActionScreenshot.sha256,
            width: preActionScreenshot.width,
            height: preActionScreenshot.height,
          },
        },
      });

      return {
        ok: false,
        code: 'NEEDS_HUMAN_CONFIRMATION',
        action: 'click',
        sessionId: input.sessionId,
        targetUrl: urlBefore,
        selector: input.selector,
        riskLevel: 'irreversible',
        reason: evaluation.reason,
        matchedSignals: evaluation.matchedSignals,
        elementSemantics: element,
        preActionScreenshot,
        requiredConfirmationPayload: {
          sessionId: input.sessionId,
          action: 'click',
          targetUrl: urlBefore,
          selector: input.selector,
        },
        traceId,
      };
    }

    if (evaluation.decision === 'invalid_receipt') {
      this.recordTrace(session, {
        traceId,
        action: 'click',
        status: 'blocked_policy',
        durationMs: Date.now() - startedAt,
        url: urlBefore,
        selector: input.selector,
        summary: `Rejected click: ${evaluation.reason}`,
        redacted: false,
      });
      this.events.publish({
        sessionId: input.sessionId,
        type: 'action_blocked',
        url: urlBefore,
        payload: {
          action: 'click',
          code: 'INVALID_CONFIRMATION_RECEIPT',
          reason: evaluation.reason,
        },
      });
      return {
        ok: false,
        code: 'INVALID_CONFIRMATION_RECEIPT',
        action: 'click',
        sessionId: input.sessionId,
        targetUrl: urlBefore,
        reason: evaluation.reason,
        traceId,
      };
    }

    this.events.publish({
      sessionId: input.sessionId,
      type: 'action_started',
      url: urlBefore,
      payload: { action: 'click', selector: input.selector },
    });

    await session.page.locator(input.selector).first().click({ timeout });
    session.status = 'active';
    session.pendingHumanConfirmation = null;

    const urlAfter = session.page.url();
    const postUrlCheck = this.guard.validateUrl(urlAfter);
    if (!postUrlCheck.allowed) {
      await session.page.goto('about:blank').catch(() => undefined);
      return {
        ok: false,
        code: 'POLICY_URL_BLOCKED',
        action: 'click',
        sessionId: input.sessionId,
        targetUrl: urlAfter,
        reason: `Click navigated to blocked URL: ${postUrlCheck.reason}`,
        traceId,
      };
    }

    const captchaAfter = await this.probeCaptcha(session, 'click', traceId, startedAt);
    if (captchaAfter) {
      return captchaAfter;
    }

    const durationMs = Date.now() - startedAt;
    this.recordTrace(session, {
      traceId,
      action: 'click',
      status: 'succeeded',
      durationMs,
      url: urlAfter,
      selector: input.selector,
      summary: `Clicked "${element.accessibleName || input.selector}"`,
      redacted: false,
      metadata: {
        confirmedByReceiptId: evaluation.confirmedByReceiptId,
      },
    });

    this.events.publish({
      sessionId: input.sessionId,
      type: 'action_completed',
      url: urlAfter,
      payload: {
        action: 'click',
        selector: input.selector,
        urlBefore,
        urlAfter,
        confirmedByReceiptId: evaluation.confirmedByReceiptId,
        durationMs,
      },
    });

    return {
      ok: true,
      action: 'click',
      sessionId: input.sessionId,
      selector: input.selector,
      urlBefore,
      urlAfter,
      confirmedByReceiptId: evaluation.confirmedByReceiptId,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 3. fill
  // =========================================================================
  async fill(rawInput: FillInput): Promise<FillResult> {
    const input = FillInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'fill', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const captchaBefore = await this.probeCaptcha(session, 'fill', traceId, startedAt);
    if (captchaBefore) {
      return captchaBefore;
    }

    const timeout = input.timeoutMs ?? this.defaultTimeoutMs;
    const currentUrl = session.page.url();
    const element = await this.inspectElementSemantics(session.page, input.selector, timeout);
    const newlineBlock = this.checkNewlineInputPolicy({
      action: 'fill',
      sessionId: input.sessionId,
      targetUrl: currentUrl,
      selector: input.selector,
      text: input.value,
      element,
      allowMultiline: input.allowMultiline,
      traceId,
    });
    if (newlineBlock) {
      this.recordTrace(session, {
        traceId,
        action: 'fill',
        status: 'blocked_policy',
        durationMs: Date.now() - startedAt,
        url: currentUrl,
        selector: input.selector,
        summary: newlineBlock.reason,
        redacted: false,
      });
      return newlineBlock;
    }
    const isSensitive = this.guard.isSensitiveInput({
      selector: input.selector,
      element,
      explicitSensitive: input.sensitive,
    });
    const { value: loggedValue, redacted } = this.guard.redactValue(input.value, isSensitive);

    const inputSha256 = computeInputValueSha256(input.value);
    const evaluation = this.guard.evaluateAction({
      sessionId: input.sessionId,
      action: 'fill',
      targetUrl: currentUrl,
      selector: input.selector,
      element,
      inputValue: input.value,
      requireHumanConfirm: input.requireHumanConfirm,
      risk: input.risk,
      humanConfirmationReceipt: input.humanConfirmationReceipt,
    });

    if (evaluation.decision === 'needs_human_confirmation') {
      const preActionScreenshot = await this.captureScreenshotArtifact(
        session,
        'viewport',
        'pre-confirm-fill',
        false,
      );
      session.status = 'waiting_human_confirmation';
      session.pendingHumanConfirmation = {
        targetUrl: currentUrl,
        selector: input.selector,
        reason: evaluation.reason,
        requestedAt: new Date().toISOString(),
      };
      return {
        ok: false,
        code: 'NEEDS_HUMAN_CONFIRMATION',
        action: 'fill',
        sessionId: input.sessionId,
        targetUrl: currentUrl,
        selector: input.selector,
        riskLevel: 'irreversible',
        reason: evaluation.reason,
        matchedSignals: evaluation.matchedSignals,
        elementSemantics: element,
        preActionScreenshot,
        requiredConfirmationPayload: {
          sessionId: input.sessionId,
          action: 'fill',
          targetUrl: currentUrl,
          selector: input.selector,
          inputSha256,
          inputLength: input.value.length,
        },
        traceId,
      };
    }

    if (evaluation.decision === 'invalid_receipt') {
      return {
        ok: false,
        code: 'INVALID_CONFIRMATION_RECEIPT',
        action: 'fill',
        sessionId: input.sessionId,
        targetUrl: currentUrl,
        reason: evaluation.reason,
        traceId,
      };
    }

    this.events.publish({
      sessionId: input.sessionId,
      type: 'action_started',
      url: currentUrl,
      payload: { action: 'fill', selector: input.selector, redacted },
    });

    try {
      await session.page.locator(input.selector).first().fill(input.value, { timeout });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = isSensitive
        ? this.guard.scrubSensitiveText(rawMsg, [input.value])
        : rawMsg;
      throw new Error(safeMsg);
    }
    session.status = 'active';
    session.pendingHumanConfirmation = null;

    const durationMs = Date.now() - startedAt;
    this.recordTrace(session, {
      traceId,
      action: 'fill',
      status: 'succeeded',
      durationMs,
      url: session.page.url(),
      selector: input.selector,
      summary: `Filled ${input.selector} with ${loggedValue}`,
      redacted,
      metadata: {
        loggedValue,
        redacted,
      },
    });

    this.events.publish({
      sessionId: input.sessionId,
      type: 'action_completed',
      url: session.page.url(),
      payload: {
        action: 'fill',
        selector: input.selector,
        loggedValue,
        redacted,
        durationMs,
      },
    });

    return {
      ok: true,
      action: 'fill',
      sessionId: input.sessionId,
      selector: input.selector,
      redacted,
      loggedValue,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 4. type
  // =========================================================================
  async type(rawInput: TypeInput): Promise<TypeResult> {
    const input = TypeInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'type', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const captchaBefore = await this.probeCaptcha(session, 'type', traceId, startedAt);
    if (captchaBefore) {
      return captchaBefore;
    }

    const timeout = input.timeoutMs ?? this.defaultTimeoutMs;
    const delayMs = input.delayMs ?? 0;
    const currentUrl = session.page.url();
    const element = await this.inspectElementSemantics(session.page, input.selector, timeout);
    const newlineBlock = this.checkNewlineInputPolicy({
      action: 'type',
      sessionId: input.sessionId,
      targetUrl: currentUrl,
      selector: input.selector,
      text: input.text,
      element,
      allowMultiline: input.allowMultiline,
      traceId,
    });
    if (newlineBlock) {
      this.recordTrace(session, {
        traceId,
        action: 'type',
        status: 'blocked_policy',
        durationMs: Date.now() - startedAt,
        url: currentUrl,
        selector: input.selector,
        summary: newlineBlock.reason,
        redacted: false,
      });
      return newlineBlock;
    }
    const isSensitive = this.guard.isSensitiveInput({
      selector: input.selector,
      element,
      explicitSensitive: input.sensitive,
    });
    const { value: loggedText, redacted } = this.guard.redactValue(input.text, isSensitive);

    const inputSha256 = computeInputValueSha256(input.text);
    const evaluation = this.guard.evaluateAction({
      sessionId: input.sessionId,
      action: 'type',
      targetUrl: currentUrl,
      selector: input.selector,
      element,
      inputValue: input.text,
      requireHumanConfirm: input.requireHumanConfirm,
      risk: input.risk,
      humanConfirmationReceipt: input.humanConfirmationReceipt,
    });

    if (evaluation.decision === 'needs_human_confirmation') {
      const preActionScreenshot = await this.captureScreenshotArtifact(
        session,
        'viewport',
        'pre-confirm-type',
        false,
      );
      session.status = 'waiting_human_confirmation';
      session.pendingHumanConfirmation = {
        targetUrl: currentUrl,
        selector: input.selector,
        reason: evaluation.reason,
        requestedAt: new Date().toISOString(),
      };
      return {
        ok: false,
        code: 'NEEDS_HUMAN_CONFIRMATION',
        action: 'type',
        sessionId: input.sessionId,
        targetUrl: currentUrl,
        selector: input.selector,
        riskLevel: 'irreversible',
        reason: evaluation.reason,
        matchedSignals: evaluation.matchedSignals,
        elementSemantics: element,
        preActionScreenshot,
        requiredConfirmationPayload: {
          sessionId: input.sessionId,
          action: 'type',
          targetUrl: currentUrl,
          selector: input.selector,
          inputSha256,
          inputLength: input.text.length,
        },
        traceId,
      };
    }

    if (evaluation.decision === 'invalid_receipt') {
      return {
        ok: false,
        code: 'INVALID_CONFIRMATION_RECEIPT',
        action: 'type',
        sessionId: input.sessionId,
        targetUrl: currentUrl,
        reason: evaluation.reason,
        traceId,
      };
    }

    this.events.publish({
      sessionId: input.sessionId,
      type: 'action_started',
      url: currentUrl,
      payload: { action: 'type', selector: input.selector, delayMs, redacted },
    });

    try {
      const locator = session.page.locator(input.selector).first();
      await locator.click({ timeout });
      await locator.pressSequentially(input.text, { delay: delayMs, timeout });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = isSensitive
        ? this.guard.scrubSensitiveText(rawMsg, [input.text])
        : rawMsg;
      throw new Error(safeMsg);
    }
    session.status = 'active';
    session.pendingHumanConfirmation = null;

    const durationMs = Date.now() - startedAt;
    this.recordTrace(session, {
      traceId,
      action: 'type',
      status: 'succeeded',
      durationMs,
      url: session.page.url(),
      selector: input.selector,
      summary: `Typed ${loggedText} into ${input.selector}`,
      redacted,
      metadata: {
        loggedText,
        delayMs,
        redacted,
      },
    });

    this.events.publish({
      sessionId: input.sessionId,
      type: 'action_completed',
      url: session.page.url(),
      payload: {
        action: 'type',
        selector: input.selector,
        loggedText,
        delayMs,
        redacted,
        durationMs,
      },
    });

    return {
      ok: true,
      action: 'type',
      sessionId: input.sessionId,
      selector: input.selector,
      delayMs,
      redacted,
      loggedText,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 5. waitFor
  // =========================================================================
  async waitFor(rawInput: WaitForInput): Promise<WaitForResult> {
    const input = WaitForInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'waitFor', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const timeout = input.timeoutMs ?? this.defaultTimeoutMs;

    if (input.selector) {
      await session.page.locator(input.selector).first().waitFor({
        state: input.state ?? 'visible',
        timeout,
      });
    } else if (input.loadState) {
      await session.page.waitForLoadState(input.loadState, { timeout });
    } else {
      await session.page.waitForTimeout(Math.min(timeout, 5000));
    }

    const currentUrl = session.page.url();
    const postCheck = this.guard.validateUrl(currentUrl);
    if (!postCheck.allowed) {
      await session.page.goto('about:blank').catch(() => undefined);
      return {
        ok: false,
        code: 'POLICY_URL_BLOCKED',
        action: 'waitFor',
        sessionId: input.sessionId,
        targetUrl: currentUrl,
        reason: `Page transitioned to blocked URL during wait: ${postCheck.reason}`,
        traceId,
      };
    }

    const captchaPause = await this.probeCaptcha(session, 'waitFor', traceId, startedAt);
    if (captchaPause) {
      return captchaPause;
    }

    const durationMs = Date.now() - startedAt;
    this.recordTrace(session, {
      traceId,
      action: 'waitFor',
      status: 'succeeded',
      durationMs,
      url: currentUrl,
      selector: input.selector,
      summary: input.selector
        ? `Waited for ${input.selector} (${input.state ?? 'visible'})`
        : `Waited for ${input.loadState ?? 'timeout'}`,
      redacted: false,
    });

    return {
      ok: true,
      action: 'waitFor',
      sessionId: input.sessionId,
      selector: input.selector ?? null,
      state: input.selector ? (input.state ?? 'visible') : null,
      loadState: input.loadState ?? null,
      currentUrl,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 6. snapshot
  // =========================================================================
  async snapshot(rawInput: SnapshotInput): Promise<SnapshotResult> {
    const input = SnapshotInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'snapshot', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const captchaPause = await this.probeCaptcha(session, 'snapshot', traceId, startedAt);
    if (captchaPause) {
      return captchaPause;
    }

    const maxElements = input.maxElements ?? 80;
    const maxTextLength = input.maxTextLength ?? 120;
    const redactedToken = REDACTED_VALUE;

    const extracted = await session.page.evaluate(
      ({ limit, maxLen, redactedMarker }) => {
        const sensitivePattern =
          /password|passwd|pwd|passcode|secret|token|api[_-]?key|cvv|cvc|otp|pin|密码|口令|验证码/i;

        const query = [
          'a[href]',
          'button',
          'input:not([type="hidden"])',
          'select',
          'textarea',
          '[role="button"]',
          '[role="link"]',
          '[role="textbox"]',
          '[role="checkbox"]',
          '[role="radio"]',
          '[role="combobox"]',
          '[role="tab"]',
          '[role="menuitem"]',
          '[role="status"]',
          '[role="alert"]',
          '[contenteditable="true"]',
        ].join(',');

        const allMatches = Array.from(document.querySelectorAll(query));
        const seen = new Set<Element>();
        const uniqueElements: Element[] = [];
        for (const el of allMatches) {
          if (!seen.has(el)) {
            seen.add(el);
            uniqueElements.push(el);
          }
        }

        function buildSelector(el: Element): string {
          const id = el.getAttribute('id');
          if (id) {
            const candidate = `#${CSS.escape(id)}`;
            if (document.querySelectorAll(candidate).length === 1) {
              return candidate;
            }
          }
          const testId = el.getAttribute('data-testid');
          if (testId) {
            const candidate = `[data-testid="${CSS.escape(testId)}"]`;
            if (document.querySelectorAll(candidate).length === 1) {
              return candidate;
            }
          }
          const name = el.getAttribute('name');
          const tag = el.tagName.toLowerCase();
          if (name) {
            const candidate = `${tag}[name="${CSS.escape(name)}"]`;
            if (document.querySelectorAll(candidate).length === 1) {
              return candidate;
            }
          }
          const segments: string[] = [];
          let curr: Element | null = el;
          while (curr && curr.nodeType === Node.ELEMENT_NODE && curr !== document.body) {
            const currTag = curr.tagName.toLowerCase();
            const parent: Element | null = curr.parentElement;
            if (!parent) {
              segments.unshift(currTag);
              break;
            }
            const siblings = Array.from(parent.children).filter(
              (child: Element) => child.tagName === curr!.tagName,
            );
            const idx = siblings.indexOf(curr) + 1;
            segments.unshift(
              siblings.length > 1 ? `${currTag}:nth-of-type(${idx})` : currTag,
            );
            const pathCandidate = segments.join(' > ');
            if (document.querySelectorAll(pathCandidate).length === 1) {
              return pathCandidate;
            }
            curr = parent;
          }
          return segments.join(' > ') || tag;
        }

        const elements: SnapshotElement[] = [];
        for (let i = 0; i < uniqueElements.length && elements.length < limit; i += 1) {
          const el = uniqueElements[i]!;
          const htmlEl = el as HTMLElement;
          const tagName = el.tagName.toLowerCase();
          const typeAttr = el.getAttribute('type');
          const roleAttr = el.getAttribute('role');
          const ariaLabel = el.getAttribute('aria-label') ?? '';
          const placeholder = el.getAttribute('placeholder') ?? '';
          const idAttr = el.getAttribute('id') ?? '';
          const nameAttr = el.getAttribute('name') ?? '';
          const autocompleteAttr = (el.getAttribute('autocomplete') ?? '').toLowerCase();

          let labelText = '';
          if (idAttr) {
            const lbl = document.querySelector(`label[for="${CSS.escape(idAttr)}"]`);
            if (lbl) labelText = (lbl.textContent ?? '').replace(/\s+/g, ' ').trim();
          }
          if (!labelText) {
            const parentLbl = el.closest('label');
            if (parentLbl) labelText = (parentLbl.textContent ?? '').replace(/\s+/g, ' ').trim();
          }

          const rawText = (htmlEl.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          const accessibleName = (ariaLabel || labelText || rawText || placeholder || nameAttr)
            .slice(0, maxLen);

          const style = window.getComputedStyle(htmlEl);
          const rect = htmlEl.getBoundingClientRect();
          const visible =
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            Number(style.opacity) !== 0 &&
            rect.width > 0 &&
            rect.height > 0;

          const disabled =
            el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';

          const role =
            roleAttr ||
            (tagName === 'a'
              ? 'link'
              : tagName === 'button'
                ? 'button'
                : tagName === 'textarea'
                  ? 'textbox'
                  : tagName === 'select'
                    ? 'combobox'
                    : tagName === 'input'
                      ? typeAttr === 'checkbox'
                        ? 'checkbox'
                        : typeAttr === 'radio'
                          ? 'radio'
                          : typeAttr === 'submit' || typeAttr === 'button'
                            ? 'button'
                            : 'textbox'
                      : tagName);

          const isSensitive =
            (tagName === 'input' && (typeAttr ?? '').toLowerCase() === 'password') ||
            autocompleteAttr.includes('password') ||
            sensitivePattern.test(`${nameAttr} ${idAttr} ${ariaLabel} ${labelText}`);

          let value: string | null = null;
          let checked: boolean | undefined;
          if (tagName === 'input') {
            const inputEl = el as HTMLInputElement;
            if (typeAttr === 'checkbox' || typeAttr === 'radio') {
              checked = inputEl.checked;
              value = inputEl.value;
            } else {
              value = isSensitive
                ? inputEl.value.length > 0
                  ? redactedMarker
                  : ''
                : inputEl.value.slice(0, maxLen);
            }
          } else if (tagName === 'textarea') {
            const taEl = el as HTMLTextAreaElement;
            value = isSensitive
              ? taEl.value.length > 0
                ? redactedMarker
                : ''
              : taEl.value.slice(0, maxLen);
          } else if (tagName === 'select') {
            const selEl = el as HTMLSelectElement;
            value = selEl.value.slice(0, maxLen);
          }

          elements.push({
            index: elements.length,
            role,
            tagName,
            name: accessibleName,
            selector: buildSelector(el),
            visible,
            disabled,
            value,
            ...(typeAttr ? { inputType: typeAttr } : {}),
            ...(checked !== undefined ? { checked } : {}),
          });
        }

        const textExcerpt = (document.body?.innerText ?? '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 1500);

        return {
          title: document.title ?? '',
          url: window.location.href,
          elements,
          totalInteractiveCount: uniqueElements.length,
          truncated: uniqueElements.length > elements.length,
          textExcerpt,
        };
      },
      { limit: maxElements, maxLen: maxTextLength, redactedMarker: redactedToken },
    );

    const durationMs = Date.now() - startedAt;
    this.recordTrace(session, {
      traceId,
      action: 'snapshot',
      status: 'succeeded',
      durationMs,
      url: extracted.url,
      summary: `Captured snapshot (${extracted.elements.length}/${extracted.totalInteractiveCount} elements)`,
      redacted: false,
    });

    return {
      ok: true,
      action: 'snapshot',
      sessionId: input.sessionId,
      url: extracted.url,
      title: extracted.title,
      elements: extracted.elements,
      totalInteractiveCount: extracted.totalInteractiveCount,
      returnedCount: extracted.elements.length,
      truncated: extracted.truncated,
      textExcerpt: extracted.textExcerpt,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 7. screenshotViewport
  // =========================================================================
  async screenshotViewport(rawInput: ScreenshotViewportInput): Promise<ScreenshotResult> {
    const input = ScreenshotViewportInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'screenshotViewport', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const screenshot = await this.captureScreenshotArtifact(
      session,
      'viewport',
      input.label,
      input.includeInlineDataUri ?? false,
    );
    const durationMs = Date.now() - startedAt;

    this.recordTrace(session, {
      traceId,
      action: 'screenshotViewport',
      status: 'succeeded',
      durationMs,
      url: screenshot.url,
      summary: `Captured viewport screenshot ${screenshot.fileName} (${screenshot.width}x${screenshot.height}, sha256=${screenshot.sha256.slice(0, 12)})`,
      redacted: false,
      metadata: {
        sha256: screenshot.sha256,
        byteLength: screenshot.byteLength,
      },
    });

    return {
      ok: true,
      action: 'screenshotViewport',
      sessionId: input.sessionId,
      screenshot,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 8. screenshotFullPage
  // =========================================================================
  async screenshotFullPage(rawInput: ScreenshotFullPageInput): Promise<ScreenshotResult> {
    const input = ScreenshotFullPageInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'screenshotFullPage', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const screenshot = await this.captureScreenshotArtifact(
      session,
      'full_page',
      input.label,
      input.includeInlineDataUri ?? false,
    );
    const durationMs = Date.now() - startedAt;

    this.recordTrace(session, {
      traceId,
      action: 'screenshotFullPage',
      status: 'succeeded',
      durationMs,
      url: screenshot.url,
      summary: `Captured full-page screenshot ${screenshot.fileName} (${screenshot.width}x${screenshot.height}, sha256=${screenshot.sha256.slice(0, 12)})`,
      redacted: false,
      metadata: {
        sha256: screenshot.sha256,
        byteLength: screenshot.byteLength,
      },
    });

    return {
      ok: true,
      action: 'screenshotFullPage',
      sessionId: input.sessionId,
      screenshot,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 9. previewState
  // =========================================================================
  async previewState(rawInput: PreviewStateInput): Promise<PreviewStateResult> {
    const input = PreviewStateInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'previewState', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const url = session.page.url();
    const title = await session.page.title().catch(() => '');

    return {
      ok: true,
      action: 'previewState',
      sessionId: session.sessionId,
      status: session.status,
      url,
      title,
      viewport: { ...session.viewport },
      latestScreenshot: session.latestScreenshot,
      consoleErrorCount: session.consoleErrors.length,
      recentConsoleErrors: session.consoleErrors.slice(-10),
      pendingNetworkFailureCount: session.networkFailures.length,
      pendingNetworkFailures: session.networkFailures.slice(-10),
      recentActions: session.actionTrace.slice(-20),
      pendingHumanConfirmation: session.pendingHumanConfirmation,
      captchaPaused: session.captchaPaused,
      updatedAt: session.updatedAt,
      traceId,
    };
  }

  // =========================================================================
  // 10. closeSession
  // =========================================================================
  async closeSession(rawInput: CloseSessionInput): Promise<CloseSessionResult> {
    const input = CloseSessionInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const session = this.sessions.get(input.sessionId);

    if (!session) {
      return {
        ok: true,
        action: 'closeSession',
        sessionId: input.sessionId,
        alreadyClosed: true,
        browserDisconnected: true,
        activeSessionsRemaining: this.sessions.size,
        artifactsPurged: false,
        durationMs: Date.now() - startedAt,
        traceId,
      };
    }

    const lastUrl = session.page.isClosed() ? 'about:blank' : session.page.url();
    session.status = 'closed';
    this.sessions.delete(input.sessionId);

    try {
      await session.context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
      if (!session.page.isClosed()) {
        await session.page.close().catch(() => undefined);
      }
      await session.context.close().catch(() => undefined);
    } finally {
      if (session.ownsBrowser) {
        await session.browser.close().catch(() => undefined);
      }
    }

    const browserDisconnected = session.ownsBrowser ? !session.browser.isConnected() : true;

    let artifactsPurged = false;
    if (input.purgeArtifacts) {
      await fs.rm(session.artifactDir, { recursive: true, force: true }).catch(() => undefined);
      artifactsPurged = true;
    }

    session.consoleErrors.length = 0;
    session.networkFailures.length = 0;
    session.actionTrace.length = 0;
    session.latestScreenshot = null;
    session.pendingHumanConfirmation = null;

    this.events.publish({
      sessionId: input.sessionId,
      type: 'session_closed',
      url: lastUrl,
      payload: {
        browserDisconnected,
        activeSessionsRemaining: this.sessions.size,
        artifactsPurged,
      },
    });

    return {
      ok: true,
      action: 'closeSession',
      sessionId: input.sessionId,
      alreadyClosed: false,
      browserDisconnected,
      activeSessionsRemaining: this.sessions.size,
      artifactsPurged,
      durationMs: Date.now() - startedAt,
      traceId,
    };
  }

  /**
   * Blocks CR/LF (`\r` / `\n`) in `fill()` / `type()` on single-line inputs to prevent
   * Enter-key silent form submission bypassing the human confirmation gate.
   * Only permitted on `<textarea>` when `allowMultiline: true` AND not inside an external form.
   */
  private checkNewlineInputPolicy(params: {
    action: 'fill' | 'type';
    sessionId: string;
    targetUrl: string;
    selector: string;
    text: string;
    element: ElementSemantics;
    allowMultiline?: boolean;
    traceId: string;
  }): PolicyBlockedResult | null {
    if (!/[\r\n]/.test(params.text)) {
      return null;
    }

    const tag = params.element.tagName.toLowerCase();
    const isTextarea = tag === 'textarea';
    const isExternalForm =
      this.guard.isExternalDomainUrl(params.targetUrl) && params.element.inForm;

    if (isTextarea && params.allowMultiline === true && !isExternalForm) {
      return null;
    }

    const reason = !isTextarea
      ? `Blocked CR/LF newline in ${params.action}("${params.selector}") on single-line <${tag}> element (prevents silent Enter form submission bypass)`
      : isExternalForm
        ? `Blocked multiline CR/LF in ${params.action}("${params.selector}") inside an external form`
        : `Blocked CR/LF newline in ${params.action}("${params.selector}") without explicit allowMultiline=true`;

    this.events.publish({
      sessionId: params.sessionId,
      type: 'action_blocked',
      url: params.targetUrl,
      payload: {
        action: params.action,
        code: 'POLICY_INPUT_BLOCKED',
        selector: params.selector,
        reason,
      },
    });

    return {
      ok: false,
      code: 'POLICY_INPUT_BLOCKED',
      action: params.action,
      sessionId: params.sessionId,
      targetUrl: params.targetUrl,
      reason,
      traceId: params.traceId,
    };
  }
}
