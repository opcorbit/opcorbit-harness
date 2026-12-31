/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';

export const REDACTED_VALUE = '[REDACTED]' as const;

export const BrowserPrimitiveNameSchema = z.enum([
  'openUrl',
  'click',
  'fill',
  'type',
  'waitFor',
  'snapshot',
  'screenshotViewport',
  'screenshotFullPage',
  'previewState',
  'closeSession',
  'createProfile',
  'listProfiles',
  'deleteProfile',
  'openWithProfile',
  'grabElement',
]);
export type BrowserPrimitiveName = z.infer<typeof BrowserPrimitiveNameSchema>;

export const ActionRiskLevelSchema = z.enum([
  'read_only',
  'reversible',
  'irreversible',
]);
export type ActionRiskLevel = z.infer<typeof ActionRiskLevelSchema>;

export const WaitUntilSchema = z.enum([
  'load',
  'domcontentloaded',
  'networkidle',
  'commit',
]);
export type WaitUntilOption = z.infer<typeof WaitUntilSchema>;

export const WaitForStateSchema = z.enum([
  'visible',
  'hidden',
  'attached',
  'detached',
]);
export type WaitForState = z.infer<typeof WaitForStateSchema>;

export const SessionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._-]+$/, 'sessionId must contain only alphanumeric, dot, underscore, or hyphen characters');

export const HumanConfirmationReceiptSchema = z.object({
  receiptId: z.string().min(8).max(128),
  sessionId: SessionIdSchema,
  action: z.enum(['openUrl', 'click', 'fill', 'type']),
  targetUrl: z.string().min(1).max(2048),
  selector: z.string().max(512).optional(),
  inputSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/, 'inputSha256 must be a 64-char hex SHA-256 digest')
    .optional(),
  approvedBy: z.string().min(1).max(128),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  signature: z.string().regex(/^[a-f0-9]{64}$/, 'signature must be a 64-char hex HMAC-SHA256 digest'),
});
export type HumanConfirmationReceipt = z.infer<typeof HumanConfirmationReceiptSchema>;

export const OpenUrlInputSchema = z.object({
  sessionId: SessionIdSchema,
  url: z.string().min(1).max(2048),
  waitUntil: WaitUntilSchema.optional(),
  timeoutMs: z.number().int().min(100).max(60000).optional(),
});
export type OpenUrlInput = z.infer<typeof OpenUrlInputSchema>;

export const ClickInputSchema = z.object({
  sessionId: SessionIdSchema,
  selector: z.string().min(1).max(512),
  requireHumanConfirm: z.boolean().optional(),
  risk: ActionRiskLevelSchema.optional(),
  humanConfirmationReceipt: HumanConfirmationReceiptSchema.optional(),
  timeoutMs: z.number().int().min(100).max(30000).optional(),
});
export type ClickInput = z.infer<typeof ClickInputSchema>;

export const FillInputSchema = z.object({
  sessionId: SessionIdSchema,
  selector: z.string().min(1).max(512),
  value: z.string().max(10000),
  sensitive: z.boolean().optional(),
  allowMultiline: z.boolean().optional(),
  requireHumanConfirm: z.boolean().optional(),
  risk: ActionRiskLevelSchema.optional(),
  humanConfirmationReceipt: HumanConfirmationReceiptSchema.optional(),
  timeoutMs: z.number().int().min(100).max(30000).optional(),
});
export type FillInput = z.infer<typeof FillInputSchema>;

export const TypeInputSchema = z.object({
  sessionId: SessionIdSchema,
  selector: z.string().min(1).max(512),
  text: z.string().max(10000),
  delayMs: z.number().int().min(0).max(500).optional(),
  sensitive: z.boolean().optional(),
  allowMultiline: z.boolean().optional(),
  requireHumanConfirm: z.boolean().optional(),
  risk: ActionRiskLevelSchema.optional(),
  humanConfirmationReceipt: HumanConfirmationReceiptSchema.optional(),
  timeoutMs: z.number().int().min(100).max(30000).optional(),
});
export type TypeInput = z.infer<typeof TypeInputSchema>;

export const WaitForInputSchema = z.object({
  sessionId: SessionIdSchema,
  selector: z.string().min(1).max(512).optional(),
  state: WaitForStateSchema.optional(),
  loadState: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
  timeoutMs: z.number().int().min(50).max(30000).optional(),
});
export type WaitForInput = z.infer<typeof WaitForInputSchema>;

