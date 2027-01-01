/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import { type BrowserOpsEngine } from './engine.ts';
import {
  type BrowserPrimitiveName,
  ClickInputSchema,
  CloseSessionInputSchema,
  CreateProfileInputSchema,
  DeleteProfileInputSchema,
  FillInputSchema,
  GrabElementInputSchema,
  ListProfilesInputSchema,
  OpenUrlInputSchema,
  OpenWithProfileInputSchema,
  PreviewStateInputSchema,
  ScreenshotFullPageInputSchema,
  ScreenshotViewportInputSchema,
  SnapshotInputSchema,
  TypeInputSchema,
  WaitForInputSchema,
} from './types.ts';

export type BrowserOpsToolName =
  | 'browser_open_url'
  | 'browser_click'
  | 'browser_fill'
  | 'browser_type'
  | 'browser_wait_for'
  | 'browser_snapshot'
  | 'browser_screenshot_viewport'
  | 'browser_screenshot_full_page'
  | 'browser_preview_state'
  | 'browser_close_session'
  | 'browser_create_profile'
  | 'browser_list_profiles'
  | 'browser_delete_profile'
  | 'browser_open_with_profile'
  | 'browser_grab_element';

export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  description: string;
  const?: boolean | string | number;
  enum?: readonly string[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface BrowserOpsToolDefinition {
  name: BrowserOpsToolName;
  primitive: BrowserPrimitiveName;
  description: string;
  riskHint: 'read_only' | 'reversible' | 'guarded_irreversible';
  inputSchema: {
    type: 'object';
    properties: Record<string, JsonSchemaProperty>;
    required: readonly string[];
    additionalProperties: false;
    oneOf?: readonly { required: readonly string[] }[];
  };
}

const PROFILE_ID_JSON_SCHEMA: JsonSchemaProperty = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  pattern: '^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9_-]{0,63}$',
  description:
    'Isolated persistent profile identifier (1-64 lowercase alphanumeric, underscore, or hyphen chars; no path separators or reserved device names).',
};

const SESSION_ID_JSON_SCHEMA: JsonSchemaProperty = {
  type: 'string',
  minLength: 1,
  maxLength: 128,
  pattern: '^[a-zA-Z0-9._-]+$',
  description: 'Unique identifier for the browser session.',
};

const HUMAN_CONFIRMATION_RECEIPT_BASE_PROPERTIES: Record<
  string,
  JsonSchemaProperty
> = {
  receiptId: { type: 'string', description: 'Unique single-use receipt identifier.' },
  sessionId: { type: 'string', description: 'Bound browser session ID.' },
  action: {
    type: 'string',
    enum: ['openUrl', 'click', 'fill', 'type'],
    description: 'Bound browser primitive.',
  },
  targetUrl: { type: 'string', description: 'Bound normalized target URL.' },
  selector: { type: 'string', description: 'Bound target selector if applicable.' },
  inputSha256: {
    type: 'string',
    pattern: '^[a-f0-9]{64}$',
    description:
      '64-char lowercase hex SHA-256 of the confirmed input value (required for fill/type receipts; optional for click).',
  },
  approvedBy: { type: 'string', description: 'Operator identifier who confirmed.' },
  issuedAt: { type: 'string', description: 'ISO-8601 issue timestamp.' },
  expiresAt: { type: 'string', description: 'ISO-8601 expiry timestamp.' },
  signature: { type: 'string', description: '64-char hex HMAC-SHA256 signature.' },
};

const HUMAN_CONFIRMATION_RECEIPT_BASE_REQUIRED = [
  'receiptId',
  'sessionId',
  'action',
  'targetUrl',
  'approvedBy',
  'issuedAt',
  'expiresAt',
  'signature',
] as const;

const HUMAN_CONFIRMATION_RECEIPT_JSON_SCHEMA: JsonSchemaProperty = {
  type: 'object',
  description:
    'Optional server-signed human confirmation receipt authorizing an irreversible or externally consequential action.',
  properties: HUMAN_CONFIRMATION_RECEIPT_BASE_PROPERTIES,
  required: [...HUMAN_CONFIRMATION_RECEIPT_BASE_REQUIRED],
  additionalProperties: false,
};

const INPUT_BOUND_HUMAN_CONFIRMATION_RECEIPT_JSON_SCHEMA: JsonSchemaProperty = {
  type: 'object',
  description:
    'Optional server-signed human confirmation receipt bound to exact inputSha256 authorizing an irreversible fill/type action.',
  properties: HUMAN_CONFIRMATION_RECEIPT_BASE_PROPERTIES,
  required: [...HUMAN_CONFIRMATION_RECEIPT_BASE_REQUIRED, 'inputSha256'],
  additionalProperties: false,
};

