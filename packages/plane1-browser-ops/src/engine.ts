/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Frame,
  type Page,
  type Route,
  type WebSocketRoute,
} from 'playwright';
import {
  type BrowserOpsDrawerEvent,
  BrowserOpsEventEmitter,
} from './events.ts';
import {
  BrowserActionGuard,
  computeInputValueSha256,
  type CaptchaPageProbeInput,
} from './guard.ts';
import { executeGrabElement, redactSelectorForAudit } from './grab.ts';
import {
  assertDisjointPaths,
  BrowserProfileManager,
  parseProfileId,
  resolveDefaultProfileRootDir,
  type ProfileLockLease,
} from './profiles.ts';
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
  type CreateProfileInput,
  CreateProfileInputSchema,
  type CreateProfileResult,
  type DeleteProfileInput,
  DeleteProfileInputSchema,
  type DeleteProfileResult,
  type ElementSemantics,
  type FillInput,
  FillInputSchema,
  type FillResult,
  type GrabElementInput,
  GrabElementInputSchema,
  type GrabElementResult,
  type ListProfilesInput,
  ListProfilesInputSchema,
  type ListProfilesResult,
  type NetworkFailureEntry,
  type OpenUrlInput,
  OpenUrlInputSchema,
  type OpenUrlResult,
  type OpenWithProfileInput,
  OpenWithProfileInputSchema,
  type OpenWithProfileResult,
  type PolicyBlockedResult,
  type PreviewStateInput,
  PreviewStateInputSchema,
  type PreviewStateResult,
  type ProfileErrorResult,
  type ProfileId,
  REDACTED_VALUE,
  type ScreenshotArtifact,
  type ScreenshotFullPageInput,
  ScreenshotFullPageInputSchema,
  type ScreenshotResult,
  type ScreenshotViewportInput,
  ScreenshotViewportInputSchema,
  type SensitiveFieldDescriptor,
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
const MAX_KNOWN_SENSITIVE_VALUES = 64;
const EVENT_URL_KEYS = new Set(['url', 'urlBefore', 'urlAfter', 'targetUrl']);
const EVENT_TEXT_KEYS = new Set([
  'selector',
  'reason',
  'message',
  'failureText',
  'title',
  'loggedValue',
  'loggedText',
]);

interface FetchRequestPausedEvent {
  requestId: string;
  request: { url: string; method?: string };
  frameId?: string;
  resourceType?: string;
  responseErrorReason?: string;
  responseStatusCode?: number;
  responseHeaders?: Array<{ name: string; value: string }>;
}

interface ManagedSession {
  sessionId: string;
  browser: Browser | null;
  context: BrowserContext;
  page: Page;
  ownsBrowser: boolean;
  isPersistent: boolean;
  profileId: ProfileId | null;
  profileLockLease: ProfileLockLease | null;
  cdpSession: CDPSession | null;
  lastNavigationBlock: { url: string; reason: string } | null;
  blockedFrameIds: Map<string, { url: string; reason: string }>;
  blockedFrames: WeakMap<Frame, { url: string; reason: string }>;
  releasePersistentResources: () => Promise<void>;
  artifactDir: string;
  screenshotSeq: number;
  viewport: { width: number; height: number };
  status: 'active' | 'waiting_human_confirmation' | 'paused_captcha' | 'closed';
  latestScreenshot: ScreenshotArtifact | null;
  consoleErrors: ConsoleErrorEntry[];
  networkFailures: NetworkFailureEntry[];
  actionTrace: ActionTraceEntry[];
  knownSensitiveValues: string[];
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

function safeRequestFrame(req: { frame: () => Frame }): Frame | undefined {
  try {
    return req.frame();
  } catch {
    return undefined;
  }
}

function extractRefreshHeaderUrl(
  refreshHeader: string | undefined,
  baseUrl: string,
): { targetUrl: string } | { malformed: string } | null {
  if (!refreshHeader) return null;
  const trimmed = refreshHeader.trim();
  if (!trimmed) return null;
  const sepIdx = trimmed.search(/[;,]/);
  if (sepIdx === -1) return null;
  let rest = trimmed.slice(sepIdx + 1).trim();
  if (!rest) return null;
  if (/^url\s*=/i.test(rest)) {
    rest = rest.replace(/^url\s*=/i, '').trim();
  }
  if (
    (rest.startsWith('"') && rest.endsWith('"')) ||
    (rest.startsWith("'") && rest.endsWith("'"))
  ) {
    rest = rest.slice(1, -1).trim();
  }
  if (!rest) return null;
  try {
    return { targetUrl: new URL(rest, baseUrl).toString() };
  } catch {
    return { malformed: rest };
  }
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
  readonly profileManager: BrowserProfileManager;
  readonly profileRootDir: string;

  private readonly sessions = new Map<string, ManagedSession>();
  private readonly pendingSessionIds = new Set<string>();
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
    this.profileRootDir =
      options.profileRootDir ?? resolveDefaultProfileRootDir(this.artifactRootDir);
    this.profileManager = new BrowserProfileManager({
      profileRootDir: this.profileRootDir,
      artifactRootDir: this.artifactRootDir,
    });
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

  protected launchPersistentBrowserContext(realUserDataDir: string): Promise<BrowserContext> {
    return chromium.launchPersistentContext(realUserDataDir, {
      executablePath: this.executablePath,
      headless: this.headless,
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        ...this.launchArgs,
      ],
      viewport: this.defaultViewport,
      locale: this.locale,
      timezoneId: this.timezoneId,
      serviceWorkers: 'block',
    });
  }