export const SnapshotInputSchema = z.object({
  sessionId: SessionIdSchema,
  maxElements: z.number().int().min(1).max(200).optional(),
  maxTextLength: z.number().int().min(16).max(500).optional(),
});
export type SnapshotInput = z.infer<typeof SnapshotInputSchema>;

export const ScreenshotViewportInputSchema = z.object({
  sessionId: SessionIdSchema,
  label: z.string().min(1).max(80).optional(),
  includeInlineDataUri: z.boolean().optional(),
});
export type ScreenshotViewportInput = z.infer<typeof ScreenshotViewportInputSchema>;

export const ScreenshotFullPageInputSchema = z.object({
  sessionId: SessionIdSchema,
  label: z.string().min(1).max(80).optional(),
  includeInlineDataUri: z.boolean().optional(),
});
export type ScreenshotFullPageInput = z.infer<typeof ScreenshotFullPageInputSchema>;

export const PreviewStateInputSchema = z.object({
  sessionId: SessionIdSchema,
});
export type PreviewStateInput = z.infer<typeof PreviewStateInputSchema>;

export const CloseSessionInputSchema = z.object({
  sessionId: SessionIdSchema,
  purgeArtifacts: z.boolean().optional(),
});
export type CloseSessionInput = z.infer<typeof CloseSessionInputSchema>;

export interface InlinePreviewMetadata {
  mimeType: 'image/png';
  encoding: 'base64';
  byteLength: number;
  truncated: boolean;
  dataUri: string | null;
}

export interface ScreenshotArtifact {
  path: string;
  fileName: string;
  kind: 'viewport' | 'full_page' | 'element_crop';
  mimeType: 'image/png';
  width: number;
  height: number;
  byteLength: number;
  sha256: string;
  capturedAt: string;
  url: string;
  label: string | null;
  inlinePreview: InlinePreviewMetadata;
}

export interface SensitiveFieldDescriptor {
  tagName?: string | null;
  type?: string | null;
  autocomplete?: string | null;
  name?: string | null;
  id?: string | null;
  ariaLabel?: string | null;
  placeholder?: string | null;
  associatedLabel?: string | null;
  selector?: string | null;
  attributes?: Record<string, string>;
}

export interface ElementSemantics {
  tagName: string;
  role: string;
  type: string | null;
  accessibleName: string;
  textSnippet: string;
  inForm: boolean;
  disabled: boolean;
  visible: boolean;
  isSensitiveInput: boolean;
}

export interface SnapshotElement {
  index: number;
  role: string;
  tagName: string;
  name: string;
  selector: string;
  visible: boolean;
  disabled: boolean;
  value: string | null;
  inputType?: string;
  checked?: boolean;
}

export interface ConsoleErrorEntry {
  timestamp: string;
  type: 'console.error' | 'pageerror';
  message: string;
  location: string | null;
}

export interface NetworkFailureEntry {
  timestamp: string;
  url: string;
  method: string;
  status: number | null;
  failureText: string;
}