export const BROWSER_OPS_TOOL_SCHEMAS = {
  browser_open_url: OpenUrlInputSchema,
  browser_click: ClickInputSchema,
  browser_fill: FillInputSchema,
  browser_type: TypeInputSchema,
  browser_wait_for: WaitForInputSchema,
  browser_snapshot: SnapshotInputSchema,
  browser_screenshot_viewport: ScreenshotViewportInputSchema,
  browser_screenshot_full_page: ScreenshotFullPageInputSchema,
  browser_preview_state: PreviewStateInputSchema,
  browser_close_session: CloseSessionInputSchema,
  browser_create_profile: CreateProfileInputSchema,
  browser_list_profiles: ListProfilesInputSchema,
  browser_delete_profile: DeleteProfileInputSchema,
  browser_open_with_profile: OpenWithProfileInputSchema,
  browser_grab_element: GrabElementInputSchema,
} as const;

export const BROWSER_OPS_TOOL_DEFINITIONS: readonly BrowserOpsToolDefinition[] = [
  {
    name: 'browser_open_url',
    primitive: 'openUrl',
    description:
      'Open an allowlisted local or explicitly permitted external URL in a controlled browser session. Enforces URL policy and CAPTCHA pause guardrails.',
    riskHint: 'reversible',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Unique identifier for the browser session.' },
        url: { type: 'string', description: 'Target HTTP/HTTPS URL permitted by URL policy.' },
        waitUntil: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'networkidle', 'commit'],
          description: 'Navigation readiness event to wait for (defaults to domcontentloaded).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 60000,
          description: 'Optional navigation timeout in milliseconds.',
        },
      },
      required: ['sessionId', 'url'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_click',
    primitive: 'click',
    description:
      'Click an element by CSS selector. External submit/pay/delete/publish actions or risk="irreversible" require a valid humanConfirmationReceipt.',
    riskHint: 'guarded_irreversible',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Active browser session ID.' },
        selector: { type: 'string', description: 'CSS selector identifying the target element.' },
        requireHumanConfirm: {
          type: 'boolean',
          description: 'Force human confirmation gate before clicking.',
        },
        risk: {
          type: 'string',
          enum: ['read_only', 'reversible', 'irreversible'],
          description: 'Caller-declared risk classification for this action.',
        },
        humanConfirmationReceipt: HUMAN_CONFIRMATION_RECEIPT_JSON_SCHEMA,
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 30000,
          description: 'Optional action timeout in milliseconds.',
        },
      },
      required: ['sessionId', 'selector'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_fill',
    primitive: 'fill',
    description:
      'Replace the value of an input or textarea. Password and sensitive fields are automatically redacted to [REDACTED] in logs and traces.',
    riskHint: 'reversible',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Active browser session ID.' },
        selector: { type: 'string', description: 'CSS selector for the form field.' },
        value: { type: 'string', description: 'Text value to fill into the field.' },
        sensitive: {
          type: 'boolean',
          description: 'Explicitly treat this value as sensitive and redact in logs.',
        },
        requireHumanConfirm: {
          type: 'boolean',
          description: 'Force human confirmation before filling.',
        },
        risk: {
          type: 'string',
          enum: ['read_only', 'reversible', 'irreversible'],
          description: 'Caller-declared risk classification.',
        },
        humanConfirmationReceipt: INPUT_BOUND_HUMAN_CONFIRMATION_RECEIPT_JSON_SCHEMA,
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 30000,
          description: 'Optional action timeout in milliseconds.',
        },
      },
      required: ['sessionId', 'selector', 'value'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_type',
    primitive: 'type',
    description:
      'Type characters sequentially into an input field with optional per-keystroke delay. Automatically redacts password/sensitive inputs.',
    riskHint: 'reversible',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Active browser session ID.' },
        selector: { type: 'string', description: 'CSS selector for the input element.' },
        text: { type: 'string', description: 'Text to type sequentially.' },
        delayMs: {
          type: 'integer',
          minimum: 0,
          maximum: 500,
          description: 'Optional delay in milliseconds between keystrokes.',
        },
        sensitive: {
          type: 'boolean',
          description: 'Explicitly treat typed text as sensitive and redact in logs.',
        },
        requireHumanConfirm: {
          type: 'boolean',
          description: 'Force human confirmation before typing.',
        },
        risk: {
          type: 'string',
          enum: ['read_only', 'reversible', 'irreversible'],
          description: 'Caller-declared risk classification.',
        },
        humanConfirmationReceipt: INPUT_BOUND_HUMAN_CONFIRMATION_RECEIPT_JSON_SCHEMA,
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 30000,
          description: 'Optional action timeout in milliseconds.',
        },
      },
      required: ['sessionId', 'selector', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_wait_for',
    primitive: 'waitFor',
    description:
      'Wait for a DOM selector to reach a target state (visible/hidden/attached/detached) or for a page load state.',
    riskHint: 'read_only',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Active browser session ID.' },
        selector: { type: 'string', description: 'Optional CSS selector to wait for.' },
        state: {
          type: 'string',
          enum: ['visible', 'hidden', 'attached', 'detached'],
          description: 'Target selector state (defaults to visible).',
        },
        loadState: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'networkidle'],
          description: 'Optional page load state when no selector is provided.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 50,
          maximum: 30000,
          description: 'Maximum wait time in milliseconds.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_snapshot',
    primitive: 'snapshot',
    description:
      'Capture a bounded, structured interactive accessibility snapshot (role, name, selector, visible, disabled, redacted value) without bloating context.',
    riskHint: 'read_only',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Active browser session ID.' },
        maxElements: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum interactive elements returned (defaults to 80).',
        },
        maxTextLength: {
          type: 'integer',
          minimum: 16,
          maximum: 500,
          description: 'Maximum text length per element field (defaults to 120).',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_screenshot_viewport',
    primitive: 'screenshotViewport',
    description:
      'Capture a real viewport PNG screenshot to disk and return file path, dimensions, byte length, SHA-256 digest, and preview metadata.',
    riskHint: 'read_only',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Active browser session ID.' },
        label: { type: 'string', description: 'Optional filename label for the screenshot.' },
        includeInlineDataUri: {
          type: 'boolean',
          description: 'Include base64 data URI when image fits inline preview budget.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_screenshot_full_page',
    primitive: 'screenshotFullPage',
    description:
      'Capture a real full-page PNG screenshot to disk and return file path, dimensions, byte length, SHA-256 digest, and preview metadata.',
    riskHint: 'read_only',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Active browser session ID.' },
        label: { type: 'string', description: 'Optional filename label for the screenshot.' },
        includeInlineDataUri: {
          type: 'boolean',
          description: 'Include base64 data URI when image fits inline preview budget.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_preview_state',
    primitive: 'previewState',
    description:
      'Return current URL, page title, latest screenshot metadata, console error count, pending network failures, and latest 20 redacted actions for right-drawer display.',
    riskHint: 'read_only',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Active browser session ID.' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_close_session',
    primitive: 'closeSession',
    description:
      'Completely close the page, browser context, and Chromium process, clearing transient session state to prevent zombie browser processes.',
    riskHint: 'reversible',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Browser session ID to close.' },
        purgeArtifacts: {
          type: 'boolean',
          description: 'When true, also remove saved screenshot files for this session.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_create_profile',
    primitive: 'createProfile',
    description:
      'Create an isolated persistent browser profile directory (0700) with atomic metadata for storing per-tenant login sessions without cross-profile leakage.',
    riskHint: 'reversible',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: PROFILE_ID_JSON_SCHEMA,
        label: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional human-readable display label for the profile.',
        },
        tenantId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional tenant identifier metadata bound to this profile.',
        },
      },
      required: ['profileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_list_profiles',
    primitive: 'listProfiles',
    description:
      'List isolated persistent browser profiles on disk, optionally filtered by tenantId. Skips symlinks and invalid entries.',
    riskHint: 'read_only',
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional exact tenantId filter.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_delete_profile',
    primitive: 'deleteProfile',
    description:
      'Acquire exclusive profile lock, verify symlink and live browser fences, and permanently remove an idle persistent browser profile directory.',
    riskHint: 'guarded_irreversible',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: PROFILE_ID_JSON_SCHEMA,
      },
      required: ['profileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_open_with_profile',
    primitive: 'openWithProfile',
    description:
      'Launch a persistent Chromium session bound to an isolated profile under exclusive lock, enforcing Browser-level CDP 3xx SSRF guard, popup guard, and CAPTCHA pause.',
    riskHint: 'reversible',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: SESSION_ID_JSON_SCHEMA,
        profileId: PROFILE_ID_JSON_SCHEMA,
        url: {
          type: 'string',
          minLength: 1,
          maxLength: 2048,
          description: 'Optional allowlisted HTTP/HTTPS URL to navigate to immediately after opening the profile.',
        },
        createIfMissing: {
          type: 'boolean',
          description: 'Create the profile automatically if it does not yet exist (defaults to false).',
        },
        label: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional display label used when createIfMissing=true.',
        },
        tenantId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional tenantId metadata used when createIfMissing=true.',
        },
        waitUntil: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'networkidle', 'commit'],
          description: 'Navigation readiness event to wait for (defaults to domcontentloaded).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 60000,
          description: 'Optional navigation timeout in milliseconds.',
        },
      },
      required: ['sessionId', 'profileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_grab_element',
    primitive: 'grabElement',
    description:
      'Read-only inspect a page element by CSS selector, viewport CSS point {x, y}, or focused=true, returning 6-plane redacted DOM/ARIA/attributes/safe selectors and an optional fail-closed element_crop PNG without mutating DOM or latestScreenshot.',
    riskHint: 'read_only',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: SESSION_ID_JSON_SCHEMA,
        selector: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description:
            'CSS selector (or shadow-piercing host >> inner selector) identifying the target element.',
        },
        point: {
          type: 'object',
          description:
            'Viewport CSS coordinates { x, y } to hit-test via elementFromPoint (pierces open shadow DOM).',
          properties: {
            x: { type: 'number', minimum: 0, description: 'Viewport CSS X coordinate (>= 0).' },
            y: { type: 'number', minimum: 0, description: 'Viewport CSS Y coordinate (>= 0).' },
          },
          required: ['x', 'y'],
          additionalProperties: false,
        },
        focused: {
          type: 'boolean',
          const: true,
          description:
            'Inspect the currently focused element (document.activeElement, piercing open shadow DOM). Must be true when provided.',
        },
        includeScreenshot: {
          type: 'boolean',
          description: 'Capture a fail-closed element_crop PNG when safe and visible (defaults to true).',
        },
        includeInlineDataUri: {
          type: 'boolean',
          description:
            'Include base64 dataUri in inlinePreview when image fits inline preview budget (defaults to false).',
        },
        maxTextLength: {
          type: 'integer',
          minimum: 16,
          maximum: 2000,
          description: 'Maximum length for redacted text, value, ARIA, and attribute values (defaults to 400).',
        },
        maxAttributes: {
          type: 'integer',
          minimum: 1,
          maximum: 40,
          description: 'Maximum number of attributes returned (defaults to 20).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          maximum: 30000,
          description: 'Optional timeout in milliseconds for element crop capture.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
      oneOf: [
        { required: ['selector'] },
        { required: ['point'] },
        { required: ['focused'] },
      ],
    },
  },
] as const;