  private async isUrlAllowedForResource(
    rawUrl: string,
    resourceType?: string,
  ): Promise<{ allowed: boolean; reason: string }> {
    if (rawUrl === 'about:blank') {
      return { allowed: true, reason: 'about:blank allowed' };
    }
    if (
      resourceType !== undefined &&
      resourceType !== 'Document' &&
      (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:'))
    ) {
      return { allowed: true, reason: 'Inline subresource allowed' };
    }
    const decision = await this.guard.validateUrlWithDns(rawUrl);
    return { allowed: decision.allowed, reason: decision.reason };
  }

  private consumeLastNavigationBlock(
    session: ManagedSession,
  ): { url: string; reason: string } | null {
    const block = session.lastNavigationBlock;
    session.lastNavigationBlock = null;
    return block;
  }

  private async resetPageToBlank(page: Page): Promise<void> {
    if (page.isClosed()) return;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (page.isClosed() || page.url() === 'about:blank') return;
      try {
        await page.goto('about:blank', { waitUntil: 'commit', timeout: 3000 });
        if (page.url() === 'about:blank') return;
      } catch {
        // Retry once a competing blocked navigation settles
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  private async getPageMainFrameId(
    context: BrowserContext,
    page: Page,
  ): Promise<string | null> {
    if (page.isClosed()) return null;
    let pageCdp: CDPSession | null = null;
    try {
      pageCdp = await context.newCDPSession(page);
      const { frameTree } = (await pageCdp.send('Page.getFrameTree')) as {
        frameTree?: { frame?: { id?: string } };
      };
      return frameTree?.frame?.id ?? null;
    } catch {
      return null;
    } finally {
      if (pageCdp) {
        await pageCdp.detach().catch(() => undefined);
      }
    }
  }

  private classifyPostNavigationBlockError(
    session: ManagedSession,
    error: unknown,
  ): { url: string; reason: string } | null {
    const errMsg = error instanceof Error ? error.message : String(error);
    const isBlockedByClient = errMsg.includes('ERR_BLOCKED_BY_CLIENT');
    const isNavDestroyed =
      errMsg.includes('Execution context was destroyed') ||
      errMsg.includes('Cannot find context with specified id') ||
      errMsg.includes('frame was detached');

    if (!isBlockedByClient && !isNavDestroyed) {
      return null;
    }

    const navBlock = this.consumeLastNavigationBlock(session);
    const currentUrl = session.page.isClosed() ? '' : session.page.url();
    const landedOnErrorPage = currentUrl.startsWith('chrome-error://');

    if (isBlockedByClient || navBlock !== null || landedOnErrorPage) {
      return {
        url: navBlock?.url ?? (currentUrl || 'chrome-error://chromewebdata/'),
        reason:
          navBlock?.reason ??
          'Secondary navigation blocked by URL policy (ERR_BLOCKED_BY_CLIENT)',
      };
    }
    return null;
  }

  private async checkPostNavigationSecondaryBlock(
    session: ManagedSession,
    expectedUrl: string,
    refreshHeader?: string,
  ): Promise<{ url: string; reason: string } | null> {
    const trailingBlock = this.consumeLastNavigationBlock(session);
    if (trailingBlock) {
      return trailingBlock;
    }

    const settledUrl = session.page.isClosed() ? '' : session.page.url();
    if (settledUrl && settledUrl !== expectedUrl) {
      const settledDecision = await this.guard.validateUrlWithDns(settledUrl);
      if (!settledDecision.allowed) {
        return {
          url: settledUrl,
          reason: `Secondary navigation blocked: ${settledDecision.reason}`,
        };
      }
    }

    const refreshTarget = extractRefreshHeaderUrl(refreshHeader, expectedUrl);
    if (refreshTarget) {
      if ('malformed' in refreshTarget) {
        return {
          url: refreshTarget.malformed,
          reason: `Blocked malformed Refresh redirect header: "${refreshTarget.malformed}"`,
        };
      }
      const refreshDecision = await this.guard.validateUrlWithDns(refreshTarget.targetUrl);
      if (!refreshDecision.allowed) {
        return {
          url: refreshTarget.targetUrl,
          reason: `Blocked Refresh redirect to "${refreshTarget.targetUrl}": ${refreshDecision.reason}`,
        };
      }
    }

    return null;
  }

  private attachPopupGuard(session: ManagedSession, popup: Page): void {
    let closedByGuard = false;
    let policyBlockInfo: { url: string; reason: string } | null = null;

    const closeBlockedPopup = (blockedUrl: string, reason: string): void => {
      if (closedByGuard) return;
      closedByGuard = true;
      this.publishRedactedEvent({
        sessionId: session.sessionId,
        type: 'action_blocked',
        url: blockedUrl,
        payload: {
          action: session.isPersistent ? 'openWithProfile' : 'openUrl',
          code: 'POLICY_URL_BLOCKED',
          source: 'popup',
          reason,
        },
      });
      if (!popup.isClosed()) {
        void popup.close().catch(() => undefined);
      }
    };

    const resolveRecordedPolicyBlock = async (): Promise<{ url: string; reason: string } | null> => {
      if (policyBlockInfo) return policyBlockInfo;
      const frameBlock = session.blockedFrames.get(popup.mainFrame());
      if (frameBlock) {
        policyBlockInfo = frameBlock;
        return frameBlock;
      }
      if (popup.isClosed()) return null;
      let pageCdp: CDPSession | null = null;
      try {
        pageCdp = await session.context.newCDPSession(popup);
        if (session.blockedFrameIds.size > 0) {
          const { frameTree } = (await pageCdp.send('Page.getFrameTree')) as {
            frameTree?: { frame?: { id?: string } };
          };
          const popupFrameId = frameTree?.frame?.id;
          if (popupFrameId) {
            const cdpBlock = session.blockedFrameIds.get(popupFrameId);
            if (cdpBlock) {
              session.blockedFrameIds.delete(popupFrameId);
              policyBlockInfo = cdpBlock;
              return cdpBlock;
            }
          }
        }
        const navHistory = (await pageCdp.send('Page.getNavigationHistory')) as {
          currentIndex?: number;
          entries?: Array<{ url?: string }>;
        };
        const entries = navHistory.entries ?? [];
        const currentEntry =
          typeof navHistory.currentIndex === 'number'
            ? entries[navHistory.currentIndex]
            : entries[entries.length - 1];
        const attemptedUrl = currentEntry?.url ?? '';
        if (
          attemptedUrl &&
          attemptedUrl !== 'about:blank' &&
          !attemptedUrl.startsWith('chrome-error://')
        ) {
          const decision = await this.guard.validateUrlWithDns(attemptedUrl);
          if (!decision.allowed) {
            const block = {
              url: attemptedUrl,
              reason: `Blocked popup URL "${attemptedUrl}": ${decision.reason}`,
            };
            policyBlockInfo = block;
            return block;
          }
        }
      } catch {
        return null;
      } finally {
        if (pageCdp) {
          await pageCdp.detach().catch(() => undefined);
        }
      }
      return null;
    };

    const checkPopupUrl = async (candidateUrl: string): Promise<void> => {
      if (
        closedByGuard ||
        popup.isClosed() ||
        candidateUrl === '' ||
        candidateUrl === 'about:blank'
      ) {
        return;
      }
      if (candidateUrl.startsWith('chrome-error://')) {
        // Only classify chrome-error:// as a policy violation when this popup was
        // genuinely blocked by our policy (never misclassify ordinary network errors
        // like ERR_CONNECTION_REFUSED on an allowlisted domain).
        const block = await resolveRecordedPolicyBlock();
        if (block) {
          closeBlockedPopup(block.url, block.reason);
        }
        return;
      }
      const decision = await this.guard.validateUrlWithDns(candidateUrl);
      if (!decision.allowed) {
        const reason = `Blocked popup URL "${candidateUrl}": ${decision.reason}`;
        policyBlockInfo = { url: candidateUrl, reason };
        closeBlockedPopup(candidateUrl, reason);
      }
    };

    popup.on('requestfailed', (req) => {
      const reqFrame = safeRequestFrame(req);
      if (
        req.isNavigationRequest() &&
        (reqFrame === undefined || reqFrame === popup.mainFrame())
      ) {
        const errText = req.failure()?.errorText ?? '';
        if (errText.includes('ERR_BLOCKED_BY_CLIENT')) {
          const reason = `Popup navigation blocked by policy (${errText})`;
          policyBlockInfo = { url: req.url(), reason };
          closeBlockedPopup(req.url(), reason);
        }
      }
    });

    popup.on('framenavigated', (frame) => {
      if (frame === popup.mainFrame()) {
        void checkPopupUrl(frame.url());
      }
    });

    void checkPopupUrl(popup.url());
  }

  private async installContextGuard(session: ManagedSession): Promise<void> {
    const recordBlock = (
      blockedUrl: string,
      reason: string,
      options: {
        resourceType?: string;
        isMainFrame: boolean;
        frameId?: string;
        frame?: Frame;
      },
    ): void => {
      const isDocument =
        options.resourceType === undefined || options.resourceType === 'Document';
      if (isDocument) {
        if (options.isMainFrame) {
          session.lastNavigationBlock = { url: blockedUrl, reason };
        }
        if (options.frameId) {
          if (session.blockedFrameIds.size >= 200) {
            const oldestKey = session.blockedFrameIds.keys().next().value;
            if (oldestKey !== undefined) {
              session.blockedFrameIds.delete(oldestKey);
            }
          }
          session.blockedFrameIds.set(options.frameId, { url: blockedUrl, reason });
        }
        if (options.frame) {
          session.blockedFrames.set(options.frame, { url: blockedUrl, reason });
        }
      }
      this.publishRedactedEvent({
        sessionId: session.sessionId,
        type: 'action_blocked',
        url: blockedUrl,
        payload: {
          action: session.isPersistent ? 'openWithProfile' : 'openUrl',
          code: 'POLICY_URL_BLOCKED',
          resourceType: options.resourceType ?? 'unknown',
          reason,
        },
      });
    };

    const browserRef = session.browser ?? session.context.browser();
    if (!this.cdpEndpointUrl && browserRef) {
      const mainFrameId = await this.getPageMainFrameId(session.context, session.page);
      const cdp = await browserRef.newBrowserCDPSession();
      session.cdpSession = cdp;
      cdp.on('Fetch.requestPaused', (rawEvent: unknown) => {
        void (async () => {
          const event = rawEvent as FetchRequestPausedEvent;
          const { requestId } = event;
          const reqUrl = event.request?.url ?? '';
          const isMainFrame = mainFrameId !== null && event.frameId === mainFrameId;
          try {
            if (event.responseErrorReason !== undefined) {
              await cdp
                .send('Fetch.failRequest', {
                  requestId,
                  errorReason: event.responseErrorReason as 'BlockedByClient',
                })
                .catch(() => undefined);
              return;
            }

            if (event.responseStatusCode !== undefined) {
              if (event.responseStatusCode >= 300 && event.responseStatusCode < 400) {
                const locationHeaders = (event.responseHeaders ?? []).filter(
                  (h) => h.name.toLowerCase() === 'location',
                );
                for (const header of locationHeaders) {
                  let resolvedUrl: string;
                  try {
                    resolvedUrl = new URL(header.value, reqUrl).toString();
                  } catch {
                    recordBlock(
                      header.value,
                      `Blocked malformed 3xx redirect Location header: "${header.value}"`,
                      {
                        resourceType: event.resourceType,
                        isMainFrame,
                        frameId: event.frameId,
                      },
                    );
                    await cdp
                      .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
                      .catch(() => undefined);
                    return;
                  }
                  const decision = await this.guard.validateUrlWithDns(resolvedUrl);
                  if (!decision.allowed) {
                    recordBlock(
                      resolvedUrl,
                      `Blocked 3xx redirect to "${resolvedUrl}": ${decision.reason}`,
                      {
                        resourceType: event.resourceType,
                        isMainFrame,
                        frameId: event.frameId,
                      },
                    );
                    await cdp
                      .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
                      .catch(() => undefined);
                    return;
                  }
                }
              }
              await cdp.send('Fetch.continueResponse', { requestId }).catch(() => undefined);
              return;
            }

            const decision = await this.isUrlAllowedForResource(reqUrl, event.resourceType);
            if (!decision.allowed) {
              recordBlock(reqUrl, decision.reason, {
                resourceType: event.resourceType,
                isMainFrame,
                frameId: event.frameId,
              });
              await cdp
                .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
                .catch(() => undefined);
              return;
            }
            await cdp.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
          } catch (error) {
            recordBlock(
              reqUrl,
              `CDP Fetch guard error: ${error instanceof Error ? error.message : String(error)}`,
              {
                resourceType: event.resourceType,
                isMainFrame,
                frameId: event.frameId,
              },
            );
            await cdp
              .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
              .catch(() => undefined);
          }
        })();
      });

      await cdp.send('Fetch.enable', {
        patterns: [
          { urlPattern: '*', requestStage: 'Request' },
          { urlPattern: '*', requestStage: 'Response' },
        ],
      });
    }

    // Defense-in-depth Playwright route interception alongside Browser-level CDP Fetch
    await session.context.route('**/*', async (route: Route) => {
      const req = route.request();
      const reqUrl = req.url();
      const resType = req.resourceType() === 'document' ? 'Document' : req.resourceType();
      const reqFrame = safeRequestFrame(req);
      const isMainFrame =
        req.isNavigationRequest() &&
        reqFrame !== undefined &&
        reqFrame === session.page.mainFrame();
      try {
        const decision = await this.isUrlAllowedForResource(reqUrl, resType);
        if (!decision.allowed) {
          recordBlock(reqUrl, decision.reason, {
            resourceType: resType,
            isMainFrame,
            frame: reqFrame,
          });
          await route.abort('blockedbyclient').catch(() => undefined);
          return;
        }
        await route.continue().catch(() => undefined);
      } catch (error) {
        recordBlock(
          reqUrl,
          `Route guard error: ${error instanceof Error ? error.message : String(error)}`,
          {
            resourceType: resType,
            isMainFrame,
            frame: reqFrame,
          },
        );
        await route.abort('blockedbyclient').catch(() => undefined);
      }
    });

    // PR3A2-R2-N01: Playwright routes WebSockets in document frames through an init script.
    // DedicatedWorker has its own WebSocket constructor. Browser-level CDP Fetch/HTTP
    // routing provides no WebSocket handshake interception for that worker.
    await session.context.routeWebSocket('**/*', async (ws: WebSocketRoute) => {
      const wsUrl = ws.url();
      const rejectWs = async (reason: string): Promise<void> => {
        this.publishRedactedEvent({
          sessionId: session.sessionId,
          type: 'action_blocked',
          url: wsUrl,
          payload: {
            action: session.isPersistent ? 'openWithProfile' : 'openUrl',
            code: 'POLICY_URL_BLOCKED',
            source: 'websocket',
            reason,
          },
        });
        await ws
          .close({ code: 1008, reason: 'Blocked by URL policy' })
          .catch(() => undefined);
      };

      try {
        let parsed: URL;
        try {
          parsed = new URL(wsUrl);
        } catch {
          await rejectWs(`Invalid WebSocket URL "${wsUrl}"`);
          return;
        }
        if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
          await rejectWs(`Unsupported WebSocket protocol "${parsed.protocol}"`);
          return;
        }
        parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
        const decision = await this.guard.validateUrlWithDns(parsed.toString());
        if (!decision.allowed) {
          await rejectWs(`Blocked WebSocket "${wsUrl}": ${decision.reason}`);
          return;
        }
        ws.connectToServer();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await rejectWs(`WebSocket guard error for "${wsUrl}": ${msg}`);
      }
    });

    session.context.on('page', (popup) => {
      if (popup !== session.page) {
        this.attachPopupGuard(session, popup);
      }
    });
  }

  private rememberSensitiveValue(session: ManagedSession, rawValue: string): void {
    if (rawValue.length < 4 || session.knownSensitiveValues.includes(rawValue)) return;
    session.knownSensitiveValues.push(rawValue);
    if (session.knownSensitiveValues.length > MAX_KNOWN_SENSITIVE_VALUES) {
      session.knownSensitiveValues.shift();
    }
  }

  private redactPlaywrightError(
    error: unknown,
    session?: ManagedSession,
    extraSecrets?: readonly string[],
  ): Error {
    const secrets = [
      ...(session?.knownSensitiveValues ?? []),
      ...(extraSecrets ?? []),
    ];
    const scrub = (text: string): string => {
      const withExtra =
        extraSecrets && extraSecrets.length > 0
          ? this.guard.scrubSensitiveText(text, [...extraSecrets])
          : text;
      return this.guard.redactSensitiveText(withExtra, secrets);
    };
    const rawMsg = error instanceof Error ? error.message : String(error);
    const sanitized = new Error(scrub(rawMsg));
    if (error instanceof Error) {
      sanitized.name = error.name;
      if (error.stack) {
        sanitized.stack = scrub(error.stack);
      }
    }
    return sanitized;
  }

  private redactElementSemantics(
    element: ElementSemantics,
    session?: ManagedSession,
  ): ElementSemantics {
    const secrets = session?.knownSensitiveValues;
    return {
      ...element,
      accessibleName: this.guard.redactSensitiveText(element.accessibleName, secrets),
      textSnippet: this.guard.redactSensitiveText(element.textSnippet, secrets),
    };
  }

  private publishRedactedEvent(
    event: Omit<BrowserOpsDrawerEvent, 'eventId' | 'timestamp'>,
    session?: ManagedSession,
  ): void {
    const secrets = (session ?? this.sessions.get(event.sessionId))?.knownSensitiveValues;
    const payload: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(event.payload)) {
      if (typeof val === 'string') {
        if (EVENT_URL_KEYS.has(key)) {
          payload[key] = this.guard.redactSensitiveUrl(val);
        } else if (EVENT_TEXT_KEYS.has(key)) {
          payload[key] = this.guard.redactSensitiveText(val, secrets);
        } else if (key === 'location') {
          const lineIdx = val.lastIndexOf(':');
          payload[key] =
            lineIdx > 0 && /^\d+$/.test(val.slice(lineIdx + 1))
              ? `${this.guard.redactSensitiveUrl(val.slice(0, lineIdx))}${val.slice(lineIdx)}`
              : this.guard.redactSensitiveText(val, secrets);
        } else {
          payload[key] = val;
        }
      } else if (key === 'indicators' && Array.isArray(val)) {
        payload[key] = val.map((item) =>
          typeof item === 'string' ? this.guard.redactSensitiveText(item, secrets) : item,
        );
      } else if (key === 'elementSemantics' && val && typeof val === 'object') {
        const sem = val as ElementSemantics;
        payload[key] = {
          ...sem,
          accessibleName:
            typeof sem.accessibleName === 'string'
              ? this.guard.redactSensitiveText(sem.accessibleName, secrets)
              : sem.accessibleName,
          textSnippet:
            typeof sem.textSnippet === 'string'
              ? this.guard.redactSensitiveText(sem.textSnippet, secrets)
              : sem.textSnippet,
        };
      } else {
        payload[key] = val;
      }
    }
    this.events.publish({
      ...event,
      url: this.guard.redactSensitiveUrl(event.url),
      payload,
    });
  }

  private attachPageObservers(session: ManagedSession): void {
    const { sessionId, page } = session;

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const loc = msg.location();
        const entry: ConsoleErrorEntry = {
          timestamp: new Date().toISOString(),
          type: 'console.error',
          message: this.guard.redactSensitiveText(msg.text(), session.knownSensitiveValues).slice(0, 500),
          location: loc.url ? `${this.guard.redactSensitiveUrl(loc.url)}:${loc.lineNumber}` : null,
        };
        session.consoleErrors.push(entry);
        if (session.consoleErrors.length > MAX_CONSOLE_ERRORS_STORED) session.consoleErrors.shift();
        session.updatedAt = entry.timestamp;
        this.publishRedactedEvent({ sessionId, type: 'console_error', url: page.url(), payload: { ...entry } }, session);
      }
    });

    page.on('pageerror', (err) => {
      const entry: ConsoleErrorEntry = {
        timestamp: new Date().toISOString(),
        type: 'pageerror',
        message: this.guard.redactSensitiveText(err.message, session.knownSensitiveValues).slice(0, 500),
        location: null,
      };
      session.consoleErrors.push(entry);
      if (session.consoleErrors.length > MAX_CONSOLE_ERRORS_STORED) session.consoleErrors.shift();
      session.updatedAt = entry.timestamp;
      this.publishRedactedEvent({ sessionId, type: 'console_error', url: page.url(), payload: { ...entry } }, session);
    });

    page.on('requestfailed', (req) => {
      const entry: NetworkFailureEntry = {
        timestamp: new Date().toISOString(),
        url: this.guard.redactSensitiveUrl(req.url()).slice(0, 512),
        method: req.method(),
        status: null,
        failureText: this.guard.redactSensitiveText(req.failure()?.errorText ?? 'request_failed', session.knownSensitiveValues),
      };
      session.networkFailures.push(entry);
      if (session.networkFailures.length > MAX_NETWORK_FAILURES_STORED) session.networkFailures.shift();
      session.updatedAt = entry.timestamp;
      this.publishRedactedEvent({ sessionId, type: 'network_failure', url: page.url(), payload: { ...entry } }, session);
    });

    page.on('response', (res) => {
      if (res.status() >= 400) {
        const entry: NetworkFailureEntry = {
          timestamp: new Date().toISOString(),
          url: this.guard.redactSensitiveUrl(res.url()).slice(0, 512),
          method: res.request().method(),
          status: res.status(),
          failureText: this.guard.redactSensitiveText(`HTTP ${res.status()} ${res.statusText()}`.trim(), session.knownSensitiveValues),
        };
        session.networkFailures.push(entry);
        if (session.networkFailures.length > MAX_NETWORK_FAILURES_STORED) session.networkFailures.shift();
        session.updatedAt = entry.timestamp;
        this.publishRedactedEvent({ sessionId, type: 'network_failure', url: page.url(), payload: { ...entry } }, session);
      }
    });
  }

  private createManagedSession(params: {
    sessionId: string;
    browser: Browser | null;
    context: BrowserContext;
    page: Page;
    ownsBrowser: boolean;
    isPersistent: boolean;
    profileId: ProfileId | null;
    profileLockLease: ProfileLockLease | null;
    artifactDir: string;
  }): ManagedSession {
    let releasePromise: Promise<void> | null = null;
    const session: ManagedSession = {
      sessionId: params.sessionId,
      browser: params.browser,
      context: params.context,
      page: params.page,
      ownsBrowser: params.ownsBrowser,
      isPersistent: params.isPersistent,
      profileId: params.profileId,
      profileLockLease: params.profileLockLease,
      cdpSession: null,
      lastNavigationBlock: null,
      blockedFrameIds: new Map(),
      blockedFrames: new WeakMap(),
      releasePersistentResources: () => {
        if (!releasePromise) {
          releasePromise = (async () => {
            session.status = 'closed';
            session.blockedFrameIds.clear();
            session.knownSensitiveValues.length = 0;
            if (this.sessions.get(session.sessionId) === session) {
              this.sessions.delete(session.sessionId);
            }
            const cdp = session.cdpSession;
            session.cdpSession = null;
            if (cdp) {
              await cdp.detach().catch(() => undefined);
            }
            const lease = session.profileLockLease;
            session.profileLockLease = null;
            if (lease) {
              await this.profileManager.releaseProfileLock(lease).catch(() => undefined);
            }
          })();
        }
        return releasePromise;
      },
      artifactDir: params.artifactDir,
      screenshotSeq: 0,
      viewport: { ...this.defaultViewport },
      status: 'active',
      latestScreenshot: null,
      consoleErrors: [],
      networkFailures: [],
      actionTrace: [],
      knownSensitiveValues: [],
      pendingHumanConfirmation: null,
      captchaPaused: false,
      updatedAt: new Date().toISOString(),
    };
    return session;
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

  private async ensureSession(
    sessionId: string,
    traceId: string,
  ): Promise<{ session: ManagedSession } | { error: ProfileErrorResult }> {
    if (this.pendingSessionIds.has(sessionId)) {
      return {
        error: {
          ok: false,
          code: 'SESSION_ALREADY_ACTIVE',
          message: `Session "${sessionId}" is already starting`,
          action: 'openUrl',
          sessionId,
          traceId,
        },
      };
    }

    const existing = this.sessions.get(sessionId);
    if (existing && existing.status !== 'closed') {
      return { session: existing };
    }

    this.pendingSessionIds.add(sessionId);
    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    let createdSession: ManagedSession | null = null;
    let ownsBrowser = true;
    let sessionRegistered = false;

    try {
      const sessionArtifactDir = path.join(
        this.artifactRootDir,
        sanitizeFileSegment(sessionId),
      );
      const [disjointSession, disjointRoot] = await Promise.all([
        assertDisjointPaths(sessionArtifactDir, this.profileRootDir),
        assertDisjointPaths(this.artifactRootDir, this.profileRootDir),
      ]);
      if (!disjointSession.ok) {
        return {
          error: {
            ...disjointSession,
            action: 'openUrl',
            sessionId,
            traceId,
          },
        };
      }
      if (!disjointRoot.ok) {
        return {
          error: {
            ...disjointRoot,
            action: 'openUrl',
            sessionId,
            traceId,
          },
        };
      }

      await fs.mkdir(sessionArtifactDir, { recursive: true });

      if (this.cdpEndpointUrl) {
        browser = await chromium.connectOverCDP(this.cdpEndpointUrl);
        ownsBrowser = false;
      } else {
        browser = await chromium.launch({
          headless: this.headless,
          executablePath: this.executablePath,
          args: [
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-gpu',
            ...this.launchArgs,
          ],
        });
      }

      context = await browser.newContext({
        viewport: this.defaultViewport,
        locale: this.locale,
        timezoneId: this.timezoneId,
        serviceWorkers: 'block',
      });

      const page = await context.newPage();

      const session = this.createManagedSession({
        sessionId,
        browser,
        context,
        page,
        ownsBrowser,
        isPersistent: false,
        profileId: null,
        profileLockLease: null,
        artifactDir: sessionArtifactDir,
      });
      createdSession = session;

      await this.installContextGuard(session);
      this.attachPageObservers(session);
      context.on('close', () => {
        void session.releasePersistentResources();
      });

      this.sessions.set(sessionId, session);
      sessionRegistered = true;
      this.publishRedactedEvent({
        sessionId,
        type: 'session_opened',
        url: 'about:blank',
        payload: {
          viewport: session.viewport,
          mode: this.cdpEndpointUrl ? 'cdp' : 'playwright_local',
          profileId: null,
        },
      });

      return { session };
    } finally {
      this.pendingSessionIds.delete(sessionId);
      if (!sessionRegistered) {
        const cdp = createdSession?.cdpSession ?? null;
        if (cdp && createdSession) {
          createdSession.cdpSession = null;
          await cdp.detach().catch(() => undefined);
        }
        if (context) {
          await context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
          await context.close().catch(() => undefined);
        }
        if (ownsBrowser && browser) {
          await browser.close().catch(() => undefined);
        }
      }
    }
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
          reason: `No active browser session found for sessionId "${sessionId}". Call openUrl or openWithProfile first.`,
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
    const secrets = session.knownSensitiveValues;
    let metadata: Record<string, string | number | boolean | null> | undefined;
    if (entry.metadata) {
      metadata = {};
      for (const [k, v] of Object.entries(entry.metadata)) {
        metadata[k] =
          typeof v === 'string' &&
          k !== 'sha256' &&
          k !== 'screenshotSha256' &&
          k !== 'preActionScreenshotSha256'
            ? this.guard.redactSensitiveText(v, secrets)
            : v;
      }
    }
    const full: ActionTraceEntry = {
      ...entry,
      url: this.guard.redactSensitiveUrl(entry.url),
      ...(entry.selector !== undefined
        ? { selector: this.guard.redactSensitiveText(entry.selector, secrets) }
        : {}),
      summary: this.guard.redactSensitiveText(entry.summary, secrets),
      ...(metadata !== undefined ? { metadata } : {}),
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

    let pngBuffer: Buffer;
    try {
      pngBuffer = await session.page.screenshot({
        fullPage: kind === 'full_page',
        type: 'png',
      });
    } catch (error) {
      throw this.redactPlaywrightError(error, session);
    }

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
      url: this.guard.redactSensitiveUrl(session.page.url()),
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

    this.publishRedactedEvent({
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

  protected async probeCaptcha(
    session: ManagedSession,
    action: BrowserPrimitiveName,
    traceId: string,
    startedAt: number,
    options: { captureScreenshot?: boolean } = {},
  ): Promise<CaptchaHumanTakeoverResult | null> {
    let probe: CaptchaPageProbeInput;
    try {
      probe = await session.page.evaluate(() => {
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
    } catch (error) {
      throw this.redactPlaywrightError(error, session);
    }

    const result = this.guard.detectCaptcha(probe);
    if (!result.detected) {
      session.captchaPaused = false;
      return null;
    }

    session.captchaPaused = true;
    session.status = 'paused_captcha';
    const captureScreenshot = options.captureScreenshot ?? true;
    const screenshot = captureScreenshot
      ? await this.captureScreenshotArtifact(session, 'viewport', 'captcha-pause', false)
      : null;

    const message =
      'CAPTCHA or anti-bot human verification detected. Automation paused immediately; human takeover required (bypass forbidden).';
    const redactedUrl = this.guard.redactSensitiveUrl(session.page.url());
    const redactedIndicators = result.indicators.map((ind) =>
      this.guard.redactSensitiveText(ind, session.knownSensitiveValues),
    );

    this.recordTrace(session, {
      traceId,
      action,
      status: 'paused_captcha',
      durationMs: Date.now() - startedAt,
      url: redactedUrl,
      summary: `${message} [${redactedIndicators.join(', ')}]`,
      redacted: false,
      metadata: {
        indicatorCount: redactedIndicators.length,
        screenshotSha256: screenshot ? screenshot.sha256 : null,
      },
    });

    this.publishRedactedEvent(
      {
        sessionId: session.sessionId,
        type: 'captcha_detected',
        url: redactedUrl,
        payload: {
          action,
          indicators: redactedIndicators,
          screenshotPath: screenshot ? screenshot.path : null,
          screenshotSha256: screenshot ? screenshot.sha256 : null,
          message,
        },
      },
      session,
    );

    return {
      ok: false,
      code: 'CAPTCHA_HUMAN_TAKEOVER_REQUIRED',
      action,
      sessionId: session.sessionId,
      url: redactedUrl,
      indicators: redactedIndicators,
      message,
      preActionScreenshot: screenshot,
      traceId,
    };
  }

  private async inspectElementSemantics(
    page: Page,
    selector: string,
    timeoutMs: number,
    session?: ManagedSession,
  ): Promise<ElementSemantics> {
    const locator = page.locator(selector).first();
    let raw: {
      semantics: Omit<ElementSemantics, 'isSensitiveInput'>;
      desc: SensitiveFieldDescriptor;
    };
    try {
      await locator.waitFor({ state: 'attached', timeout: timeoutMs });
      raw = await locator.evaluate((el) => {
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

        const attributes: Record<string, string> = {};
        for (const attr of Array.from(el.attributes)) {
          attributes[attr.name] = attr.value;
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

        return {
          semantics: {
            tagName,
            role: inferredRole,
            type: typeAttr,
            accessibleName,
            textSnippet: textContent.slice(0, 160),
            inForm: el.closest('form') !== null,
            disabled,
            visible,
          },
          desc: {
            tagName,
            type: typeAttr,
            autocomplete: autocompleteAttr,
            name: nameAttr,
            id: idAttr,
            ariaLabel,
            placeholder: placeholderAttr,
            associatedLabel,
            attributes,
          },
        };
      });
    } catch (error) {
      throw this.redactPlaywrightError(error, session);
    }

    return {
      ...raw.semantics,
      isSensitiveInput: this.guard.isSensitiveFieldDescriptor({ ...raw.desc, selector }),
    };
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
      this.publishRedactedEvent({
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
        targetUrl: this.guard.redactSensitiveUrl(input.url),
        reason: this.guard.redactSensitiveText(policyDecision.reason),
        traceId,
      };
    }

    const ensured = await this.ensureSession(input.sessionId, traceId);
    if ('error' in ensured) {
      return ensured.error;
    }
    const { session } = ensured;
    session.lastNavigationBlock = null;
    this.publishRedactedEvent({
      sessionId: input.sessionId,
      type: 'action_started',
      url: input.url,
      payload: { action: 'openUrl', waitUntil: input.waitUntil ?? 'domcontentloaded' },
    });

    const blockOpenUrl = async (
      blockedUrl: string,
      blockedReason: string,
      summaryPrefix: string,
    ): Promise<PolicyBlockedResult> => {
      const safeUrl = this.guard.redactSensitiveUrl(blockedUrl);
      const safeReason = this.guard.redactSensitiveText(
        blockedReason,
        session.knownSensitiveValues,
      );
      await this.resetPageToBlank(session.page);
      this.recordTrace(session, {
        traceId,
        action: 'openUrl',
        status: 'blocked_policy',
        durationMs: Date.now() - startedAt,
        url: safeUrl,
        summary: `${summaryPrefix}: ${safeReason}`,
        redacted: false,
      });
      this.publishRedactedEvent({
        sessionId: input.sessionId,
        type: 'action_blocked',
        url: safeUrl,
        payload: {
          action: 'openUrl',
          code: 'POLICY_URL_BLOCKED',
          reason: safeReason,
        },
      });
      return {
        ok: false,
        code: 'POLICY_URL_BLOCKED',
        action: 'openUrl',
        sessionId: input.sessionId,
        targetUrl: safeUrl,
        reason: safeReason,
        traceId,
      };
    };

    let response;
    try {
      response = await session.page.goto(input.url, {
        waitUntil: input.waitUntil ?? 'domcontentloaded',
        timeout: input.timeoutMs ?? this.defaultTimeoutMs,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const isDirectPolicyBlock = errMsg.includes('ERR_BLOCKED_BY_CLIENT');
      const isInterruptedByPolicyBlock =
        errMsg.includes('interrupted by another navigation') &&
        session.lastNavigationBlock !== null;
      if (isDirectPolicyBlock || isInterruptedByPolicyBlock) {
        const navBlock = this.consumeLastNavigationBlock(session);
        return blockOpenUrl(
          navBlock?.url ?? input.url,
          navBlock?.reason ?? 'Navigation blocked by URL policy (ERR_BLOCKED_BY_CLIENT)',
          'Blocked navigation/redirect',
        );
      }
      throw this.redactPlaywrightError(error, session);
    }

    const finalUrl = session.page.url();
    const postDecision = await this.guard.validateUrlWithDns(finalUrl);
    if (!postDecision.allowed) {
      const navBlock = this.consumeLastNavigationBlock(session);
      const blockedUrl =
        finalUrl.startsWith('chrome-error://') && navBlock ? navBlock.url : finalUrl;
      const blockedReason =
        finalUrl.startsWith('chrome-error://') && navBlock
          ? navBlock.reason
          : `Redirect destination blocked: ${postDecision.reason}`;
      return blockOpenUrl(blockedUrl, blockedReason, 'Blocked post-redirect URL');
    }

    let captchaPause: CaptchaHumanTakeoverResult | null;
    let title: string;
    try {
      captchaPause = await this.probeCaptcha(session, 'openUrl', traceId, startedAt);
      if (captchaPause) {
        return captchaPause;
      }
      title = await session.page.title();
    } catch (error) {
      const blocked = this.classifyPostNavigationBlockError(session, error);
      if (blocked) {
        return blockOpenUrl(blocked.url, blocked.reason, 'Blocked secondary navigation');
      }
      throw this.redactPlaywrightError(error, session);
    }

    const postSecondaryBlock = await this.checkPostNavigationSecondaryBlock(
      session,
      finalUrl,
      response?.headers()?.['refresh'],
    );
    if (postSecondaryBlock) {
      return blockOpenUrl(
        postSecondaryBlock.url,
        postSecondaryBlock.reason,
        'Blocked secondary navigation',
      );
    }

    session.status = 'active';
    session.pendingHumanConfirmation = null;
    const durationMs = Date.now() - startedAt;

    const redactedFinalUrl = this.guard.redactSensitiveUrl(finalUrl);
    const safeTitle = this.guard.redactSensitiveText(title, session.knownSensitiveValues);

    this.recordTrace(session, {
      traceId,
      action: 'openUrl',
      status: 'succeeded',
      durationMs,
      url: redactedFinalUrl,
      summary: `Opened ${redactedFinalUrl} (${safeTitle || 'untitled'})`,
      redacted: false,
      metadata: { httpStatus: response?.status() ?? null },
    });

    this.publishRedactedEvent({
      sessionId: input.sessionId,
      type: 'navigation',
      url: redactedFinalUrl,
      payload: { title: safeTitle, httpStatus: response?.status() ?? null, durationMs },
    });

    return {
      ok: true,
      action: 'openUrl',
      sessionId: input.sessionId,
      url: redactedFinalUrl,
      title: safeTitle,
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
    const element = await this.inspectElementSemantics(
      session.page,
      input.selector,
      timeout,
      session,
    );

    const evaluation = this.guard.evaluateAction({
      sessionId: input.sessionId,
      action: 'click',
      targetUrl: urlBefore,
      selector: input.selector,
      element,
      requireHumanConfirm: input.requireHumanConfirm,
      risk: input.risk,
      humanConfirmationReceipt: input.humanConfirmationReceipt,
      extraSecrets: session.knownSensitiveValues,
    });

    const redactedUrlBefore = this.guard.redactSensitiveUrl(urlBefore);
    const safeSelector = this.guard.redactSensitiveText(
      input.selector,
      session.knownSensitiveValues,
    );

    if (evaluation.decision === 'needs_human_confirmation') {
      const preActionScreenshot = await this.captureScreenshotArtifact(
        session,
        'viewport',
        'pre-confirm-click',
        false,
      );
      const safeElement = this.redactElementSemantics(element, session);
      const safeReason = this.guard.redactSensitiveText(
        evaluation.reason,
        session.knownSensitiveValues,
      );
      session.status = 'waiting_human_confirmation';
      session.pendingHumanConfirmation = {
        targetUrl: redactedUrlBefore,
        selector: safeSelector,
        reason: safeReason,
        requestedAt: new Date().toISOString(),
      };

      this.recordTrace(session, {
        traceId,
        action: 'click',
        status: 'needs_human_confirmation',
        durationMs: Date.now() - startedAt,
        url: redactedUrlBefore,
        selector: safeSelector,
        summary: `Paused click on "${safeElement.accessibleName || safeSelector}": human confirmation required`,
        redacted: false,
        metadata: {
          signals: evaluation.matchedSignals.join(','),
          preActionScreenshotSha256: preActionScreenshot.sha256,
        },
      });

      this.publishRedactedEvent({
        sessionId: input.sessionId,
        type: 'human_confirmation_required',
        url: redactedUrlBefore,
        payload: {
          action: 'click',
          selector: safeSelector,
          reason: safeReason,
          matchedSignals: evaluation.matchedSignals,
          elementSemantics: safeElement,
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
        targetUrl: redactedUrlBefore,
        selector: safeSelector,
        riskLevel: 'irreversible',
        reason: safeReason,
        matchedSignals: evaluation.matchedSignals,
        elementSemantics: safeElement,
        preActionScreenshot,
        requiredConfirmationPayload: {
          sessionId: input.sessionId,
          action: 'click',
          targetUrl: this.guard.formatConfirmationTargetUrl(urlBefore),
          selector: this.guard.formatConfirmationSelector(
            input.selector,
            session.knownSensitiveValues,
          ),
        },
        traceId,
      };
    }

    if (evaluation.decision === 'invalid_receipt') {
      const safeReason = this.guard.redactSensitiveText(
        evaluation.reason,
        session.knownSensitiveValues,
      );
      this.recordTrace(session, {
        traceId,
        action: 'click',
        status: 'blocked_policy',
        durationMs: Date.now() - startedAt,
        url: redactedUrlBefore,
        selector: safeSelector,
        summary: `Rejected click: ${safeReason}`,
        redacted: false,
      });
      this.publishRedactedEvent({
        sessionId: input.sessionId,
        type: 'action_blocked',
        url: redactedUrlBefore,
        payload: {
          action: 'click',
          code: 'INVALID_CONFIRMATION_RECEIPT',
          reason: safeReason,
        },
      });
      return {
        ok: false,
        code: 'INVALID_CONFIRMATION_RECEIPT',
        action: 'click',
        sessionId: input.sessionId,
        targetUrl: redactedUrlBefore,
        reason: safeReason,
        traceId,
      };
    }

    this.publishRedactedEvent({
      sessionId: input.sessionId,
      type: 'action_started',
      url: redactedUrlBefore,
      payload: { action: 'click', selector: safeSelector },
    });

    try {
      await session.page.locator(input.selector).first().click({ timeout });
    } catch (error) {
      throw this.redactPlaywrightError(error, session);
    }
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
        targetUrl: this.guard.redactSensitiveUrl(urlAfter),
        reason: `Click navigated to blocked URL: ${this.guard.redactSensitiveText(postUrlCheck.reason)}`,
        traceId,
      };
    }

    const captchaAfter = await this.probeCaptcha(session, 'click', traceId, startedAt);
    if (captchaAfter) {
      return captchaAfter;
    }

    const durationMs = Date.now() - startedAt;
    const redactedUrlAfter = this.guard.redactSensitiveUrl(urlAfter);
    this.recordTrace(session, {
      traceId,
      action: 'click',
      status: 'succeeded',
      durationMs,
      url: redactedUrlAfter,
      selector: safeSelector,
      summary: `Clicked "${element.accessibleName || safeSelector}"`,
      redacted: false,
      metadata: {
        confirmedByReceiptId: evaluation.confirmedByReceiptId,
      },
    });

    this.publishRedactedEvent({
      sessionId: input.sessionId,
      type: 'action_completed',
      url: redactedUrlAfter,
      payload: {
        action: 'click',
        selector: safeSelector,
        urlBefore: redactedUrlBefore,
        urlAfter: redactedUrlAfter,
        confirmedByReceiptId: evaluation.confirmedByReceiptId,
        durationMs,
      },
    });

    return {
      ok: true,
      action: 'click',
      sessionId: input.sessionId,
      selector: safeSelector,
      urlBefore: redactedUrlBefore,
      urlAfter: redactedUrlAfter,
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
    const element = await this.inspectElementSemantics(
      session.page,
      input.selector,
      timeout,
      session,
    );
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
    if (isSensitive) {
      this.rememberSensitiveValue(session, input.value);
    }
    const { value: loggedValue, redacted } = this.guard.redactValue(input.value, isSensitive);
    const safeLoggedValue = redacted
      ? loggedValue
      : this.guard.redactSensitiveText(loggedValue, session.knownSensitiveValues);
    const safeSelector = this.guard.redactSensitiveText(
      input.selector,
      session.knownSensitiveValues,
    );
    const redactedCurrentUrl = this.guard.redactSensitiveUrl(currentUrl);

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
      extraSecrets: session.knownSensitiveValues,
    });

    if (evaluation.decision === 'needs_human_confirmation') {
      const preActionScreenshot = await this.captureScreenshotArtifact(
        session,
        'viewport',
        'pre-confirm-fill',
        false,
      );
      const safeElement = this.redactElementSemantics(element, session);
      const safeReason = this.guard.redactSensitiveText(
        evaluation.reason,
        session.knownSensitiveValues,
      );
      session.status = 'waiting_human_confirmation';
      session.pendingHumanConfirmation = {
        targetUrl: redactedCurrentUrl,
        selector: safeSelector,
        reason: safeReason,
        requestedAt: new Date().toISOString(),
      };
      return {
        ok: false,
        code: 'NEEDS_HUMAN_CONFIRMATION',
        action: 'fill',
        sessionId: input.sessionId,
        targetUrl: redactedCurrentUrl,
        selector: safeSelector,
        riskLevel: 'irreversible',
        reason: safeReason,
        matchedSignals: evaluation.matchedSignals,
        elementSemantics: safeElement,
        preActionScreenshot,
        requiredConfirmationPayload: {
          sessionId: input.sessionId,
          action: 'fill',
          targetUrl: this.guard.formatConfirmationTargetUrl(currentUrl),
          selector: this.guard.formatConfirmationSelector(
            input.selector,
            session.knownSensitiveValues,
          ),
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
        targetUrl: redactedCurrentUrl,
        reason: this.guard.redactSensitiveText(evaluation.reason, session.knownSensitiveValues),
        traceId,
      };
    }

    this.publishRedactedEvent({
      sessionId: input.sessionId,
      type: 'action_started',
      url: redactedCurrentUrl,
      payload: { action: 'fill', selector: safeSelector, redacted },
    });

    try {
      await session.page.locator(input.selector).first().fill(input.value, { timeout });
    } catch (err) {
      throw this.redactPlaywrightError(err, session, isSensitive ? [input.value] : undefined);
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
      selector: safeSelector,
      summary: `Filled ${safeSelector} with ${safeLoggedValue}`,
      redacted,
      metadata: {
        loggedValue: safeLoggedValue,
        redacted,
      },
    });

    this.publishRedactedEvent({
      sessionId: input.sessionId,
      type: 'action_completed',
      url: session.page.url(),
      payload: {
        action: 'fill',
        selector: safeSelector,
        loggedValue: safeLoggedValue,
        redacted,
        durationMs,
      },
    });

    return {
      ok: true,
      action: 'fill',
      sessionId: input.sessionId,
      selector: safeSelector,
      redacted,
      loggedValue: safeLoggedValue,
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
    const element = await this.inspectElementSemantics(
      session.page,
      input.selector,
      timeout,
      session,
    );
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
    if (isSensitive) {
      this.rememberSensitiveValue(session, input.text);
    }
    const { value: loggedText, redacted } = this.guard.redactValue(input.text, isSensitive);
    const safeLoggedText = redacted
      ? loggedText
      : this.guard.redactSensitiveText(loggedText, session.knownSensitiveValues);
    const safeSelector = this.guard.redactSensitiveText(
      input.selector,
      session.knownSensitiveValues,
    );
    const redactedCurrentUrl = this.guard.redactSensitiveUrl(currentUrl);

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
      extraSecrets: session.knownSensitiveValues,
    });

    if (evaluation.decision === 'needs_human_confirmation') {
      const preActionScreenshot = await this.captureScreenshotArtifact(
        session,
        'viewport',
        'pre-confirm-type',
        false,
      );
      const safeElement = this.redactElementSemantics(element, session);
      const safeReason = this.guard.redactSensitiveText(
        evaluation.reason,
        session.knownSensitiveValues,
      );
      session.status = 'waiting_human_confirmation';
      session.pendingHumanConfirmation = {
        targetUrl: redactedCurrentUrl,
        selector: safeSelector,
        reason: safeReason,
        requestedAt: new Date().toISOString(),
      };
      return {
        ok: false,
        code: 'NEEDS_HUMAN_CONFIRMATION',
        action: 'type',
        sessionId: input.sessionId,
        targetUrl: redactedCurrentUrl,
        selector: safeSelector,
        riskLevel: 'irreversible',
        reason: safeReason,
        matchedSignals: evaluation.matchedSignals,
        elementSemantics: safeElement,
        preActionScreenshot,
        requiredConfirmationPayload: {
          sessionId: input.sessionId,
          action: 'type',
          targetUrl: this.guard.formatConfirmationTargetUrl(currentUrl),
          selector: this.guard.formatConfirmationSelector(
            input.selector,
            session.knownSensitiveValues,
          ),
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
        targetUrl: redactedCurrentUrl,
        reason: this.guard.redactSensitiveText(evaluation.reason, session.knownSensitiveValues),
        traceId,
      };
    }

    this.publishRedactedEvent({
      sessionId: input.sessionId,
      type: 'action_started',
      url: redactedCurrentUrl,
      payload: { action: 'type', selector: safeSelector, delayMs, redacted },
    });

    try {
      const locator = session.page.locator(input.selector).first();
      await locator.click({ timeout });
      await locator.pressSequentially(input.text, { delay: delayMs, timeout });
    } catch (err) {
      throw this.redactPlaywrightError(err, session, isSensitive ? [input.text] : undefined);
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
      selector: safeSelector,
      summary: `Typed ${safeLoggedText} into ${safeSelector}`,
      redacted,
      metadata: {
        loggedText: safeLoggedText,
        delayMs,
        redacted,
      },
    });

    this.publishRedactedEvent({
      sessionId: input.sessionId,
      type: 'action_completed',
      url: session.page.url(),
      payload: {
        action: 'type',
        selector: safeSelector,
        loggedText: safeLoggedText,
        delayMs,
        redacted,
        durationMs,
      },
    });

    return {
      ok: true,
      action: 'type',
      sessionId: input.sessionId,
      selector: safeSelector,
      delayMs,
      redacted,
      loggedText: safeLoggedText,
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

    try {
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
    } catch (error) {
      throw this.redactPlaywrightError(error, session);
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
        targetUrl: this.guard.redactSensitiveUrl(currentUrl),
        reason: `Page transitioned to blocked URL during wait: ${this.guard.redactSensitiveText(postCheck.reason)}`,
        traceId,
      };
    }

    const captchaPause = await this.probeCaptcha(session, 'waitFor', traceId, startedAt);
    if (captchaPause) {
      return captchaPause;
    }

    const durationMs = Date.now() - startedAt;
    const safeSelector = input.selector
      ? this.guard.redactSensitiveText(input.selector, session.knownSensitiveValues)
      : null;
    this.recordTrace(session, {
      traceId,
      action: 'waitFor',
      status: 'succeeded',
      durationMs,
      url: currentUrl,
      selector: safeSelector ?? undefined,
      summary: safeSelector
        ? `Waited for ${safeSelector} (${input.state ?? 'visible'})`
        : `Waited for ${input.loadState ?? 'timeout'}`,
      redacted: false,
    });

    return {
      ok: true,
      action: 'waitFor',
      sessionId: input.sessionId,
      selector: safeSelector,
      state: input.selector ? (input.state ?? 'visible') : null,
      loadState: input.loadState ?? null,
      currentUrl: this.guard.redactSensitiveUrl(currentUrl),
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

    let extracted;
    try {
      extracted = await session.page.evaluate(
        ({ limit, maxLen }) => {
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
            '[contenteditable=""]',
            '[contenteditable="plaintext-only"]',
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

          function extractDescriptor(el: Element, selector: string): {
            desc: SensitiveFieldDescriptor;
            ariaLabel: string;
            labelText: string;
            placeholder: string;
            nameAttr: string;
            typeAttr: string | null;
            roleAttr: string | null;
          } {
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

            const attributes: Record<string, string> = {};
            for (const attr of Array.from(el.attributes)) {
              attributes[attr.name] = attr.value;
            }

            return {
              desc: {
                tagName,
                type: typeAttr,
                autocomplete: autocompleteAttr,
                name: nameAttr,
                id: idAttr,
                ariaLabel,
                placeholder,
                associatedLabel: labelText,
                selector,
                attributes,
              },
              ariaLabel,
              labelText,
              placeholder,
              nameAttr,
              typeAttr,
              roleAttr,
            };
          }

          // Collect all contenteditable elements independently of maxElements limit so
          // both descendants and textExcerpt subtrees are always classified by guard.ts SSOT.
          const ceQuery =
            '[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]';
          const ceIndexMap = new Map<Element, number>();
          const ceEntries: Array<{ desc: SensitiveFieldDescriptor; rawText: string }> = [];
          for (const ceEl of Array.from(document.querySelectorAll(ceQuery))) {
            const htmlCe = ceEl as HTMLElement;
            const ceIdx = ceEntries.length;
            ceIndexMap.set(ceEl, ceIdx);
            const ceSelector = buildSelector(ceEl);
            const { desc } = extractDescriptor(ceEl, ceSelector);
            const ceText = (htmlCe.innerText || ceEl.textContent || '').replace(/\s+/g, ' ').trim();
            ceEntries.push({ desc, rawText: ceText });
          }

          const rawElements: Array<{
            el: SnapshotElement;
            desc: SensitiveFieldDescriptor;
            isTextValue: boolean;
            isContentEditable: boolean;
            ancestorCeIndices: number[];
            rawText: string;
          }> = [];

          const nameBufferLimit = Math.max(maxLen + 512, 4096);

          for (let i = 0; i < uniqueElements.length && rawElements.length < limit; i += 1) {
            const el = uniqueElements[i]!;
            const htmlEl = el as HTMLElement;
            const tagName = el.tagName.toLowerCase();
            const isContentEditable =
              ceIndexMap.has(el) || htmlEl.isContentEditable === true;

            const ancestorCeIndices: number[] = [];
            let walker: Element | null = el;
            while (walker) {
              const foundCeIdx = ceIndexMap.get(walker);
              if (foundCeIdx !== undefined) {
                ancestorCeIndices.push(foundCeIdx);
              }
              walker = walker.parentElement;
            }

            const selector = buildSelector(el);
            const { desc, ariaLabel, labelText, placeholder, nameAttr, typeAttr, roleAttr } =
              extractDescriptor(el, selector);

            const rawText = (htmlEl.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            // Keep generous buffer so Node-side redaction completes before slicing to maxLen
            const accessibleName = (ariaLabel || labelText || rawText || placeholder || nameAttr)
              .slice(0, nameBufferLimit);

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

            let rawValue: string | null = null;
            let isTextValue = false;
            let checked: boolean | undefined;
            if (tagName === 'input') {
              const inputEl = el as HTMLInputElement;
              if (typeAttr === 'checkbox' || typeAttr === 'radio') {
                checked = inputEl.checked;
                rawValue = inputEl.value;
              } else {
                rawValue = inputEl.value;
                isTextValue = true;
              }
            } else if (tagName === 'textarea') {
              rawValue = (el as HTMLTextAreaElement).value;
              isTextValue = true;
            } else if (tagName === 'select') {
              rawValue = (el as HTMLSelectElement).value;
            }

            rawElements.push({
              el: {
                index: rawElements.length,
                role,
                tagName,
                name: accessibleName,
                selector,
                visible,
                disabled,
                value: rawValue,
                ...(typeAttr ? { inputType: typeAttr } : {}),
                ...(checked !== undefined ? { checked } : {}),
              },
              desc,
              isTextValue,
              isContentEditable,
              ancestorCeIndices,
              rawText: isContentEditable || ancestorCeIndices.length > 0 ? rawText : '',
            });
          }

          let ceMarkerPrefix = '';
          let textExcerpt = '';
          if (ceEntries.length === 0) {
            textExcerpt = (document.body?.innerText ?? '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 1500 + 2048);
          } else if (document.body) {
            ceMarkerPrefix = `__OPCORBIT_CE_${Math.random().toString(36).slice(2, 10)}_`;
            const skipTags = new Set([
              'SCRIPT',
              'STYLE',
              'NOSCRIPT',
              'TEMPLATE',
              'TEXTAREA',
              'SELECT',
              'OPTION',
            ]);
            const blockTags = new Set([
              'DIV',
              'P',
              'LI',
              'TR',
              'BR',
              'H1',
              'H2',
              'H3',
              'H4',
              'H5',
              'H6',
              'SECTION',
              'ARTICLE',
              'HEADER',
              'FOOTER',
              'PRE',
              'BLOCKQUOTE',
              'TD',
              'TH',
            ]);
            const chunks: string[] = [];
            let charBudget = 16384;
            const walkBody = (node: Node): void => {
              if (charBudget <= 0) return;
              if (node.nodeType === Node.TEXT_NODE) {
                const txt = node.nodeValue ?? '';
                if (txt) {
                  const piece = txt.slice(0, charBudget);
                  chunks.push(piece);
                  charBudget -= piece.length;
                }
                return;
              }
              if (node.nodeType !== Node.ELEMENT_NODE) return;
              const elem = node as Element;
              if (skipTags.has(elem.tagName)) return;
              const computed = window.getComputedStyle(elem);
              if (computed.display === 'none' || computed.visibility === 'hidden') return;

              const ceIdx = ceIndexMap.get(elem);
              if (ceIdx !== undefined) {
                chunks.push(` ${ceMarkerPrefix}S${ceIdx}__ `);
              }
              for (const child of Array.from(elem.childNodes)) {
                walkBody(child);
                if (charBudget <= 0) break;
              }
              if (ceIdx !== undefined) {
                chunks.push(` ${ceMarkerPrefix}E${ceIdx}__ `);
              } else if (blockTags.has(elem.tagName)) {
                chunks.push(' ');
              }
            };
            walkBody(document.body);
            textExcerpt = chunks.join('');
          }

          return {
            title: document.title ?? '',
            url: window.location.href,
            ceEntries,
            ceMarkerPrefix,
            rawElements,
            totalInteractiveCount: uniqueElements.length,
            truncated: uniqueElements.length > rawElements.length,
            textExcerpt,
          };
        },
        { limit: maxElements, maxLen: maxTextLength },
      );
    } catch (error) {
      throw this.redactPlaywrightError(error, session);
    }

    const ceSensitive = extracted.ceEntries.map((ce) =>
      this.guard.isSensitiveFieldDescriptor(ce.desc),
    );
    const sensitiveEditableTexts: string[] = [];
    for (let i = 0; i < extracted.ceEntries.length; i += 1) {
      if (ceSensitive[i]) {
        const txt = extracted.ceEntries[i]!.rawText;
        if (txt.length >= 4) {
          sensitiveEditableTexts.push(txt);
        }
      }
    }
    const excerptSecrets =
      sensitiveEditableTexts.length > 0
        ? [...session.knownSensitiveValues, ...sensitiveEditableTexts]
        : session.knownSensitiveValues;

    const elements: SnapshotElement[] = extracted.rawElements.map(
      ({ el, desc, isTextValue, isContentEditable, ancestorCeIndices, rawText }) => {
        const isSensitive = this.guard.isSensitiveFieldDescriptor(desc);
        const inSensitiveEditable = ancestorCeIndices.some((idx) => ceSensitive[idx] === true);
        if (inSensitiveEditable || (isContentEditable && isSensitive)) {
          return {
            ...el,
            name: REDACTED_VALUE,
            value:
              rawText.length > 0 || (el.value !== null && el.value.length > 0)
                ? REDACTED_VALUE
                : null,
          };
        }
        let value = el.value;
        if (value !== null) {
          value =
            isTextValue && isSensitive
              ? value.length > 0
                ? REDACTED_VALUE
                : ''
              : this.guard
                  .redactSensitiveText(value, excerptSecrets)
                  .slice(0, maxTextLength);
        }
        return {
          ...el,
          name: this.guard
            .redactSensitiveText(el.name, excerptSecrets)
            .slice(0, maxTextLength),
          value,
        };
      },
    );

    let resolvedExcerpt = extracted.textExcerpt;
    if (extracted.ceMarkerPrefix) {
      const markerRe = new RegExp(
        `${extracted.ceMarkerPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([SE])(\\d+)__`,
        'g',
      );
      const outParts: string[] = [];
      let sensitiveDepth = 0;
      let cursor = 0;
      let m: RegExpExecArray | null;
      while ((m = markerRe.exec(resolvedExcerpt)) !== null) {
        if (sensitiveDepth === 0 && m.index > cursor) {
          outParts.push(resolvedExcerpt.slice(cursor, m.index));
        }
        const kind = m[1];
        const idx = Number(m[2]);
        if (ceSensitive[idx]) {
          if (kind === 'S') {
            if (sensitiveDepth === 0) {
              outParts.push(` ${REDACTED_VALUE} `);
            }
            sensitiveDepth += 1;
          } else {
            sensitiveDepth = Math.max(0, sensitiveDepth - 1);
          }
        }
        cursor = markerRe.lastIndex;
      }
      if (sensitiveDepth === 0 && cursor < resolvedExcerpt.length) {
        outParts.push(resolvedExcerpt.slice(cursor));
      }
      resolvedExcerpt = outParts.join('').replace(/\s+/g, ' ').trim();
    }

    const redactedUrl = this.guard.redactSensitiveUrl(extracted.url);
    const redactedTitle = this.guard.redactSensitiveText(
      extracted.title,
      excerptSecrets,
    );
    const redactedExcerpt = this.guard
      .redactSensitiveText(resolvedExcerpt, excerptSecrets)
      .slice(0, 1500);
    const durationMs = Date.now() - startedAt;
    this.recordTrace(session, {
      traceId,
      action: 'snapshot',
      status: 'succeeded',
      durationMs,
      url: redactedUrl,
      summary: `Captured snapshot (${elements.length}/${extracted.totalInteractiveCount} elements)`,
      redacted: false,
    });

    return {
      ok: true,
      action: 'snapshot',
      sessionId: input.sessionId,
      url: redactedUrl,
      title: redactedTitle,
      elements,
      totalInteractiveCount: extracted.totalInteractiveCount,
      returnedCount: elements.length,
      truncated: extracted.truncated,
      textExcerpt: redactedExcerpt,
      durationMs,
      traceId,
    };
  }

  // =========================================================================
  // 6b. grabElement
  // =========================================================================
  async grabElement(rawInput: GrabElementInput): Promise<GrabElementResult> {
    const input = GrabElementInputSchema.parse(rawInput);
    const traceId = makeTraceId();
    const startedAt = Date.now();
    const resolved = this.getSessionOrBlocked(input.sessionId, 'grabElement', traceId);
    if ('blocked' in resolved) {
      return resolved.blocked;
    }
    const { session } = resolved;

    const safeInputSelector =
      input.selector !== undefined
        ? redactSelectorForAudit(input.selector, this.guard, session.knownSensitiveValues)
        : undefined;

    // 1. Re-validate active page URL (SSRF / post-load DNS rebinding defense)
    const currentUrl = session.page.url();
    const urlDecision = await this.guard.validateUrlWithDns(currentUrl);
    if (!urlDecision.allowed) {
      const safeUrl = this.guard.redactSensitiveUrl(currentUrl);
      const safeReason = this.guard.redactSensitiveText(
        `Blocked grabElement on policy-violating URL: ${urlDecision.reason}`,
        session.knownSensitiveValues,
      );
      await this.resetPageToBlank(session.page);
      this.recordTrace(session, {
        traceId,
        action: 'grabElement',
        status: 'blocked_policy',
        durationMs: Date.now() - startedAt,
        url: safeUrl,
        selector: safeInputSelector,
        summary: safeReason,
        redacted: false,
      });
      this.publishRedactedEvent(
        {
          sessionId: input.sessionId,
          type: 'action_blocked',
          url: safeUrl,
          payload: {
            action: 'grabElement',
            code: 'POLICY_URL_BLOCKED',
            reason: safeReason,
          },
        },
        session,
      );
      return {
        ok: false,
        code: 'POLICY_URL_BLOCKED',
        action: 'grabElement',
        sessionId: input.sessionId,
        targetUrl: safeUrl,
        reason: safeReason,
        traceId,
      };
    }

    // 2. Anti-CAPTCHA pause gate with mandatory zero-screenshot mode
    const captchaPause = await this.probeCaptcha(
      session,
      'grabElement',
      traceId,
      startedAt,
      { captureScreenshot: false },
    );
    if (captchaPause) {
      return captchaPause;
    }

    // 3. Read-only 3-mode extraction + 6-plane redaction + fail-closed crop
    let result: Awaited<ReturnType<typeof executeGrabElement>>;
    try {
      result = await executeGrabElement({
        page: session.page,
        guard: this.guard,
        input,
        knownSensitiveValues: session.knownSensitiveValues,
        artifactDir: session.artifactDir,
        nextScreenshotSeq: () => {
          session.screenshotSeq += 1;
          return session.screenshotSeq;
        },
        maxInlinePreviewBytes: this.maxInlinePreviewBytes,
        timeoutMs: input.timeoutMs ?? this.defaultTimeoutMs,
        traceId,
        startedAt,
      });
    } catch (error) {
      throw this.redactPlaywrightError(error, session);
    }

    const durationMs = Date.now() - startedAt;
    if (!result.ok) {
      this.recordTrace(session, {
        traceId,
        action: 'grabElement',
        status: 'failed',
        durationMs,
        url: result.url,
        selector: safeInputSelector,
        summary: `grabElement (${result.mode}) failed [${result.code}]: ${result.reason}`,
        redacted: false,
      });
      return result;
    }

    this.recordTrace(session, {
      traceId,
      action: 'grabElement',
      status: 'succeeded',
      durationMs,
      url: result.url,
      selector: result.element.selector,
      summary: `Grabbed <${result.element.tagName}> via ${result.mode} (sensitive=${result.element.isSensitive}, redacted=${result.element.redacted})`,
      redacted: result.element.redacted,
      metadata: {
        mode: result.mode,
        matchedCount: result.element.matchedCount,
        isSensitive: result.element.isSensitive,
        screenshotSha256: result.screenshot ? result.screenshot.sha256 : null,
        screenshotSuppressedReason: result.screenshotSuppressedReason,
      },
    });

    this.publishRedactedEvent(
      {
        sessionId: input.sessionId,
        type: 'action_completed',
        url: result.url,
        payload: {
          action: 'grabElement',
          mode: result.mode,
          selector: result.element.selector,
          tagName: result.element.tagName,
          isSensitive: result.element.isSensitive,
          redacted: result.element.redacted,
          screenshotSha256: result.screenshot ? result.screenshot.sha256 : null,
          screenshotSuppressedReason: result.screenshotSuppressedReason,
          durationMs,
        },
      },
      session,
    );

    return result;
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

    const url = this.guard.redactSensitiveUrl(session.page.url());
    const title = this.guard.redactSensitiveText(
      await session.page.title().catch(() => ''),
      session.knownSensitiveValues,
    );

    return {
      ok: true,
      action: 'previewState',
      sessionId: session.sessionId,
      profileId: session.profileId,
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
    const browserRef = session.browser ?? session.context.browser();
    session.status = 'closed';
    this.sessions.delete(input.sessionId);

    try {
      await session.context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
      const cdp = session.cdpSession;
      session.cdpSession = null;
      if (cdp) {
        await cdp.detach().catch(() => undefined);
      }
      for (const page of session.context.pages()) {
        if (!page.isClosed()) {
          await page.close().catch(() => undefined);
        }
      }
      await session.context.close().catch(() => undefined);
    } finally {
      if (!session.isPersistent && session.ownsBrowser && browserRef) {
        await browserRef.close().catch(() => undefined);
      }
      await session.releasePersistentResources();
    }

    const browserDisconnected = session.ownsBrowser
      ? browserRef
        ? !browserRef.isConnected()
        : true
      : true;

    let artifactsPurged = false;
    if (input.purgeArtifacts) {
      const disjoint = await assertDisjointPaths(session.artifactDir, this.profileRootDir);
      if (disjoint.ok) {
        await fs.rm(session.artifactDir, { recursive: true, force: true }).catch(() => undefined);
        artifactsPurged = true;
      }
    }

    session.consoleErrors.length = 0;
    session.networkFailures.length = 0;
    session.actionTrace.length = 0;
    session.knownSensitiveValues.length = 0;
    session.latestScreenshot = null;
    session.pendingHumanConfirmation = null;

    this.publishRedactedEvent({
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

  // =========================================================================
  // 11. createProfile
  // =========================================================================
  async createProfile(rawInput: CreateProfileInput): Promise<CreateProfileResult> {
    const traceId = makeTraceId();
    const parsedId = parseProfileId(rawInput.profileId);
    if (!parsedId.ok) {
      return {
        ...parsedId,
        profileId: rawInput.profileId,
        action: 'createProfile',
        traceId,
      };
    }
    const input = CreateProfileInputSchema.parse(rawInput);
    const res = await this.profileManager.createProfile(input);
    if (!res.ok) {
      return { ...res, action: 'createProfile', traceId };
    }
    this.publishRedactedEvent({
      sessionId: `profile:${res.profile.profileId}`,
      type: 'action_completed',
      url: 'about:blank',
      payload: {
        action: 'createProfile',
        profileId: res.profile.profileId,
        tenantId: res.profile.tenantId,
        traceId,
      },
    });
    return { ...res, traceId };
  }

  // =========================================================================
  // 12. listProfiles
  // =========================================================================
  async listProfiles(rawInput: ListProfilesInput = {}): Promise<ListProfilesResult> {
    const traceId = makeTraceId();
    const input = ListProfilesInputSchema.parse(rawInput);
    const res = await this.profileManager.listProfiles(input);
    return res.ok ? { ...res, traceId } : { ...res, action: 'listProfiles', traceId };
  }

  // =========================================================================
  // 13. deleteProfile
  // =========================================================================
  async deleteProfile(rawInput: DeleteProfileInput): Promise<DeleteProfileResult> {
    const traceId = makeTraceId();
    const parsedId = parseProfileId(rawInput.profileId);
    if (!parsedId.ok) {
      return {
        ...parsedId,
        profileId: rawInput.profileId,
        action: 'deleteProfile',
        traceId,
      };
    }
    const input = DeleteProfileInputSchema.parse(rawInput);
    const res = await this.profileManager.deleteProfile(input);
    if (!res.ok) {
      return { ...res, action: 'deleteProfile', traceId };
    }
    this.publishRedactedEvent({
      sessionId: `profile:${res.profileId}`,
      type: 'action_completed',
      url: 'about:blank',
      payload: {
        action: 'deleteProfile',
        profileId: res.profileId,
        tenantId: res.tenantId,
        deleted: true,
        traceId,
      },
    });
    return { ...res, traceId };
  }

  // =========================================================================
  // 14. openWithProfile
  // =========================================================================
  async openWithProfile(rawInput: OpenWithProfileInput): Promise<OpenWithProfileResult> {
    const traceId = makeTraceId();
    const startedAt = Date.now();

    const parsedId = parseProfileId(rawInput.profileId);
    if (!parsedId.ok) {
      return {
        ...parsedId,
        profileId: rawInput.profileId,
        action: 'openWithProfile',
        sessionId: rawInput.sessionId,
        traceId,
      };
    }
    const input = OpenWithProfileInputSchema.parse(rawInput);

    // Synchronous pre-flight checks BEFORE the first await
    if (input.url !== undefined) {
      const syncDecision = this.guard.validateUrl(input.url);
      if (!syncDecision.allowed) {
        const safeUrl = this.guard.redactSensitiveUrl(input.url);
        const safeReason = this.guard.redactSensitiveText(syncDecision.reason);
        this.publishRedactedEvent({
          sessionId: input.sessionId,
          type: 'action_blocked',
          url: safeUrl,
          payload: {
            action: 'openWithProfile',
            code: 'POLICY_URL_BLOCKED',
            profileId: parsedId.profileId,
            reason: safeReason,
          },
        });
        return {
          ok: false,
          code: 'POLICY_URL_BLOCKED',
          action: 'openWithProfile',
          sessionId: input.sessionId,
          targetUrl: safeUrl,
          reason: safeReason,
          traceId,
        };
      }
    }

    if (this.cdpEndpointUrl) {
      return {
        ok: false,
        code: 'PROFILE_UNSUPPORTED_IN_CDP_MODE',
        message: 'Persistent profiles are not supported when attaching via cdpEndpointUrl',
        profileId: parsedId.profileId,
        action: 'openWithProfile',
        sessionId: input.sessionId,
        traceId,
      };
    }

    if (this.pendingSessionIds.has(input.sessionId) || this.sessions.has(input.sessionId)) {
      return {
        ok: false,
        code: 'SESSION_ALREADY_ACTIVE',
        message: `Session "${input.sessionId}" is already active or starting`,
        profileId: parsedId.profileId,
        action: 'openWithProfile',
        sessionId: input.sessionId,
        traceId,
      };
    }

    this.pendingSessionIds.add(input.sessionId);
    let lease: ProfileLockLease | null = null;
    let context: BrowserContext | null = null;
    let createdSession: ManagedSession | null = null;
    let sessionRegistered = false;

    try {
      if (input.url !== undefined) {
        const preDecision = await this.guard.validateUrlWithDns(input.url);
        if (!preDecision.allowed) {
          const safeUrl = this.guard.redactSensitiveUrl(input.url);
          const safeReason = this.guard.redactSensitiveText(preDecision.reason);
          this.publishRedactedEvent({
            sessionId: input.sessionId,
            type: 'action_blocked',
            url: safeUrl,
            payload: {
              action: 'openWithProfile',
              code: 'POLICY_URL_BLOCKED',
              profileId: parsedId.profileId,
              reason: safeReason,
            },
          });
          return {
            ok: false,
            code: 'POLICY_URL_BLOCKED',
            action: 'openWithProfile',
            sessionId: input.sessionId,
            targetUrl: safeUrl,
            reason: safeReason,
            traceId,
          };
        }
      }

      const sessionArtifactDir = path.join(
        this.artifactRootDir,
        sanitizeFileSegment(input.sessionId),
      );
      const [disjointSession, disjointRoot] = await Promise.all([
        assertDisjointPaths(sessionArtifactDir, this.profileRootDir),
        assertDisjointPaths(this.artifactRootDir, this.profileRootDir),
      ]);
      if (!disjointSession.ok) {
        return {
          ...disjointSession,
          profileId: parsedId.profileId,
          action: 'openWithProfile',
          sessionId: input.sessionId,
          traceId,
        };
      }
      if (!disjointRoot.ok) {
        return {
          ...disjointRoot,
          profileId: parsedId.profileId,
          action: 'openWithProfile',
          sessionId: input.sessionId,
          traceId,
        };
      }

      let lockRes = await this.profileManager.acquireProfileLock(
        parsedId.profileId,
        input.sessionId,
      );
      if (!lockRes.ok && lockRes.code === 'PROFILE_NOT_FOUND' && input.createIfMissing === true) {
        const created = await this.profileManager.createProfile({
          profileId: parsedId.profileId,
          label: input.label,
          tenantId: input.tenantId,
        });
        if (!created.ok && created.code !== 'PROFILE_ALREADY_EXISTS') {
          return {
            ...created,
            action: 'openWithProfile',
            sessionId: input.sessionId,
            traceId,
          };
        }
        lockRes = await this.profileManager.acquireProfileLock(
          parsedId.profileId,
          input.sessionId,
        );
      }

      if (!lockRes.ok) {
        return {
          ...lockRes,
          action: 'openWithProfile',
          sessionId: input.sessionId,
          traceId,
        };
      }
      lease = lockRes.lease;

      context = await this.launchPersistentBrowserContext(lockRes.realUserDataDir);

      // Post-launch TOCTOU re-verification: reject & immediately close if user-data was swapped
      const postVerify = await this.profileManager.verifyLiveUserDataDir(parsedId.profileId);
      if (!postVerify.ok || postVerify.realUserDataDir !== lockRes.realUserDataDir) {
        return {
          ok: false,
          code: 'PROFILE_PATH_UNSAFE',
          message: postVerify.ok
            ? `Profile "${parsedId.profileId}" user-data changed during persistent context launch`
            : postVerify.message,
          profileId: parsedId.profileId,
          action: 'openWithProfile',
          sessionId: input.sessionId,
          traceId,
        };
      }

      await fs.mkdir(sessionArtifactDir, { recursive: true });

      const existingPages = context.pages();
      const page = existingPages[0] ?? (await context.newPage());

      const session = this.createManagedSession({
        sessionId: input.sessionId,
        browser: context.browser(),
        context,
        page,
        ownsBrowser: true,
        isPersistent: true,
        profileId: parsedId.profileId,
        profileLockLease: lease,
        artifactDir: sessionArtifactDir,
      });
      createdSession = session;
      lease = null; // Ownership transferred to createdSession.releasePersistentResources

      // Install CDP Fetch + route + WebSocket + popup guards BEFORE touching restored pages
      await this.installContextGuard(session);
      this.attachPageObservers(session);
      context.on('close', () => {
        void session.releasePersistentResources();
      });

      for (const extraPage of existingPages.slice(1)) {
        if (!extraPage.isClosed()) {
          await extraPage.close().catch(() => undefined);
        }
      }

      if (page.url() !== 'about:blank') {
        await this.resetPageToBlank(page);
      }

      const touchAndRegisterSession = async (): Promise<ProfileErrorResult | null> => {
        if (sessionRegistered) return null;
        const activeLease = session.profileLockLease;
        if (!activeLease) {
          return {
            ok: false,
            code: 'PROFILE_IN_USE',
            message: `Profile "${parsedId.profileId}" lock lease was released before initialization completed`,
            profileId: parsedId.profileId,
            action: 'openWithProfile',
            sessionId: input.sessionId,
            traceId,
          };
        }
        const touched = await this.profileManager.touchProfileOpened(activeLease);
        if (!touched.ok) {
          return {
            ...touched,
            action: 'openWithProfile',
            sessionId: input.sessionId,
            traceId,
          };
        }
        this.sessions.set(input.sessionId, session);
        sessionRegistered = true;
        this.publishRedactedEvent({
          sessionId: input.sessionId,
          type: 'session_opened',
          url: 'about:blank',
          payload: {
            viewport: session.viewport,
            mode: 'playwright_persistent',
            profileId: parsedId.profileId,
          },
        });
        return null;
      };

      const publishBlocked = (blockedUrl: string, blockedReason: string): PolicyBlockedResult => {
        const safeUrl = this.guard.redactSensitiveUrl(blockedUrl);
        const safeReason = this.guard.redactSensitiveText(
          blockedReason,
          createdSession?.knownSensitiveValues,
        );
        this.publishRedactedEvent({
          sessionId: input.sessionId,
          type: 'action_blocked',
          url: safeUrl,
          payload: {
            action: 'openWithProfile',
            code: 'POLICY_URL_BLOCKED',
            profileId: parsedId.profileId,
            reason: safeReason,
          },
        });
        return {
          ok: false,
          code: 'POLICY_URL_BLOCKED',
          action: 'openWithProfile',
          sessionId: input.sessionId,
          targetUrl: safeUrl,
          reason: safeReason,
          traceId,
        };
      };

      if (input.url === undefined) {
        // Fail-closed if resetPageToBlank failed to restore about:blank and remaining URL is disallowed
        const restoredUrl = session.page.url();
        if (restoredUrl !== 'about:blank') {
          const restoredDecision = await this.guard.validateUrlWithDns(restoredUrl);
          if (!restoredDecision.allowed) {
            return publishBlocked(
              restoredUrl,
              `Restored profile page could not be reset to about:blank and is blocked by URL policy: ${restoredDecision.reason}`,
            );
          }
        }

        let title: string;
        try {
          title = await session.page.title();
        } catch (error) {
          throw this.redactPlaywrightError(error, session);
        }
        const currentUrl = session.page.url();
        if (currentUrl !== 'about:blank') {
          const settledDecision = await this.guard.validateUrlWithDns(currentUrl);
          if (!settledDecision.allowed) {
            return publishBlocked(
              currentUrl,
              `Restored profile page URL is blocked by URL policy: ${settledDecision.reason}`,
            );
          }
        }

        const regErr = await touchAndRegisterSession();
        if (regErr) return regErr;
        const durationMs = Date.now() - startedAt;
        const redactedCurrentUrl = this.guard.redactSensitiveUrl(currentUrl);
        const safeTitle = this.guard.redactSensitiveText(title, session.knownSensitiveValues);
        this.recordTrace(session, {
          traceId,
          action: 'openWithProfile',
          status: 'succeeded',
          durationMs,
          url: redactedCurrentUrl,
          summary: `Opened persistent profile "${parsedId.profileId}"`,
          redacted: false,
          metadata: { profileId: parsedId.profileId },
        });
        return {
          ok: true,
          action: 'openWithProfile',
          sessionId: input.sessionId,
          profileId: parsedId.profileId,
          url: redactedCurrentUrl,
          title: safeTitle,
          httpStatus: null,
          durationMs,
          traceId,
        };
      }

      session.lastNavigationBlock = null;
      this.publishRedactedEvent({
        sessionId: input.sessionId,
        type: 'action_started',
        url: input.url,
        payload: {
          action: 'openWithProfile',
          profileId: parsedId.profileId,
          waitUntil: input.waitUntil ?? 'domcontentloaded',
        },
      });

      let response;
      try {
        response = await session.page.goto(input.url, {
          waitUntil: input.waitUntil ?? 'domcontentloaded',
          timeout: input.timeoutMs ?? this.defaultTimeoutMs,
        });
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        const isDirectPolicyBlock = errMsg.includes('ERR_BLOCKED_BY_CLIENT');
        const isInterruptedByPolicyBlock =
          errMsg.includes('interrupted by another navigation') &&
          session.lastNavigationBlock !== null;
        if (isDirectPolicyBlock || isInterruptedByPolicyBlock) {
          const navBlock = this.consumeLastNavigationBlock(session);
          const blockedUrl = navBlock?.url ?? input.url;
          const blockedReason =
            navBlock?.reason ??
            'Navigation blocked by URL policy (ERR_BLOCKED_BY_CLIENT)';
          return publishBlocked(blockedUrl, blockedReason);
        }
        throw this.redactPlaywrightError(error, session);
      }

      const finalUrl = session.page.url();
      const postDecision = await this.guard.validateUrlWithDns(finalUrl);
      if (!postDecision.allowed) {
        const navBlock = this.consumeLastNavigationBlock(session);
        const blockedUrl =
          finalUrl.startsWith('chrome-error://') && navBlock ? navBlock.url : finalUrl;
        const blockedReason =
          finalUrl.startsWith('chrome-error://') && navBlock
            ? navBlock.reason
            : `Redirect destination blocked: ${postDecision.reason}`;
        return publishBlocked(blockedUrl, blockedReason);
      }

      let captchaPause: CaptchaHumanTakeoverResult | null;
      let title: string;
      try {
        captchaPause = await this.probeCaptcha(
          session,
          'openWithProfile',
          traceId,
          startedAt,
        );
        if (captchaPause) {
          // Keep session registered and locked for human CAPTCHA takeover
          const regErr = await touchAndRegisterSession();
          if (regErr) return regErr;
          return captchaPause;
        }
        title = await session.page.title();
      } catch (error) {
        const blocked = this.classifyPostNavigationBlockError(session, error);
        if (blocked) {
          return publishBlocked(blocked.url, blocked.reason);
        }
        throw this.redactPlaywrightError(error, session);
      }

      const postSecondaryBlock = await this.checkPostNavigationSecondaryBlock(
        session,
        finalUrl,
        response?.headers()?.['refresh'],
      );
      if (postSecondaryBlock) {
        return publishBlocked(postSecondaryBlock.url, postSecondaryBlock.reason);
      }

      const regErr = await touchAndRegisterSession();
      if (regErr) return regErr;
      session.status = 'active';
      session.pendingHumanConfirmation = null;
      const durationMs = Date.now() - startedAt;

      const redactedFinalUrl = this.guard.redactSensitiveUrl(finalUrl);
      const safeTitle = this.guard.redactSensitiveText(title, session.knownSensitiveValues);

      this.recordTrace(session, {
        traceId,
        action: 'openWithProfile',
        status: 'succeeded',
        durationMs,
        url: redactedFinalUrl,
        summary: `Opened persistent profile "${parsedId.profileId}" at ${redactedFinalUrl} (${safeTitle || 'untitled'})`,
        redacted: false,
        metadata: {
          profileId: parsedId.profileId,
          httpStatus: response?.status() ?? null,
        },
      });

      this.publishRedactedEvent({
        sessionId: input.sessionId,
        type: 'navigation',
        url: redactedFinalUrl,
        payload: {
          profileId: parsedId.profileId,
          title: safeTitle,
          httpStatus: response?.status() ?? null,
          durationMs,
        },
      });

      return {
        ok: true,
        action: 'openWithProfile',
        sessionId: input.sessionId,
        profileId: parsedId.profileId,
        url: redactedFinalUrl,
        title: safeTitle,
        httpStatus: response?.status() ?? null,
        durationMs,
        traceId,
      };
    } finally {
      this.pendingSessionIds.delete(input.sessionId);
      if (!sessionRegistered) {
        const cdp = createdSession?.cdpSession ?? null;
        if (cdp && createdSession) {
          createdSession.cdpSession = null;
          await cdp.detach().catch(() => undefined);
        }
        if (context) {
          await context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
          for (const p of context.pages()) {
            if (!p.isClosed()) {
              await p.close().catch(() => undefined);
            }
          }
          await context.close().catch(() => undefined);
        }
        if (createdSession) {
          await createdSession.releasePersistentResources();
        } else if (lease) {
          await this.profileManager.releaseProfileLock(lease).catch(() => undefined);
        }
      }
    }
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

    this.publishRedactedEvent({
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
      targetUrl: this.guard.redactSensitiveUrl(params.targetUrl),
      reason: this.guard.redactSensitiveText(reason),
      traceId: params.traceId,
    };
  }
}