export interface ActionTraceEntry {
  traceId: string;
  sessionId: string;
  action: BrowserPrimitiveName;
  status:
    | 'succeeded'
    | 'blocked_policy'
    | 'needs_human_confirmation'
    | 'paused_captcha'
    | 'failed';
  timestamp: string;
  durationMs: number;
  url: string;
  selector?: string;
  summary: string;
  redacted: boolean;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface PolicyBlockedResult {
  ok: false;
  code:
    | 'POLICY_URL_BLOCKED'
    | 'POLICY_INPUT_BLOCKED'
    | 'SESSION_NOT_FOUND'
    | 'INVALID_CONFIRMATION_RECEIPT';
  action: BrowserPrimitiveName;
  sessionId: string;
  reason: string;
  targetUrl?: string;
  traceId: string;
}

export interface NeedsHumanConfirmationResult {
  ok: false;
  code: 'NEEDS_HUMAN_CONFIRMATION';
  action: 'click' | 'fill' | 'type' | 'openUrl';
  sessionId: string;
  targetUrl: string;
  selector: string;
  riskLevel: 'irreversible';
  reason: string;
  matchedSignals: string[];
  elementSemantics: ElementSemantics;
  preActionScreenshot: ScreenshotArtifact;
  requiredConfirmationPayload: {
    sessionId: string;
    action: 'click' | 'fill' | 'type' | 'openUrl';
    targetUrl: string;
    selector: string;
    inputSha256?: string;
    inputLength?: number;
  };
  traceId: string;
}

export interface CaptchaHumanTakeoverResult {
  ok: false;
  code: 'CAPTCHA_HUMAN_TAKEOVER_REQUIRED';
  action: BrowserPrimitiveName;
  sessionId: string;
  url: string;
  indicators: string[];
  message: string;
  preActionScreenshot: ScreenshotArtifact | null;
  traceId: string;
}

export interface OpenUrlSuccessResult {
  ok: true;
  action: 'openUrl';
  sessionId: string;
  url: string;
  title: string;
  httpStatus: number | null;
  durationMs: number;
  traceId: string;
}
export type OpenUrlResult =
  | OpenUrlSuccessResult
  | PolicyBlockedResult
  | CaptchaHumanTakeoverResult
  | ProfileErrorResult;

export interface ClickSuccessResult {
  ok: true;
  action: 'click';
  sessionId: string;
  selector: string;
  urlBefore: string;
  urlAfter: string;
  confirmedByReceiptId: string | null;
  durationMs: number;
  traceId: string;
}
export type ClickResult =
  | ClickSuccessResult
  | PolicyBlockedResult
  | NeedsHumanConfirmationResult
  | CaptchaHumanTakeoverResult;

export interface FillSuccessResult {
  ok: true;
  action: 'fill';
  sessionId: string;
  selector: string;
  redacted: boolean;
  loggedValue: string;
  durationMs: number;
  traceId: string;
}
export type FillResult =
  | FillSuccessResult
  | PolicyBlockedResult
  | NeedsHumanConfirmationResult
  | CaptchaHumanTakeoverResult;

export interface TypeSuccessResult {
  ok: true;
  action: 'type';
  sessionId: string;
  selector: string;
  delayMs: number;
  redacted: boolean;
  loggedText: string;
  durationMs: number;
  traceId: string;
}
export type TypeResult =
  | TypeSuccessResult
  | PolicyBlockedResult
  | NeedsHumanConfirmationResult
  | CaptchaHumanTakeoverResult;

export interface WaitForSuccessResult {
  ok: true;
  action: 'waitFor';
  sessionId: string;
  selector: string | null;
  state: WaitForState | null;
  loadState: 'load' | 'domcontentloaded' | 'networkidle' | null;
  currentUrl: string;
  durationMs: number;
  traceId: string;
}
export type WaitForResult =
  | WaitForSuccessResult
  | PolicyBlockedResult
  | CaptchaHumanTakeoverResult;

export interface SnapshotSuccessResult {
  ok: true;
  action: 'snapshot';
  sessionId: string;
  url: string;
  title: string;
  elements: SnapshotElement[];
  totalInteractiveCount: number;
  returnedCount: number;
  truncated: boolean;
  textExcerpt: string;
  durationMs: number;
  traceId: string;
}
export type SnapshotResult =
  | SnapshotSuccessResult
  | PolicyBlockedResult
  | CaptchaHumanTakeoverResult;

export interface ScreenshotSuccessResult {
  ok: true;
  action: 'screenshotViewport' | 'screenshotFullPage';
  sessionId: string;
  screenshot: ScreenshotArtifact;
  durationMs: number;
  traceId: string;
}
export type ScreenshotResult = ScreenshotSuccessResult | PolicyBlockedResult;

export interface PreviewStateSuccessResult {
  ok: true;
  action: 'previewState';
  sessionId: string;
  profileId?: string | null;
  status: 'active' | 'waiting_human_confirmation' | 'paused_captcha' | 'closed';
  url: string;
  title: string;
  viewport: { width: number; height: number };
  latestScreenshot: ScreenshotArtifact | null;
  consoleErrorCount: number;
  recentConsoleErrors: ConsoleErrorEntry[];
  pendingNetworkFailureCount: number;
  pendingNetworkFailures: NetworkFailureEntry[];
  recentActions: ActionTraceEntry[];
  pendingHumanConfirmation: {
    targetUrl: string;
    selector: string;
    reason: string;
    requestedAt: string;
  } | null;
  captchaPaused: boolean;
  updatedAt: string;
  traceId: string;
}
export type PreviewStateResult = PreviewStateSuccessResult | PolicyBlockedResult;

export interface CloseSessionSuccessResult {
  ok: true;
  action: 'closeSession';
  sessionId: string;
  alreadyClosed: boolean;
  browserDisconnected: boolean;
  activeSessionsRemaining: number;
  artifactsPurged: boolean;
  durationMs: number;
  traceId: string;
}
export type CloseSessionResult = CloseSessionSuccessResult;

export interface DnsLookupAddress {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<readonly DnsLookupAddress[]>;

export interface ConsumedReceiptStore {
  has(receiptId: string): boolean;
  consume(receiptId: string, consumedAt?: string): void;
}

export interface BrowserOpsPolicyConfig {
  /** Allow http://localhost:* and http://127.0.0.1:* by default. */
  allowLocalhost?: boolean;
  /** Explicit allowlist of external domain names (exact host or leading-dot suffix like ".example.com"). */
  allowedDomains?: string[];
  /** Optional explicit private IP allowlist (empty by default; cloud metadata is always blocked). */
  allowedPrivateIps?: string[];
  /** Server-side HMAC secret used to sign & verify humanConfirmationReceipt. */
  confirmationSecret?: string;
  /** Additional Chinese/English irreversible keywords if desired. */
  extraIrreversibleKeywords?: string[];
  /** Optional persistent single-use receipt store (defaults to in-memory store). */
  consumedReceiptStore?: ConsumedReceiptStore;
  /** Optional injectable DNS lookup function for anti-DNS-rebinding verification. */
  dnsLookup?: DnsLookupFn;
}

export interface BrowserOpsEngineOptions {
  /** Directory where PNG screenshots are written. Defaults to os.tmpdir()/opcorbit-browser-ops. */
  artifactDir?: string;
  /** Optional persistent profile root directory. Defaults to sibling <artifactDir>-profiles. */
  profileRootDir?: string;
  /** Default viewport dimensions. Defaults to 1280x800. */
  viewport?: { width: number; height: number };
  /** Headless Chromium flag. Defaults to true. */
  headless?: boolean;
  /** Optional extra Chromium launch arguments (e.g. host-resolver-rules in test environments). */
  launchArgs?: string[];
  /** Optional explicit Chromium executable path. */
  executablePath?: string;
  /** Optional CDP WebSocket/HTTP endpoint to attach to instead of launching a new Chromium instance. */
  cdpEndpointUrl?: string;
  /** Locale for browser contexts. Defaults to 'zh-CN'. */
  locale?: string;
  /** Timezone ID for browser contexts. Defaults to 'Asia/Shanghai'. */
  timezoneId?: string;
  /** Security policy configuration for BrowserActionGuard. */
  policy?: BrowserOpsPolicyConfig;
  /** Maximum inline base64 preview byte size before omitting dataUri. Defaults to 524288 (512 KiB). */
  maxInlinePreviewBytes?: number;
  /** Default action timeout in milliseconds. Defaults to 15000. */
  defaultTimeoutMs?: number;
}

declare const PROFILE_ID_BRAND: unique symbol;
export type ProfileId = string & { readonly [PROFILE_ID_BRAND]: 'ProfileId' };

const RESERVED_PROFILE_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

export const ProfileIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'profileId must match /^[a-z0-9][a-z0-9_-]{0,63}$/')
  .refine((v) => !RESERVED_PROFILE_NAMES.test(v), 'profileId must not be a reserved device name');

export type ProfileErrorCode =
  | 'PROFILE_INVALID_ID'
  | 'PROFILE_PATH_UNSAFE'
  | 'PROFILE_NOT_FOUND'
  | 'PROFILE_ALREADY_EXISTS'
  | 'PROFILE_IN_USE'
  | 'PROFILE_UNSUPPORTED_IN_CDP_MODE'
  | 'SESSION_ALREADY_ACTIVE';

export interface ProfileErrorResult {
  ok: false;
  code: ProfileErrorCode;
  message: string;
  profileId?: string;
  sessionId?: string;
  traceId?: string;
  action?: BrowserPrimitiveName;
}

export interface ProfileMetadata {
  schemaVersion: 1;
  profileId: ProfileId;
  label: string | null;
  tenantId: string | null;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
}

export const CreateProfileInputSchema = z
  .object({
    profileId: ProfileIdSchema,
    label: z.string().min(1).max(120).optional(),
    tenantId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type CreateProfileInput = z.infer<typeof CreateProfileInputSchema>;
export interface CreateProfileSuccessResult { ok: true; action: 'createProfile'; profile: ProfileMetadata; profileDir: string; userDataDir: string; traceId?: string; }
export type CreateProfileResult = CreateProfileSuccessResult | ProfileErrorResult;

export const ListProfilesInputSchema = z
  .object({
    tenantId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type ListProfilesInput = z.infer<typeof ListProfilesInputSchema>;
export interface ListProfilesSuccessResult { ok: true; action: 'listProfiles'; profileRootDir: string; profiles: ProfileMetadata[]; traceId?: string; }
export type ListProfilesResult = ListProfilesSuccessResult | ProfileErrorResult;

export const DeleteProfileInputSchema = z
  .object({
    profileId: ProfileIdSchema,
  })
  .strict();
export type DeleteProfileInput = z.infer<typeof DeleteProfileInputSchema>;
export interface DeleteProfileSuccessResult { ok: true; action: 'deleteProfile'; profileId: ProfileId; tenantId: string | null; deleted: true; traceId?: string; }
export type DeleteProfileResult = DeleteProfileSuccessResult | ProfileErrorResult;

export const OpenWithProfileInputSchema = z
  .object({
    sessionId: SessionIdSchema,
    profileId: ProfileIdSchema,
    url: z.string().min(1).max(2048).optional(),
    createIfMissing: z.boolean().optional(),
    label: z.string().min(1).max(120).optional(),
    tenantId: z.string().min(1).max(128).optional(),
    waitUntil: WaitUntilSchema.optional(),
    timeoutMs: z.number().int().min(100).max(60000).optional(),
  })
  .strict();
export type OpenWithProfileInput = z.infer<typeof OpenWithProfileInputSchema>;
export interface OpenWithProfileSuccessResult {
  ok: true; action: 'openWithProfile'; sessionId: string; profileId: ProfileId;
  url: string; title: string; httpStatus: number | null; durationMs: number; traceId: string;
}
export type OpenWithProfileResult =
  | OpenWithProfileSuccessResult | ProfileErrorResult | PolicyBlockedResult | CaptchaHumanTakeoverResult;

export const GrabElementInputSchema = z
  .object({
    sessionId: SessionIdSchema,
    selector: z.string().min(1).max(512).optional(),
    point: z
      .object({
        x: z.number().finite().min(0),
        y: z.number().finite().min(0),
      })
      .strict()
      .optional(),
    focused: z.literal(true).optional(),
    includeScreenshot: z.boolean().optional(),
    includeInlineDataUri: z.boolean().optional(),
    maxTextLength: z.number().int().min(16).max(2000).optional(),
    maxAttributes: z.number().int().min(1).max(40).optional(),
    timeoutMs: z.number().int().min(100).max(30_000).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const modeCount =
      (val.selector !== undefined ? 1 : 0) +
      (val.point !== undefined ? 1 : 0) +
      (val.focused !== undefined ? 1 : 0);
    if (modeCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Exactly one of selector, point, or focused=true must be provided',
      });
    }
  });
export type GrabElementInput = z.infer<typeof GrabElementInputSchema>;

export interface ElementBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GrabbedElementAria {
  role: string;
  accessibleName: string;
  label: string | null;
  labelledBy: string | null;
  describedBy: string | null;
  valueText: string | null;
}

export interface GrabbedElementSummary {
  tagName: string;
  selector: string;
  alternativeSelectors: string[];
  matchedCount: number;
  visible: boolean;
  disabled: boolean;
  isSensitive: boolean;
  redacted: boolean;
  text: string;
  value: string | null;
  aria: GrabbedElementAria;
  attributes: Record<string, string>;
  boundingBox: ElementBoundingBox | null;
}

export type GrabElementScreenshotSuppressedReason =
  | 'SENSITIVE_ELEMENT_REDACTED'
  | 'SENSITIVE_DESCENDANT_UNMASKABLE'
  | 'ELEMENT_NOT_VISIBLE'
  | 'ELEMENT_OUT_OF_VIEWPORT'
  | 'DISABLED_BY_CALLER';

export interface GrabElementSuccessResult {
  ok: true;
  action: 'grabElement';
  sessionId: string;
  mode: 'selector' | 'point' | 'focused';
  url: string;
  element: GrabbedElementSummary;
  screenshot: ScreenshotArtifact | null;
  screenshotSuppressedReason: GrabElementScreenshotSuppressedReason | null;
  durationMs: number;
  traceId: string;
}

export interface GrabElementErrorResult {
  ok: false;
  code: 'ELEMENT_NOT_FOUND' | 'INVALID_SELECTOR';
  action: 'grabElement';
  sessionId: string;
  mode: 'selector' | 'point' | 'focused';
  url: string;
  reason: string;
  traceId: string;
}

export type GrabElementResult =
  | GrabElementSuccessResult
  | GrabElementErrorResult
  | PolicyBlockedResult
  | CaptchaHumanTakeoverResult;