export function getBrowserOpsToolDefinitions(): readonly BrowserOpsToolDefinition[] {
  return BROWSER_OPS_TOOL_DEFINITIONS;
}

export function validateBrowserOpsToolArgs<TName extends BrowserOpsToolName>(
  toolName: TName,
  args: unknown,
): z.infer<(typeof BROWSER_OPS_TOOL_SCHEMAS)[TName]> {
  const schema = BROWSER_OPS_TOOL_SCHEMAS[toolName];
  return schema.parse(args) as z.infer<(typeof BROWSER_OPS_TOOL_SCHEMAS)[TName]>;
}

export function createBrowserOpsToolExecutor(engine: BrowserOpsEngine) {
  return async function executeBrowserOpsTool(
    toolName: BrowserOpsToolName,
    args: unknown,
  ) {
    switch (toolName) {
      case 'browser_open_url':
        return engine.openUrl(validateBrowserOpsToolArgs('browser_open_url', args));
      case 'browser_click':
        return engine.click(validateBrowserOpsToolArgs('browser_click', args));
      case 'browser_fill':
        return engine.fill(validateBrowserOpsToolArgs('browser_fill', args));
      case 'browser_type':
        return engine.type(validateBrowserOpsToolArgs('browser_type', args));
      case 'browser_wait_for':
        return engine.waitFor(validateBrowserOpsToolArgs('browser_wait_for', args));
      case 'browser_snapshot':
        return engine.snapshot(validateBrowserOpsToolArgs('browser_snapshot', args));
      case 'browser_screenshot_viewport':
        return engine.screenshotViewport(
          validateBrowserOpsToolArgs('browser_screenshot_viewport', args),
        );
      case 'browser_screenshot_full_page':
        return engine.screenshotFullPage(
          validateBrowserOpsToolArgs('browser_screenshot_full_page', args),
        );
      case 'browser_preview_state':
        return engine.previewState(validateBrowserOpsToolArgs('browser_preview_state', args));
      case 'browser_close_session':
        return engine.closeSession(validateBrowserOpsToolArgs('browser_close_session', args));
      case 'browser_create_profile':
        return engine.createProfile(validateBrowserOpsToolArgs('browser_create_profile', args));
      case 'browser_list_profiles':
        return engine.listProfiles(validateBrowserOpsToolArgs('browser_list_profiles', args));
      case 'browser_delete_profile':
        return engine.deleteProfile(validateBrowserOpsToolArgs('browser_delete_profile', args));
      case 'browser_open_with_profile':
        return engine.openWithProfile(
          validateBrowserOpsToolArgs('browser_open_with_profile', args),
        );
      case 'browser_grab_element':
        return engine.grabElement(
          validateBrowserOpsToolArgs('browser_grab_element', args),
        );
      default: {
        const exhaustive: never = toolName;
        throw new Error(`Unsupported browser ops tool: ${String(exhaustive)}`);
      }
    }
  };
}
