/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CDPSession, Locator, Page } from 'playwright';
import type { BrowserActionGuard } from './guard.ts';
import {
  type ElementBoundingBox,
  type GrabElementErrorResult,
  type GrabElementInput,
  type GrabElementScreenshotSuppressedReason,
  type GrabElementSuccessResult,
  type GrabbedElementAria,
  REDACTED_VALUE,
  type ScreenshotArtifact,
  type SensitiveFieldDescriptor,
} from './types.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_MAX_TEXT_LENGTH = 400;
const DEFAULT_MAX_ATTRIBUTES = 20;
const MAX_SUBTREE_NODES = 2000;
const MAX_OVERLAP_SCAN_NODES = 4000;
const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'ping',
  'poster',
  'cite',
  'data',
]);
const BLOCK_TEXT_TAGS = new Set([
  'div',
  'p',
  'li',
  'tr',
  'br',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'section',
  'article',
  'header',
  'footer',
  'pre',
  'blockquote',
  'td',
  'th',
  'button',
  'label',
]);
const NON_PROPAGATING_CONTAINER_TAGS = new Set([
  'html',
  'body',
  'main',
  'form',
  'section',
  'article',
  'nav',
  'aside',
  'header',
  'footer',
  'fieldset',
  'dialog',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'ul',
  'ol',
  'dl',
]);
const SRCDOC_SENSITIVE_HTML_PATTERN =
  /\b(?:type\s*=\s*['"]?password|autocomplete\s*=\s*['"]?(?:current-password|new-password|one-time-code|cc-[a-z-]+)|password|passwd|secret|token|apikey|api[_-]?key|otp|cvv|pin|ssn|cookie|bearer)\b/i;
const CSS_ATTR_EXPR_PATTERN =
  /(\[\s*)([a-zA-Z0-9_:-]+)(\s*(?:[*^$~|]?=)\s*)(?:"((?:\\.|[^"\\])*)"?|'((?:\\.|[^'\\])*)'?|([^"'\s\]]+))/g;
const RELATIVE_URL_WITH_PARAMS_PATTERN = /^(?!\s)(?:[^\s?#]*)(?:[?#][^\s]*=[^\s]*)$/;

interface RawRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface RawSelectorCandidate {
  candidate: string;
  rawIdentifier: string | null;
  kind: 'id' | 'testid' | 'name' | 'structural';
}

interface RawHostChainItem {
  rawId: string | null;
  escapedId: string | null;
  idUnique: boolean;
  rawTestId: string | null;
  escapedTestId: string | null;
  testIdUnique: boolean;
  structural: string;
}

interface RawAncestorInfo {
  desc: SensitiveFieldDescriptor;
  isContentEditable: boolean;
}

interface RawSubtreeChild {
  kind: 'text' | 'element';
  text?: string;
  node?: RawSubtreeNode;
}

interface RawSubtreeNode {
  tagName: string;
  desc: SensitiveFieldDescriptor;
  isContentEditable: boolean;
  liveValue: string | null;
  paintedPlaceholder: string | null;
  paintedAlt: string | null;
  display: string;
  rect: RawRect;
  directTextOverflowsBox: boolean;
  ownerSelectLocator: string | null;
  ownerSelectRect: RawRect | null;
  isHiddenByVisibility: boolean;
  structuralLocator: string;
  children: RawSubtreeChild[];
}

interface RawOverlappingNode {
  tagName: string;
  desc: SensitiveFieldDescriptor;
  ancestors: RawAncestorInfo[];
  display: string;
  rect: RawRect;
  directTextOverflowsBox: boolean;
  hasNonEnclosedVisibleDescendant: boolean;
  ownerSelectLocator: string | null;
  ownerSelectRect: RawRect | null;
  liveValue: string | null;
  paintedPlaceholder: string | null;
  paintedAlt: string | null;
  directText: string;
  structuralLocator: string;
}

interface RawAriaRefSummary {
  desc: SensitiveFieldDescriptor;
  isContentEditable: boolean;
  ancestors: RawAncestorInfo[];
  subtree: RawSubtreeNode;
}

interface RawGrabExtractionFound {
  found: true;
  url: string;
  matchedCount: number;
  tagName: string;
  role: string;
  visible: boolean;
  disabled: boolean;
  isFormControl: boolean;
  isContentEditable: boolean;
  liveValue: string | null;
  paintedPlaceholder: string | null;
  paintedAlt: string | null;
  buttonValue: string;
  directText: string;
  titleAttr: string;
  placeholderAttr: string;
  ariaLabelAttr: string;
  ariaValueTextAttr: string | null;
  associatedLabelRefs: RawAriaRefSummary[];
  labelledByRefs: RawAriaRefSummary[];
  describedByRefs: RawAriaRefSummary[];
  targetDesc: SensitiveFieldDescriptor;
  ancestors: RawAncestorInfo[];
  attributes: Array<[string, string]>;
  hostChain: RawHostChainItem[];
  localCandidates: RawSelectorCandidate[];
  subtree: RawSubtreeNode;
  hasOpaqueDescendant: boolean;
  subtreeTruncated: boolean;
  hasOverlappingOpaque: boolean;
  overlapScanTruncated: boolean;
  overlappingAncestorTexts: string[];
  overlappingNodes: RawOverlappingNode[];
  rect: RawRect;
  scrollX: number;
  scrollY: number;
  docWidth: number;
  docHeight: number;
}

interface RawGrabExtractionMissed {
  found: false;
  url: string;
  invalidSelector: boolean;
  reason: string;
}

type RawGrabExtraction = RawGrabExtractionFound | RawGrabExtractionMissed;

interface CdpDomNode {
  nodeId?: number;
  backendNodeId?: number;
  nodeType?: number;
  shadowRootType?: string;
  children?: CdpDomNode[];
  shadowRoots?: CdpDomNode[];
}

export interface ExecuteGrabElementParams {
  page: Page;
  guard: BrowserActionGuard;
  input: GrabElementInput;
  knownSensitiveValues: readonly string[];
  artifactDir: string;
  nextScreenshotSeq: () => number;
  maxInlinePreviewBytes: number;
  timeoutMs: number;
  traceId: string;
  startedAt: number;
}

export function redactSelectorForAudit(
  rawSelector: string,
  guard: BrowserActionGuard,
  knownSensitiveValues?: readonly string[],
): string {
  if (!rawSelector) return rawSelector;
  const scrubbedAttrs = rawSelector.replace(
    CSS_ATTR_EXPR_PATTERN,
    (
      match: string,
      open: string,
      attrName: string,
      op: string,
      dq?: string,
      sq?: string,
      bare?: string,
    ) => {
      if (!guard.isSensitiveAttributeName(attrName)) {
        return match;
      }
      const prefixLen = open.length + attrName.length + op.length;
      if (dq !== undefined) {
        const closed = match.endsWith('"') && match.length > prefixLen + 1;
        return `${open}${attrName}${op}"${REDACTED_VALUE}${closed ? '"' : ''}`;
      }
      if (sq !== undefined) {
        const closed = match.endsWith("'") && match.length > prefixLen + 1;
        return `${open}${attrName}${op}'${REDACTED_VALUE}${closed ? "'" : ''}`;
      }
      if (bare !== undefined) {
        return `${open}${attrName}${op}${REDACTED_VALUE}`;
      }
      return match;
    },
  );
  return guard.redactSensitiveText(scrubbedAttrs, knownSensitiveValues);
}

function parsePngDimensions(buffer: Buffer): { width: number; height: number } {
  if (buffer.byteLength < 24 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Captured element crop buffer is not a valid PNG binary');
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function hasSensitivePaintedAttribute(
  paintedPlaceholder: string | null,
  paintedAlt: string | null,
  guard: BrowserActionGuard,
  knownSensitiveValues: readonly string[],
): boolean {
  if (
    paintedPlaceholder &&
    guard.redactSensitiveText(paintedPlaceholder, knownSensitiveValues) !== paintedPlaceholder
  ) {
    return true;
  }
  if (paintedAlt && guard.redactSensitiveText(paintedAlt, knownSensitiveValues) !== paintedAlt) {
    return true;
  }
  return false;
}

function hasSensitiveAncestor(
  ancestors: readonly RawAncestorInfo[],
  guard: BrowserActionGuard,
): boolean {
  for (let i = 1; i < ancestors.length; i += 1) {
    const anc = ancestors[i]!;
    if (anc.isContentEditable && guard.isSensitiveFieldDescriptor(anc.desc)) {
      return true;
    }
    const tag = (anc.desc.tagName ?? '').toLowerCase();
    if (NON_PROPAGATING_CONTAINER_TAGS.has(tag)) {
      continue;
    }
    if (anc.desc.attributes) {
      for (const attrName of Object.keys(anc.desc.attributes)) {
        if (guard.isSensitiveAttributeName(attrName)) {
          return true;
        }
      }
    }
    if (guard.isSensitiveFieldDescriptor(anc.desc)) {
      return true;
    }
  }
  return false;
}

function redactCssStyleUrls(
  rawStyle: string,
  guard: BrowserActionGuard,
  knownSensitiveValues: readonly string[],
): string {
  const scrubbedUrls = rawStyle.replace(
    /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi,
    (_m, quote: string, rawUrl: string) =>
      `url(${quote}${guard.redactSensitiveUrl(rawUrl.trim())}${quote})`,
  );
  return guard.redactSensitiveText(scrubbedUrls, knownSensitiveValues);
}

function redactSrcsetAttribute(
  rawSrcset: string,
  guard: BrowserActionGuard,
  knownSensitiveValues: readonly string[],
): string {
  const parts = rawSrcset.split(',').map((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return trimmed;
    const spaceIdx = trimmed.search(/\s/);
    if (spaceIdx === -1) {
      return guard.redactSensitiveText(guard.redactSensitiveUrl(trimmed), knownSensitiveValues);
    }
    const urlPart = trimmed.slice(0, spaceIdx);
    const descriptorPart = trimmed.slice(spaceIdx);
    return `${guard.redactSensitiveText(guard.redactSensitiveUrl(urlPart), knownSensitiveValues)}${descriptorPart}`;
  });
  return guard.redactSensitiveText(parts.join(', '), knownSensitiveValues);
}

function redactAttributeValue(
  attrName: string,
  rawVal: string,
  targetIsSensitive: boolean,
  guard: BrowserActionGuard,
  knownSensitiveValues: readonly string[],
  maxTextLength: number,
): { value: string; redacted: boolean } {
  const lowerName = attrName.trim().toLowerCase();
  if (
    guard.isSensitiveAttributeName(attrName) ||
    (targetIsSensitive && (lowerName === 'value' || lowerName === 'aria-valuetext'))
  ) {
    return { value: REDACTED_VALUE, redacted: true };
  }

  let redactedFull: string;
  if (URL_ATTRIBUTES.has(lowerName)) {
    redactedFull = guard.redactSensitiveText(guard.redactSensitiveUrl(rawVal), knownSensitiveValues);
  } else if (lowerName === 'srcset') {
    redactedFull = redactSrcsetAttribute(rawVal, guard, knownSensitiveValues);
  } else if (lowerName === 'style') {
    redactedFull = redactCssStyleUrls(rawVal, guard, knownSensitiveValues);
  } else if (lowerName === 'srcdoc') {
    if (guard.isSensitiveAttributeName(rawVal) || SRCDOC_SENSITIVE_HTML_PATTERN.test(rawVal)) {
      return { value: REDACTED_VALUE, redacted: true };
    }
    const scrubbedAttrs = rawVal.replace(
      /\b((?:href|src|action)\s*=\s*)(["'])([^"']+)\2/gi,
      (_m, prefix: string, quote: string, u: string) =>
        `${prefix}${quote}${guard.redactSensitiveUrl(u)}${quote}`,
    );
    const scrubbedText = guard.redactSensitiveText(scrubbedAttrs, knownSensitiveValues);
    if (scrubbedText !== rawVal) {
      return { value: REDACTED_VALUE, redacted: true };
    }
    redactedFull = scrubbedText;
  } else if (RELATIVE_URL_WITH_PARAMS_PATTERN.test(rawVal)) {
    redactedFull = guard.redactSensitiveText(guard.redactSensitiveUrl(rawVal), knownSensitiveValues);
  } else {
    redactedFull = guard.redactSensitiveText(rawVal, knownSensitiveValues);
  }

  return {
    value: redactedFull.slice(0, maxTextLength),
    redacted: redactedFull !== rawVal,
  };
}

function isSafeIdentifier(
  rawIdentifier: string,
  candidate: string,
  guard: BrowserActionGuard,
  knownSensitiveValues: readonly string[],
): boolean {
  if (!rawIdentifier) return false;
  if (guard.isSensitiveAttributeName(rawIdentifier)) return false;
  if (guard.redactSensitiveText(rawIdentifier, knownSensitiveValues) !== rawIdentifier) return false;
  if (guard.redactSensitiveText(candidate, knownSensitiveValues) !== candidate) return false;
  return true;
}

function buildSafeSelectors(
  hostChain: readonly RawHostChainItem[],
  localCandidates: readonly RawSelectorCandidate[],
  guard: BrowserActionGuard,
  knownSensitiveValues: readonly string[],
): { selector: string; alternativeSelectors: string[] } {
  const safeHostSegments = hostChain.map((host) => {
    if (host.rawId && host.escapedId && host.idUnique) {
      const idCand = `#${host.escapedId}`;
      if (isSafeIdentifier(host.rawId, idCand, guard, knownSensitiveValues)) {
        return idCand;
      }
    }
    if (host.rawTestId && host.escapedTestId && host.testIdUnique) {
      const testIdCand = `[data-testid="${host.escapedTestId}"]`;
      if (isSafeIdentifier(host.rawTestId, testIdCand, guard, knownSensitiveValues)) {
        return testIdCand;
      }
    }
    return host.structural;
  });

  const prefix = safeHostSegments.length > 0 ? `${safeHostSegments.join(' >> ')} >> ` : '';
  const safeLocal: string[] = [];
  for (const item of localCandidates) {
    if (item.kind === 'structural') {
      if (!safeLocal.includes(item.candidate)) {
        safeLocal.push(item.candidate);
      }
      continue;
    }
    if (
      item.rawIdentifier &&
      isSafeIdentifier(item.rawIdentifier, item.candidate, guard, knownSensitiveValues) &&
      !safeLocal.includes(item.candidate)
    ) {
      safeLocal.push(item.candidate);
    }
  }

  const fullSelectors = safeLocal.map((localSel) => `${prefix}${localSel}`);
  const primary = fullSelectors[0] ?? `${prefix}*`;
  return {
    selector: primary,
    alternativeSelectors: fullSelectors.slice(1),
  };
}

function rectEncloses(outer: RawRect, inner: RawRect, tolerancePx = 1): boolean {
  return (
    inner.left >= outer.left - tolerancePx &&
    inner.top >= outer.top - tolerancePx &&
    inner.right <= outer.right + tolerancePx &&
    inner.bottom <= outer.bottom + tolerancePx
  );
}

function hasNonEnclosedVisibleDescendant(node: RawSubtreeNode, containerRect: RawRect): boolean {
  const checkChildren = (curr: RawSubtreeNode): boolean => {
    for (const child of curr.children) {
      if (child.kind !== 'element' || !child.node) continue;
      const c = child.node;
      if (c.display === 'contents') {
        if (checkChildren(c)) return true;
        continue;
      }
      if (!c.isHiddenByVisibility && (c.rect.width >= 1 || c.rect.height >= 1)) {
        if (!rectEncloses(containerRect, c.rect, 1)) {
          return true;
        }
      }
      if (c.directTextOverflowsBox) {
        return true;
      }
      if (checkChildren(c)) return true;
    }
    return false;
  };
  return checkChildren(node);
}

function resolveSensitiveNodeMask(
  node: RawSubtreeNode,
  addMask: (sel: string) => void,
): boolean {
  if (node.tagName === 'option' || node.tagName === 'optgroup') {
    if (
      !node.ownerSelectLocator ||
      !node.ownerSelectRect ||
      node.ownerSelectRect.width < 1 ||
      node.ownerSelectRect.height < 1
    ) {
      return false;
    }
    addMask(node.ownerSelectLocator);
    return true;
  }

  if (node.display === 'contents' || node.rect.width < 1 || node.rect.height < 1) {
    return false;
  }

  if (node.directTextOverflowsBox || hasNonEnclosedVisibleDescendant(node, node.rect)) {
    return false;
  }

  if (!node.structuralLocator) {
    return false;
  }
  addMask(node.structuralLocator);
  return true;
}

function collectSafeSubtreeTextAndMasks(
  rootNode: RawSubtreeNode,
  guard: BrowserActionGuard,
  knownSensitiveValues: readonly string[],
  collectMasks: boolean,
): {
  text: string;
  redacted: boolean;
  maskSelectors: string[];
  hasUnmaskedJoinedSecret: boolean;
  hasUnmaskableSensitiveDescendant: boolean;
} {
  const parts: string[] = [];
  const unmaskedTextChunks: string[] = [];
  const descriptorOnlyParts: string[] = [];
  const boundaryProbeParts: string[] = [];
  const maskSelectors: string[] = [];
  const seenMasks = new Set<string>();
  let redacted = false;
  let hasUnmaskableSensitiveDescendant = false;

  const addMask = (sel: string): void => {
    if (collectMasks && sel && !seenMasks.has(sel)) {
      seenMasks.add(sel);
      maskSelectors.push(sel);
    }
  };

  const walk = (node: RawSubtreeNode, isRoot: boolean, insideDirectTextMask: boolean): void => {
    let localDirectTextMask = insideDirectTextMask;
    if (!isRoot) {
      const descSensitive = guard.isSensitiveFieldDescriptor(node.desc);
      const liveValSensitive =
        node.liveValue !== null &&
        node.liveValue.length > 0 &&
        guard.redactSensitiveText(node.liveValue, knownSensitiveValues) !== node.liveValue;
      const paintedAttrSensitive = hasSensitivePaintedAttribute(
        node.paintedPlaceholder,
        node.paintedAlt,
        guard,
        knownSensitiveValues,
      );
      if (descSensitive || liveValSensitive || paintedAttrSensitive) {
        redacted = true;
        if (!insideDirectTextMask) {
          parts.push(` ${REDACTED_VALUE} `);
          if (collectMasks && !resolveSensitiveNodeMask(node, addMask)) {
            hasUnmaskableSensitiveDescendant = true;
          }
        }
        descriptorOnlyParts.push(` ${REDACTED_VALUE} `);
        boundaryProbeParts.push(` ${REDACTED_VALUE} `);
        return;
      }

      if (!insideDirectTextMask) {
        const directTextSensitive = node.children.some(
          (c) =>
            c.kind === 'text' &&
            !node.isHiddenByVisibility &&
            Boolean(c.text) &&
            guard.redactSensitiveText(c.text!, knownSensitiveValues) !== c.text!,
        );
        if (directTextSensitive) {
          redacted = true;
          parts.push(` ${REDACTED_VALUE} `);
          boundaryProbeParts.push(' ');
          if (collectMasks && !resolveSensitiveNodeMask(node, addMask)) {
            hasUnmaskableSensitiveDescendant = true;
          }
          localDirectTextMask = true;
        }
      }
    }

    for (const child of node.children) {
      if (child.kind === 'text') {
        if (!node.isHiddenByVisibility && child.text) {
          descriptorOnlyParts.push(child.text);
          boundaryProbeParts.push(child.text);
          if (!localDirectTextMask) {
            parts.push(child.text);
            const trimmed = child.text.replace(/\s+/g, ' ').trim();
            if (trimmed) unmaskedTextChunks.push(trimmed);
          }
        }
      } else if (child.node) {
        walk(child.node, false, localDirectTextMask);
      }
    }
    if (!isRoot && BLOCK_TEXT_TAGS.has(node.tagName)) {
      descriptorOnlyParts.push(' ');
      boundaryProbeParts.push(' ');
      if (!localDirectTextMask) {
        parts.push(' ');
      }
    }
  };

  walk(rootNode, true, false);
  const rawJoined = parts.join('').replace(/\s+/g, ' ').trim();
  const scrubbed = guard.redactSensitiveText(rawJoined, knownSensitiveValues);
  const descriptorJoined = descriptorOnlyParts.join('').replace(/\s+/g, ' ').trim();
  const descriptorScrubbed = guard.redactSensitiveText(descriptorJoined, knownSensitiveValues);
  const boundaryProbeJoined = boundaryProbeParts.join('').replace(/\s+/g, ' ').trim();
  const boundaryProbeScrubbed = guard.redactSensitiveText(boundaryProbeJoined, knownSensitiveValues);

  // Monotonic forward cursor on BOTH tight inline join and pre-mask boundary join guarantees
  // neither repeated tail substrings nor zero-whitespace preceding siblings hide straddled secrets.
  const missesUnmaskedInOrder = (candidate: string): boolean => {
    let cursor = 0;
    for (const chunk of unmaskedTextChunks) {
      const idx = candidate.indexOf(chunk, cursor);
      if (idx === -1) return true;
      cursor = idx + chunk.length;
    }
    return false;
  };

  const straddledTight = missesUnmaskedInOrder(descriptorScrubbed);
  const straddledProbe = missesUnmaskedInOrder(boundaryProbeScrubbed);
  const straddledBoundarySecret = straddledTight || straddledProbe;

  const hasUnmaskedJoinedSecret = scrubbed !== rawJoined || straddledBoundarySecret;
  if (hasUnmaskedJoinedSecret) {
    redacted = true;
  }
  const finalText = straddledProbe
    ? boundaryProbeScrubbed
    : straddledTight
      ? descriptorScrubbed
      : scrubbed;
  return {
    text: finalText,
    redacted,
    maskSelectors,
    hasUnmaskedJoinedSecret,
    hasUnmaskableSensitiveDescendant,
  };
}

function resolveAriaRefsText(
  refs: readonly RawAriaRefSummary[],
  guard: BrowserActionGuard,
  knownSensitiveValues: readonly string[],
  maxTextLength: number,
): { text: string | null; redacted: boolean } {
  if (refs.length === 0) return { text: null, redacted: false };
  const resolvedParts: string[] = [];
  let anyRedacted = false;

  for (const ref of refs) {
    const refSensitive =
      guard.isSensitiveFieldDescriptor(ref.desc) || hasSensitiveAncestor(ref.ancestors, guard);
    if (refSensitive) {
      anyRedacted = true;
      resolvedParts.push(REDACTED_VALUE);
      continue;
    }
    const { text, redacted } = collectSafeSubtreeTextAndMasks(
      ref.subtree,
      guard,
      knownSensitiveValues,
      false,
    );
    if (redacted) anyRedacted = true;
    if (text) resolvedParts.push(text);
  }

  const joined = resolvedParts.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined) return { text: null, redacted: anyRedacted };
  const finalRedacted = guard.redactSensitiveText(joined, knownSensitiveValues);
  if (finalRedacted !== joined) anyRedacted = true;
  return { text: finalRedacted.slice(0, maxTextLength), redacted: anyRedacted };
}

async function hasClosedShadowDomConflict(
  page: Page,
  clip: { left: number; top: number; right: number; bottom: number },
): Promise<boolean> {
  let cdp: CDPSession | null = null;
  try {
    cdp = await page.context().newCDPSession(page);
    const docRes = (await cdp.send('DOM.getDocument', {
      depth: -1,
      pierce: true,
    })) as { root?: CdpDomNode };
    if (!docRes?.root) {
      return true;
    }

    const closedHosts: number[] = [];
    const collectClosedHosts = (node: CdpDomNode): void => {
      if (Array.isArray(node.shadowRoots)) {
        let hasClosed = false;
        for (const sr of node.shadowRoots) {
          if (sr.shadowRootType === 'closed') {
            hasClosed = true;
          } else if (sr.shadowRootType === 'open') {
            collectClosedHosts(sr);
          }
        }
        if (hasClosed && typeof node.backendNodeId === 'number') {
          closedHosts.push(node.backendNodeId);
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          collectClosedHosts(child);
        }
      }
    };
    collectClosedHosts(docRes.root);

    if (closedHosts.length === 0) {
      return false;
    }

    for (const backendNodeId of closedHosts) {
      const resolved = (await cdp.send('DOM.resolveNode', { backendNodeId })) as {
        object?: { objectId?: string };
      };
      const objectId = resolved?.object?.objectId;
      if (!objectId) {
        return true;
      }
      const boxRes = (await cdp.send('Runtime.callFunctionOn', {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          if (!(this instanceof Element)) return { hidden: false, uncheckable: true };
          const s = window.getComputedStyle(this);
          if (s.display === 'none') return { hidden: true, uncheckable: false };
          const r = this.getBoundingClientRect();
          if (s.display === 'contents' || r.width < 1 || r.height < 1) {
            return { hidden: false, uncheckable: true };
          }
          return {
            hidden: false,
            uncheckable: false,
            left: r.left + window.scrollX,
            top: r.top + window.scrollY,
            right: r.right + window.scrollX,
            bottom: r.bottom + window.scrollY,
          };
        }`,
      })) as {
        result?: {
          value?: {
            hidden?: boolean;
            uncheckable?: boolean;
            left?: number;
            top?: number;
            right?: number;
            bottom?: number;
          };
        };
      };
      const v = boxRes?.result?.value;
      if (!v) return true;
      if (v.hidden) continue;
      if (v.uncheckable) return true;
      if (
        typeof v.left === 'number' &&
        typeof v.top === 'number' &&
        typeof v.right === 'number' &&
        typeof v.bottom === 'number' &&
        v.left < clip.right &&
        v.right > clip.left &&
        v.top < clip.bottom &&
        v.bottom > clip.top
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  } finally {
    if (cdp) {
      await cdp.detach().catch(() => undefined);
    }
  }
}

export async function executeGrabElement(
  params: ExecuteGrabElementParams,
): Promise<GrabElementSuccessResult | GrabElementErrorResult> {
  const {
    page,
    guard,
    input,
    knownSensitiveValues,
    artifactDir,
    nextScreenshotSeq,
    maxInlinePreviewBytes,
    timeoutMs,
    traceId,
    startedAt,
  } = params;

  const mode: 'selector' | 'point' | 'focused' =
    input.selector !== undefined ? 'selector' : input.point !== undefined ? 'point' : 'focused';
  const maxTextLength = input.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH;
  const maxAttributes = input.maxAttributes ?? DEFAULT_MAX_ATTRIBUTES;
  const includeScreenshot = input.includeScreenshot ?? true;
  const includeInlineDataUri = input.includeInlineDataUri ?? false;

  const extracted: RawGrabExtraction = await page.evaluate(
    ({ modeArg, selectorArg, pointArg, maxNodes, maxOverlapNodes, scanOverlapArg }) => {
      const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
      const OPAQUE_TAG_NAMES = new Set(['IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'CANVAS', 'VIDEO']);
      const FORM_CONTROL_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

      function snapshotRect(el: Element): RawRect {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      }

      function hasDirectTextOverflowingBox(
        el: Element,
        computed: CSSStyleDeclaration,
        box: RawRect,
      ): boolean {
        if (computed.overflowX === 'hidden' || computed.overflowX === 'clip') {
          if (computed.overflowY === 'hidden' || computed.overflowY === 'clip') {
            return false;
          }
        }
        for (const child of Array.from(el.childNodes)) {
          if (child.nodeType !== Node.TEXT_NODE) continue;
          if (!(child.nodeValue ?? '').trim()) continue;
          try {
            const range = document.createRange();
            range.selectNodeContents(child);
            const tr = range.getBoundingClientRect();
            if (tr.width < 1 && tr.height < 1) continue;
            if (
              tr.left < box.left - 2 ||
              tr.top < box.top - 2 ||
              tr.right > box.right + 2 ||
              tr.bottom > box.bottom + 2
            ) {
              return true;
            }
          } catch {
            // Range unsupported on detached node
          }
        }
        return false;
      }

      function getPaintedPlaceholder(el: Element, liveValue: string | null): string | null {
        const tag = el.tagName.toLowerCase();
        if ((tag === 'input' || tag === 'textarea') && (liveValue ?? '') === '') {
          const ph = el.getAttribute('placeholder');
          return ph && ph.length > 0 ? ph : null;
        }
        return null;
      }

      function getPaintedAlt(el: Element): string | null {
        const tag = el.tagName.toLowerCase();
        const typeAttr = (el.getAttribute('type') ?? '').toLowerCase();
        if (tag === 'img' || (tag === 'input' && typeAttr === 'image')) {
          const alt = el.getAttribute('alt');
          return alt && alt.length > 0 ? alt : null;
        }
        return null;
      }

      function resolveSelector(rawSel: string): {
        error?: string;
        matchedCount: number;
        target: Element | null;
      } {
        try {
          const list = document.querySelectorAll(rawSel);
          return { matchedCount: list.length, target: list[0] ?? null };
        } catch (nativeErr) {
          if (!rawSel.includes('>>')) {
            return {
              error: nativeErr instanceof Error ? nativeErr.message : String(nativeErr),
              matchedCount: 0,
              target: null,
            };
          }
          const segments = rawSel.split('>>').map((s) => s.trim());
          if (segments.length < 2 || segments.some((s) => !s)) {
            return {
              error: nativeErr instanceof Error ? nativeErr.message : String(nativeErr),
              matchedCount: 0,
              target: null,
            };
          }
          let roots: Array<Document | ShadowRoot> = [document];
          for (let i = 0; i < segments.length; i += 1) {
            const seg = segments[i]!;
            const nextElements: Element[] = [];
            for (const root of roots) {
              try {
                const matches = root.querySelectorAll(seg);
                for (const m of Array.from(matches)) {
                  nextElements.push(m);
                }
              } catch (segErr) {
                return {
                  error: segErr instanceof Error ? segErr.message : String(segErr),
                  matchedCount: 0,
                  target: null,
                };
              }
            }
            if (i === segments.length - 1) {
              return { matchedCount: nextElements.length, target: nextElements[0] ?? null };
            }
            roots = nextElements
              .map((el) => el.shadowRoot)
              .filter((sr): sr is ShadowRoot => sr !== null);
            if (roots.length === 0) {
              return { matchedCount: 0, target: null };
            }
          }
          return { matchedCount: 0, target: null };
        }
      }

      function resolvePoint(x: number, y: number): Element | null {
        let current = document.elementFromPoint(x, y);
        while (current && current.shadowRoot) {
          const deeper = current.shadowRoot.elementFromPoint(x, y);
          if (!deeper || deeper === current) break;
          current = deeper;
        }
        return current;
      }

      function resolveFocused(): Element | null {
        let current: Element | null = document.activeElement;
        while (current && current.shadowRoot && current.shadowRoot.activeElement) {
          const deeper = current.shadowRoot.activeElement;
          if (!deeper || deeper === current) break;
          current = deeper;
        }
        if (!current) return null;
        if (
          (current === document.body || current === document.documentElement) &&
          !(current as HTMLElement).isContentEditable
        ) {
          return null;
        }
        return current;
      }

      function extractDescriptor(el: Element): SensitiveFieldDescriptor {
        const tagName = el.tagName.toLowerCase();
        const typeAttr = el.getAttribute('type');
        const ariaLabel = el.getAttribute('aria-label') ?? '';
        const placeholder = el.getAttribute('placeholder') ?? '';
        const idAttr = el.getAttribute('id') ?? '';
        const nameAttr = el.getAttribute('name') ?? '';
        const autocompleteAttr = (el.getAttribute('autocomplete') ?? '').toLowerCase();

        // Merge ALL label[for], ancestor <label>, and aria-labelledby texts so none mask another
        const labelParts: string[] = [];
        const root = el.getRootNode();
        if (idAttr && (root instanceof Document || root instanceof ShadowRoot)) {
          for (const lbl of Array.from(root.querySelectorAll(`label[for="${CSS.escape(idAttr)}"]`))) {
            const t = (lbl.textContent ?? '').replace(/\s+/g, ' ').trim();
            if (t) labelParts.push(t);
          }
        }
        const parentLbl = el.closest('label');
        if (parentLbl && parentLbl !== el) {
          const t = (parentLbl.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (t) labelParts.push(t);
        }
        const labelledByAttr = el.getAttribute('aria-labelledby');
        if (labelledByAttr) {
          for (const refId of labelledByAttr.trim().split(/\s+/).filter(Boolean)) {
            const refEl =
              (root instanceof ShadowRoot ? root.getElementById(refId) : null) ??
              document.getElementById(refId);
            if (refEl) {
              const t = (refEl.textContent ?? '').replace(/\s+/g, ' ').trim();
              if (t) labelParts.push(t);
            }
          }
        }
        const associatedLabel = labelParts.join(' ').trim();

        const attributes: Record<string, string> = {};
        for (const attr of Array.from(el.attributes)) {
          attributes[attr.name] = attr.value;
        }

        return {
          tagName,
          type: typeAttr,
          autocomplete: autocompleteAttr,
          name: nameAttr,
          id: idAttr,
          ariaLabel,
          placeholder,
          associatedLabel,
          attributes,
        };
      }

      function buildLocalStructuralPath(el: Element): string {
        const segments: string[] = [];
        let curr: Element | null = el;
        while (curr && curr.nodeType === Node.ELEMENT_NODE) {
          const currTag = curr.tagName.toLowerCase();
          const parent: Element | null = curr.parentElement;
          if (!parent) {
            const rootNode = curr.getRootNode();
            if (rootNode instanceof ShadowRoot) {
              const rootSiblings = Array.from(rootNode.children).filter(
                (child) => child.tagName === curr!.tagName,
              );
              const idx = rootSiblings.indexOf(curr) + 1;
              segments.unshift(`${currTag}:nth-of-type(${idx})`);
            } else {
              segments.unshift(currTag);
            }
            break;
          }
          const siblings = Array.from(parent.children).filter(
            (child) => child.tagName === curr!.tagName,
          );
          const idx = siblings.indexOf(curr) + 1;
          segments.unshift(`${currTag}:nth-of-type(${idx})`);
          curr = parent;
        }
        return segments.join(' > ') || el.tagName.toLowerCase();
      }

      function buildFullStructuralLocator(el: Element): string {
        const chain: string[] = [];
        let curr: Element | null = el;
        while (curr) {
          chain.unshift(buildLocalStructuralPath(curr));
          const rootNode = curr.getRootNode();
          if (rootNode instanceof ShadowRoot) {
            curr = rootNode.host;
          } else {
            break;
          }
        }
        return chain.join(' >> ');
      }

      function collectAncestors(el: Element): RawAncestorInfo[] {
        const list: RawAncestorInfo[] = [];
        let curr: Element | null = el;
        while (curr) {
          list.push({
            desc: extractDescriptor(curr),
            isContentEditable: (curr as HTMLElement).isContentEditable === true,
          });
          if (curr.parentElement) {
            curr = curr.parentElement;
          } else {
            const rootNode = curr.getRootNode();
            curr = rootNode instanceof ShadowRoot ? rootNode.host : null;
          }
        }
        return list;
      }

      let target: Element | null = null;
      let matchedCount = 0;

      if (modeArg === 'selector' && selectorArg !== undefined) {
        const res = resolveSelector(selectorArg);
        if (res.error) {
          return {
            found: false,
            url: window.location.href,
            invalidSelector: true,
            reason: 'Invalid CSS selector syntax',
          };
        }
        target = res.target;
        matchedCount = res.matchedCount;
        if (!target) {
          return {
            found: false,
            url: window.location.href,
            invalidSelector: false,
            reason: 'No element matched the provided selector',
          };
        }
      } else if (modeArg === 'point' && pointArg !== undefined) {
        target = resolvePoint(pointArg.x, pointArg.y);
        matchedCount = target ? 1 : 0;
        if (!target) {
          return {
            found: false,
            url: window.location.href,
            invalidSelector: false,
            reason: `No element found at viewport point (${pointArg.x}, ${pointArg.y})`,
          };
        }
      } else {
        target = resolveFocused();
        matchedCount = target ? 1 : 0;
        if (!target) {
          return {
            found: false,
            url: window.location.href,
            invalidSelector: false,
            reason: 'No active focused element in document',
          };
        }
      }

      let nodeCount = 0;
      let subtreeTruncated = false;
      let hasOpaqueDescendant = OPAQUE_TAG_NAMES.has(target.tagName);
      const targetSubtreeSet = new Set<Element>();

      function buildSubtree(el: Element, isRoot: boolean): RawSubtreeNode {
        nodeCount += 1;
        targetSubtreeSet.add(el);
        const computed = window.getComputedStyle(el);
        const tag = el.tagName.toLowerCase();
        const box = snapshotRect(el);
        let liveValue: string | null = null;
        if (FORM_CONTROL_TAGS.has(el.tagName)) {
          liveValue = (el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value ?? '';
        }

        let ownerSelectLocator: string | null = null;
        let ownerSelectRect: RawRect | null = null;
        if (tag === 'option' || tag === 'optgroup') {
          const ownerSelect = el.closest('select');
          if (ownerSelect) {
            ownerSelectLocator = buildFullStructuralLocator(ownerSelect);
            ownerSelectRect = snapshotRect(ownerSelect);
          }
        }

        const children: RawSubtreeChild[] = [];
        if (OPAQUE_TAG_NAMES.has(el.tagName)) {
          hasOpaqueDescendant = true;
        } else {
          const visitChildNodes = (list: NodeListOf<ChildNode>): void => {
            for (const child of Array.from(list)) {
              if (nodeCount >= maxNodes) {
                subtreeTruncated = true;
                return;
              }
              if (child.nodeType === Node.TEXT_NODE) {
                const txt = child.nodeValue ?? '';
                if (txt) {
                  children.push({ kind: 'text', text: txt });
                }
              } else if (child.nodeType === Node.ELEMENT_NODE) {
                const childEl = child as Element;
                if (SKIP_TAGS.has(childEl.tagName)) continue;
                const childStyle = window.getComputedStyle(childEl);
                if (childStyle.display === 'none') continue;
                if (OPAQUE_TAG_NAMES.has(childEl.tagName)) {
                  targetSubtreeSet.add(childEl);
                  hasOpaqueDescendant = true;
                  continue;
                }
                children.push({ kind: 'element', node: buildSubtree(childEl, false) });
              }
            }
          };

          visitChildNodes(el.childNodes);
          if (el.shadowRoot && !subtreeTruncated) {
            visitChildNodes(el.shadowRoot.childNodes);
          }
        }

        return {
          tagName: tag,
          desc: extractDescriptor(el),
          isContentEditable: (el as HTMLElement).isContentEditable === true,
          liveValue,
          paintedPlaceholder: getPaintedPlaceholder(el, liveValue),
          paintedAlt: getPaintedAlt(el),
          display: computed.display.toLowerCase(),
          rect: box,
          directTextOverflowsBox: hasDirectTextOverflowingBox(el, computed, box),
          ownerSelectLocator,
          ownerSelectRect,
          isHiddenByVisibility: !isRoot && computed.visibility === 'hidden',
          structuralLocator: buildFullStructuralLocator(el),
          children,
        };
      }

      const subtree = buildSubtree(target, true);

      function buildAriaRefSummary(refEl: Element): RawAriaRefSummary {
        let refNodes = 0;
        const buildRefSubtree = (el: Element): RawSubtreeNode => {
          refNodes += 1;
          const computed = window.getComputedStyle(el);
          const tag = el.tagName.toLowerCase();
          const liveValue = FORM_CONTROL_TAGS.has(el.tagName)
            ? ((el as HTMLInputElement).value ?? '')
            : null;
          const children: RawSubtreeChild[] = [];
          if (!OPAQUE_TAG_NAMES.has(el.tagName)) {
            for (const child of Array.from(el.childNodes)) {
              if (refNodes >= 200) break;
              if (child.nodeType === Node.TEXT_NODE) {
                const txt = child.nodeValue ?? '';
                if (txt) children.push({ kind: 'text', text: txt });
              } else if (child.nodeType === Node.ELEMENT_NODE) {
                const childEl = child as Element;
                if (SKIP_TAGS.has(childEl.tagName)) continue;
                if (window.getComputedStyle(childEl).display === 'none') continue;
                children.push({ kind: 'element', node: buildRefSubtree(childEl) });
              }
            }
          }
          return {
            tagName: tag,
            desc: extractDescriptor(el),
            isContentEditable: (el as HTMLElement).isContentEditable === true,
            liveValue,
            paintedPlaceholder: getPaintedPlaceholder(el, liveValue),
            paintedAlt: getPaintedAlt(el),
            display: computed.display.toLowerCase(),
            rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
            directTextOverflowsBox: false,
            ownerSelectLocator: null,
            ownerSelectRect: null,
            isHiddenByVisibility: computed.visibility === 'hidden',
            structuralLocator: '',
            children,
          };
        };

        return {
          desc: extractDescriptor(refEl),
          isContentEditable: (refEl as HTMLElement).isContentEditable === true,
          ancestors: collectAncestors(refEl),
          subtree: buildRefSubtree(refEl),
        };
      }

      function lookupIdRefs(attrValue: string | null, ownerRoot: Node): RawAriaRefSummary[] {
        if (!attrValue) return [];
        const ids = attrValue.trim().split(/\s+/).filter(Boolean);
        const results: RawAriaRefSummary[] = [];
        for (const id of ids) {
          let refEl: Element | null = null;
          if (ownerRoot instanceof ShadowRoot) {
            refEl = ownerRoot.getElementById(id);
          }
          if (!refEl) {
            refEl = document.getElementById(id);
          }
          if (refEl) {
            results.push(buildAriaRefSummary(refEl));
          }
        }
        return results;
      }

      const targetRoot = target.getRootNode();
      const targetId = target.getAttribute('id') ?? '';
      const associatedLabelRefs: RawAriaRefSummary[] = [];
      if (targetId && (targetRoot instanceof Document || targetRoot instanceof ShadowRoot)) {
        for (const lbl of Array.from(targetRoot.querySelectorAll(`label[for="${CSS.escape(targetId)}"]`))) {
          associatedLabelRefs.push(buildAriaRefSummary(lbl));
        }
      }
      if (associatedLabelRefs.length === 0) {
        const parentLbl = target.closest('label');
        if (parentLbl && parentLbl !== target) {
          associatedLabelRefs.push(buildAriaRefSummary(parentLbl));
        }
      }

      const labelledByRefs = lookupIdRefs(target.getAttribute('aria-labelledby'), targetRoot);
      const describedByRefs = lookupIdRefs(target.getAttribute('aria-describedby'), targetRoot);

      // Build host chain (outermost -> innermost ShadowRoot host) and local selector candidates
      const hostChain: RawHostChainItem[] = [];
      let rootCursor: Node = targetRoot;
      while (rootCursor instanceof ShadowRoot) {
        const hostEl = rootCursor.host;
        const hostParentRoot = hostEl.getRootNode();
        const hostId = hostEl.getAttribute('id');
        const hostTestId = hostEl.getAttribute('data-testid');
        const canQueryHostRoot =
          hostParentRoot instanceof Document || hostParentRoot instanceof ShadowRoot;
        hostChain.unshift({
          rawId: hostId,
          escapedId: hostId ? CSS.escape(hostId) : null,
          idUnique: Boolean(
            hostId &&
              canQueryHostRoot &&
              hostParentRoot.querySelectorAll(`#${CSS.escape(hostId)}`).length === 1,
          ),
          rawTestId: hostTestId,
          escapedTestId: hostTestId ? CSS.escape(hostTestId) : null,
          testIdUnique: Boolean(
            hostTestId &&
              canQueryHostRoot &&
              hostParentRoot.querySelectorAll(`[data-testid="${CSS.escape(hostTestId)}"]`).length === 1,
          ),
          structural: buildLocalStructuralPath(hostEl),
        });
        rootCursor = hostParentRoot;
      }

      const localCandidates: RawSelectorCandidate[] = [];
      const queryRoot =
        targetRoot instanceof Document || targetRoot instanceof ShadowRoot ? targetRoot : document;
      const tagLower = target.tagName.toLowerCase();
      if (targetId) {
        const idCand = `#${CSS.escape(targetId)}`;
        if (queryRoot.querySelectorAll(idCand).length === 1) {
          localCandidates.push({ candidate: idCand, rawIdentifier: targetId, kind: 'id' });
        }
      }
      const testIdAttr = target.getAttribute('data-testid');
      if (testIdAttr) {
        const testIdCand = `[data-testid="${CSS.escape(testIdAttr)}"]`;
        if (queryRoot.querySelectorAll(testIdCand).length === 1) {
          localCandidates.push({ candidate: testIdCand, rawIdentifier: testIdAttr, kind: 'testid' });
        }
      }
      const nameAttr = target.getAttribute('name');
      if (nameAttr) {
        const nameCand = `${tagLower}[name="${CSS.escape(nameAttr)}"]`;
        if (queryRoot.querySelectorAll(nameCand).length === 1) {
          localCandidates.push({ candidate: nameCand, rawIdentifier: nameAttr, kind: 'name' });
        }
      }
      localCandidates.push({
        candidate: buildLocalStructuralPath(target),
        rawIdentifier: null,
        kind: 'structural',
      });

      const htmlTarget = target as HTMLElement;
      const typeAttr = target.getAttribute('type');
      const roleAttr = target.getAttribute('role');
      const inferredRole =
        roleAttr ||
        (tagLower === 'a' && target.hasAttribute('href')
          ? 'link'
          : tagLower === 'button'
            ? 'button'
            : tagLower === 'textarea'
              ? 'textbox'
              : tagLower === 'select'
                ? 'combobox'
                : tagLower === 'img'
                  ? 'img'
                  : /^h[1-6]$/.test(tagLower)
                    ? 'heading'
                    : tagLower === 'input'
                      ? typeAttr === 'checkbox'
                        ? 'checkbox'
                        : typeAttr === 'radio'
                          ? 'radio'
                          : typeAttr === 'submit' || typeAttr === 'button' || typeAttr === 'reset'
                            ? 'button'
                            : 'textbox'
                      : tagLower);

      const style = window.getComputedStyle(htmlTarget);
      const rect = snapshotRect(htmlTarget);
      const visible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number(style.opacity) !== 0 &&
        rect.width > 0 &&
        rect.height > 0;
      const disabled =
        target.hasAttribute('disabled') || target.getAttribute('aria-disabled') === 'true';

      const directText = Array.from(target.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.nodeValue ?? '')
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();

      const isFormControl = FORM_CONTROL_TAGS.has(target.tagName);
      const liveValue = isFormControl
        ? ((target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value ?? '')
        : null;
      const buttonValue =
        tagLower === 'input' && (typeAttr === 'submit' || typeAttr === 'button')
          ? ((target as HTMLInputElement).value ?? '')
          : '';

      const attributes: Array<[string, string]> = Array.from(target.attributes).map((attr) => [
        attr.name,
        attr.value,
      ]);

      const scrollX = window.scrollX;
      const scrollY = window.scrollY;
      const docWidth = Math.max(
        document.documentElement?.scrollWidth ?? 0,
        document.body?.scrollWidth ?? 0,
        window.innerWidth,
      );
      const docHeight = Math.max(
        document.documentElement?.scrollHeight ?? 0,
        document.body?.scrollHeight ?? 0,
        window.innerHeight,
      );

      // Scan non-descendant, non-ancestor visible elements overlapping the target clip rectangle
      let hasOverlappingOpaque = false;
      let overlapScanTruncated = false;
      const overlappingAncestorTexts: string[] = [];
      const overlappingNodes: RawOverlappingNode[] = [];

      const clipLeft = Math.max(0, rect.left + scrollX);
      const clipTop = Math.max(0, rect.top + scrollY);
      const clipRight = Math.min(docWidth, rect.right + scrollX);
      const clipBottom = Math.min(docHeight, rect.bottom + scrollY);
      const shouldScanOverlap =
        scanOverlapArg &&
        visible &&
        !hasOpaqueDescendant &&
        !subtreeTruncated &&
        clipRight - clipLeft >= 1 &&
        clipBottom - clipTop >= 1;

      if (shouldScanOverlap && document.documentElement) {
        const targetAncestorSet = new Set<Element>();
        let ancCursor: Element | null = target;
        while (ancCursor) {
          targetAncestorSet.add(ancCursor);
          if (ancCursor.parentElement) {
            ancCursor = ancCursor.parentElement;
          } else {
            const rn = ancCursor.getRootNode();
            ancCursor = rn instanceof ShadowRoot ? rn.host : null;
          }
        }

        const hasEscapingVisibleDescendant = (rootEl: Element, outerBox: RawRect): boolean => {
          let subChecked = 0;
          const stack: Element[] = Array.from(rootEl.children);
          if (rootEl.shadowRoot) {
            stack.push(...Array.from(rootEl.shadowRoot.children));
          }
          while (stack.length > 0 && subChecked < 200) {
            const c = stack.pop()!;
            subChecked += 1;
            if (SKIP_TAGS.has(c.tagName)) continue;
            const cs = window.getComputedStyle(c);
            if (cs.display === 'none') continue;
            const cr = c.getBoundingClientRect();
            if (cs.display !== 'contents' && cs.visibility !== 'hidden' && (cr.width >= 1 || cr.height >= 1)) {
              if (
                cr.left < outerBox.left - 1 ||
                cr.top < outerBox.top - 1 ||
                cr.right > outerBox.right + 1 ||
                cr.bottom > outerBox.bottom + 1
              ) {
                return true;
              }
            }
            for (const gc of Array.from(c.children)) stack.push(gc);
            if (c.shadowRoot) {
              for (const gc of Array.from(c.shadowRoot.children)) stack.push(gc);
            }
          }
          return false;
        };

        let scanned = 0;
        const walkOverlap = (el: Element): void => {
          if (scanned >= maxOverlapNodes) {
            overlapScanTruncated = true;
            return;
          }
          if (SKIP_TAGS.has(el.tagName) || targetSubtreeSet.has(el)) {
            return;
          }
          scanned += 1;
          const cs = window.getComputedStyle(el);
          if (cs.display === 'none') {
            return;
          }

          if (targetAncestorSet.has(el)) {
            // Do not flag ancestor shells themselves, but check bare text nodes on ancestors that paint into clip
            if (cs.visibility !== 'hidden' && Number(cs.opacity) !== 0) {
              for (const child of Array.from(el.childNodes)) {
                if (child.nodeType !== Node.TEXT_NODE) continue;
                const txt = (child.nodeValue ?? '').replace(/\s+/g, ' ').trim();
                if (!txt) continue;
                try {
                  const range = document.createRange();
                  range.selectNodeContents(child);
                  const tr = range.getBoundingClientRect();
                  const tLeft = tr.left + scrollX;
                  const tTop = tr.top + scrollY;
                  const tRight = tr.right + scrollX;
                  const tBottom = tr.bottom + scrollY;
                  if (
                    tr.width >= 1 &&
                    tr.height >= 1 &&
                    tLeft < clipRight &&
                    tRight > clipLeft &&
                    tTop < clipBottom &&
                    tBottom > clipTop
                  ) {
                    overlappingAncestorTexts.push(txt);
                  }
                } catch {
                  // Ignore range errors
                }
              }
            }
            for (const child of Array.from(el.children)) {
              walkOverlap(child);
              if (overlapScanTruncated) return;
            }
            if (el.shadowRoot) {
              for (const child of Array.from(el.shadowRoot.children)) {
                walkOverlap(child);
                if (overlapScanTruncated) return;
              }
            }
            return;
          }

          const r = snapshotRect(el);
          const docL = r.left + scrollX;
          const docT = r.top + scrollY;
          const docR = r.right + scrollX;
          const docB = r.bottom + scrollY;
          const intersects =
            r.width >= 1 &&
            r.height >= 1 &&
            docL < clipRight &&
            docR > clipLeft &&
            docT < clipBottom &&
            docB > clipTop;

          if (OPAQUE_TAG_NAMES.has(el.tagName)) {
            if (intersects) {
              hasOverlappingOpaque = true;
            }
            return;
          }

          if (intersects && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0) {
            const ovTag = el.tagName.toLowerCase();
            const ovLiveVal = FORM_CONTROL_TAGS.has(el.tagName)
              ? ((el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value ?? '')
              : null;
            const ovDirectText = Array.from(el.childNodes)
              .filter((n) => n.nodeType === Node.TEXT_NODE)
              .map((n) => n.nodeValue ?? '')
              .join(' ')
              .replace(/\s+/g, ' ')
              .trim();
            let ovOwnerSelectLocator: string | null = null;
            let ovOwnerSelectRect: RawRect | null = null;
            if (ovTag === 'option' || ovTag === 'optgroup') {
              const sel = el.closest('select');
              if (sel) {
                ovOwnerSelectLocator = buildFullStructuralLocator(sel);
                ovOwnerSelectRect = snapshotRect(sel);
              }
            }
            overlappingNodes.push({
              tagName: ovTag,
              desc: extractDescriptor(el),
              ancestors: collectAncestors(el),
              display: cs.display.toLowerCase(),
              rect: r,
              directTextOverflowsBox: hasDirectTextOverflowingBox(el, cs, r),
              hasNonEnclosedVisibleDescendant: hasEscapingVisibleDescendant(el, r),
              ownerSelectLocator: ovOwnerSelectLocator,
              ownerSelectRect: ovOwnerSelectRect,
              liveValue: ovLiveVal,
              paintedPlaceholder: getPaintedPlaceholder(el, ovLiveVal),
              paintedAlt: getPaintedAlt(el),
              directText: ovDirectText,
              structuralLocator: buildFullStructuralLocator(el),
            });
          }

          // Recurse into children even if parent didn't intersect (display:contents / position:absolute / overflow)
          for (const child of Array.from(el.children)) {
            walkOverlap(child);
            if (overlapScanTruncated) return;
          }
          if (el.shadowRoot) {
            for (const child of Array.from(el.shadowRoot.children)) {
              walkOverlap(child);
              if (overlapScanTruncated) return;
            }
          }
        };

        walkOverlap(document.documentElement);
      }

      return {
        found: true,
        url: window.location.href,
        matchedCount,
        tagName: tagLower,
        role: inferredRole,
        visible,
        disabled,
        isFormControl,
        isContentEditable: htmlTarget.isContentEditable === true,
        liveValue,
        paintedPlaceholder: getPaintedPlaceholder(target, liveValue),
        paintedAlt: getPaintedAlt(target),
        buttonValue,
        directText,
        titleAttr: target.getAttribute('title') ?? '',
        placeholderAttr: target.getAttribute('placeholder') ?? '',
        ariaLabelAttr: target.getAttribute('aria-label') ?? '',
        ariaValueTextAttr: target.getAttribute('aria-valuetext'),
        associatedLabelRefs,
        labelledByRefs,
        describedByRefs,
        targetDesc: extractDescriptor(target),
        ancestors: collectAncestors(target),
        attributes,
        hostChain,
        localCandidates,
        subtree,
        hasOpaqueDescendant,
        subtreeTruncated,
        hasOverlappingOpaque,
        overlapScanTruncated,
        overlappingAncestorTexts,
        overlappingNodes,
        rect,
        scrollX,
        scrollY,
        docWidth,
        docHeight,
      };
    },
    {
      modeArg: mode,
      selectorArg: input.selector,
      pointArg: input.point,
      maxNodes: MAX_SUBTREE_NODES,
      maxOverlapNodes: MAX_OVERLAP_SCAN_NODES,
      scanOverlapArg: includeScreenshot,
    },
  );

  const redactedUrl = guard.redactSensitiveUrl(extracted.url);

  if (!extracted.found) {
    const safeReason = guard.redactSensitiveText(extracted.reason, knownSensitiveValues);
    return {
      ok: false,
      code: extracted.invalidSelector ? 'INVALID_SELECTOR' : 'ELEMENT_NOT_FOUND',
      action: 'grabElement',
      sessionId: input.sessionId,
      mode,
      url: redactedUrl,
      reason: safeReason,
      traceId,
    };
  }

  // Single-source-of-truth sensitivity determination in Node via guard.ts
  const descriptorSensitive = guard.isSensitiveFieldDescriptor(extracted.targetDesc);
  const sensitiveAncestor = hasSensitiveAncestor(extracted.ancestors, guard);
  const directTextHasSecret =
    extracted.directText.length > 0 &&
    guard.redactSensitiveText(extracted.directText, knownSensitiveValues) !== extracted.directText;
  const liveValueHasSecret =
    extracted.liveValue !== null &&
    extracted.liveValue.length > 0 &&
    guard.redactSensitiveText(extracted.liveValue, knownSensitiveValues) !== extracted.liveValue;
  const paintedAttrHasSecret = hasSensitivePaintedAttribute(
    extracted.paintedPlaceholder,
    extracted.paintedAlt,
    guard,
    knownSensitiveValues,
  );

  const targetIsSensitive =
    descriptorSensitive ||
    sensitiveAncestor ||
    directTextHasSecret ||
    liveValueHasSecret ||
    paintedAttrHasSecret;

  let anyRedacted = targetIsSensitive;

  // Plane 1: element.value (redacted before slicing; sensitive form/contenteditable is ALWAYS [REDACTED])
  let value: string | null = null;
  if (targetIsSensitive && (extracted.isFormControl || extracted.isContentEditable)) {
    value = REDACTED_VALUE;
    anyRedacted = true;
  } else if (extracted.isFormControl && extracted.liveValue !== null) {
    const scrubbedVal = guard.redactSensitiveText(extracted.liveValue, knownSensitiveValues);
    if (scrubbedVal !== extracted.liveValue) anyRedacted = true;
    value = scrubbedVal.slice(0, maxTextLength);
  }

  // Plane 2: element.text (sensitive-aware subtree traversal + mask candidate collection)
  let text: string;
  let maskSelectors: string[] = [];
  let hasUnmaskedJoinedSecret = false;
  let hasUnmaskableSensitiveDescendant = false;
  if (targetIsSensitive) {
    text = REDACTED_VALUE;
    anyRedacted = true;
  } else {
    const subtreeResult = collectSafeSubtreeTextAndMasks(
      extracted.subtree,
      guard,
      knownSensitiveValues,
      true,
    );
    if (subtreeResult.redacted) anyRedacted = true;
    text = subtreeResult.text.slice(0, maxTextLength);
    maskSelectors = subtreeResult.maskSelectors;
    hasUnmaskedJoinedSecret = subtreeResult.hasUnmaskedJoinedSecret;
    hasUnmaskableSensitiveDescendant = subtreeResult.hasUnmaskableSensitiveDescendant;
  }

  // Plane 3: element.aria
  const labelledByRes = resolveAriaRefsText(
    extracted.labelledByRefs,
    guard,
    knownSensitiveValues,
    maxTextLength,
  );
  const describedByRes = resolveAriaRefsText(
    extracted.describedByRefs,
    guard,
    knownSensitiveValues,
    maxTextLength,
  );
  const assocLabelRes = resolveAriaRefsText(
    extracted.associatedLabelRefs,
    guard,
    knownSensitiveValues,
    maxTextLength,
  );
  if (labelledByRes.redacted || describedByRes.redacted || assocLabelRes.redacted) {
    anyRedacted = true;
  }

  const rawAriaLabel = extracted.ariaLabelAttr.trim();
  const scrubbedAriaLabel = rawAriaLabel
    ? guard.redactSensitiveText(rawAriaLabel, knownSensitiveValues)
    : '';
  if (rawAriaLabel && scrubbedAriaLabel !== rawAriaLabel) {
    anyRedacted = true;
  }
  const safeAriaLabel = scrubbedAriaLabel ? scrubbedAriaLabel.slice(0, maxTextLength) : null;

  const resolvedLabel = assocLabelRes.text ?? safeAriaLabel;
  const scrubbedTitle = extracted.titleAttr
    ? guard.redactSensitiveText(extracted.titleAttr, knownSensitiveValues)
    : '';
  if (extracted.titleAttr && scrubbedTitle !== extracted.titleAttr) {
    anyRedacted = true;
  }
  const safeTitle = scrubbedTitle.slice(0, maxTextLength);

  const scrubbedPlaceholder = extracted.placeholderAttr
    ? guard.redactSensitiveText(extracted.placeholderAttr, knownSensitiveValues)
    : '';
  if (extracted.placeholderAttr && scrubbedPlaceholder !== extracted.placeholderAttr) {
    anyRedacted = true;
  }
  const safePlaceholder = scrubbedPlaceholder.slice(0, maxTextLength);

  let safeButtonVal = '';
  if (!targetIsSensitive && extracted.buttonValue) {
    const scrubbedBtn = guard.redactSensitiveText(extracted.buttonValue, knownSensitiveValues);
    if (scrubbedBtn !== extracted.buttonValue) anyRedacted = true;
    safeButtonVal = scrubbedBtn.slice(0, maxTextLength);
  }

  let valueText: string | null = null;
  if (extracted.ariaValueTextAttr !== null && extracted.ariaValueTextAttr.length > 0) {
    if (targetIsSensitive) {
      valueText = REDACTED_VALUE;
      anyRedacted = true;
    } else {
      const scrubbedVt = guard.redactSensitiveText(
        extracted.ariaValueTextAttr,
        knownSensitiveValues,
      );
      if (scrubbedVt !== extracted.ariaValueTextAttr) anyRedacted = true;
      valueText = scrubbedVt.slice(0, maxTextLength);
    }
  }

  const accessibleName = (
    labelledByRes.text ||
    safeAriaLabel ||
    assocLabelRes.text ||
    safeButtonVal ||
    text ||
    safeTitle ||
    safePlaceholder
  ).slice(0, maxTextLength);

  const aria: GrabbedElementAria = {
    role: extracted.role,
    accessibleName,
    label: resolvedLabel,
    labelledBy: labelledByRes.text,
    describedBy: describedByRes.text,
    valueText,
  };

  // Plane 4: element.attributes (bounded to maxAttributes, redacted before slicing)
  const attributes: Record<string, string> = {};
  for (const [attrName, attrVal] of extracted.attributes.slice(0, maxAttributes)) {
    const res = redactAttributeValue(
      attrName,
      attrVal,
      targetIsSensitive,
      guard,
      knownSensitiveValues,
      maxTextLength,
    );
    if (res.redacted) anyRedacted = true;
    attributes[attrName] = res.value;
  }

  // Plane 5: element.selector & alternativeSelectors (strict leak-free whitelist)
  const { selector, alternativeSelectors } = buildSafeSelectors(
    extracted.hostChain,
    extracted.localCandidates,
    guard,
    knownSensitiveValues,
  );

  const boundingBox: ElementBoundingBox | null =
    extracted.rect.width > 0 && extracted.rect.height > 0
      ? {
          x: extracted.rect.left,
          y: extracted.rect.top,
          width: extracted.rect.width,
          height: extracted.rect.height,
        }
      : null;

  // Evaluate overlapping non-descendant elements painted into clip rectangle (Bugbot #5112779425)
  let hasUnmaskableOverlapSecret = false;
  const seenOverlapMasks = new Set<string>(maskSelectors);
  const addOverlapMask = (sel: string): void => {
    if (sel && !seenOverlapMasks.has(sel)) {
      seenOverlapMasks.add(sel);
      maskSelectors.push(sel);
    }
  };

  if (includeScreenshot && !targetIsSensitive) {
    for (const ancText of extracted.overlappingAncestorTexts) {
      if (guard.redactSensitiveText(ancText, knownSensitiveValues) !== ancText) {
        hasUnmaskableOverlapSecret = true;
        anyRedacted = true;
        break;
      }
    }

    const nonSensitiveOverlapTexts: string[] = [];
    for (const ov of extracted.overlappingNodes) {
      const ovSensitive =
        guard.isSensitiveFieldDescriptor(ov.desc) ||
        hasSensitiveAncestor(ov.ancestors, guard) ||
        (ov.liveValue !== null &&
          ov.liveValue.length > 0 &&
          guard.redactSensitiveText(ov.liveValue, knownSensitiveValues) !== ov.liveValue) ||
        hasSensitivePaintedAttribute(
          ov.paintedPlaceholder,
          ov.paintedAlt,
          guard,
          knownSensitiveValues,
        ) ||
        (ov.directText.length > 0 &&
          guard.redactSensitiveText(ov.directText, knownSensitiveValues) !== ov.directText);

      if (!ovSensitive) {
        if (ov.directText) nonSensitiveOverlapTexts.push(ov.directText);
        continue;
      }

      anyRedacted = true;
      if (ov.tagName === 'option' || ov.tagName === 'optgroup') {
        if (
          ov.ownerSelectLocator &&
          ov.ownerSelectRect &&
          ov.ownerSelectRect.width >= 1 &&
          ov.ownerSelectRect.height >= 1
        ) {
          addOverlapMask(ov.ownerSelectLocator);
        } else {
          hasUnmaskableOverlapSecret = true;
        }
      } else if (
        ov.display === 'contents' ||
        ov.rect.width < 1 ||
        ov.rect.height < 1 ||
        ov.directTextOverflowsBox ||
        ov.hasNonEnclosedVisibleDescendant ||
        !ov.structuralLocator
      ) {
        hasUnmaskableOverlapSecret = true;
      } else {
        addOverlapMask(ov.structuralLocator);
      }
    }

    if (nonSensitiveOverlapTexts.length > 1) {
      const joinedOv = nonSensitiveOverlapTexts.join('');
      if (guard.redactSensitiveText(joinedOv, knownSensitiveValues) !== joinedOv) {
        hasUnmaskableOverlapSecret = true;
        anyRedacted = true;
      }
    }
  }

  // Plane 6: Fail-Closed element crop screenshot (zero scroll, zero DOM write, never mutates latestScreenshot)
  let screenshot: ScreenshotArtifact | null = null;
  let screenshotSuppressedReason: GrabElementScreenshotSuppressedReason | null = null;

  if (!includeScreenshot) {
    screenshotSuppressedReason = 'DISABLED_BY_CALLER';
  } else if (targetIsSensitive) {
    screenshotSuppressedReason = 'SENSITIVE_ELEMENT_REDACTED';
  } else if (
    hasUnmaskedJoinedSecret ||
    hasUnmaskableSensitiveDescendant ||
    hasUnmaskableOverlapSecret
  ) {
    screenshotSuppressedReason = 'SENSITIVE_DESCENDANT_UNMASKABLE';
    anyRedacted = true;
  } else if (
    extracted.hasOpaqueDescendant ||
    extracted.subtreeTruncated ||
    extracted.hasOverlappingOpaque ||
    extracted.overlapScanTruncated
  ) {
    // Harmless opaque or truncated fail-closed suppression must NOT fabricate element.redacted=true
    screenshotSuppressedReason = 'SENSITIVE_DESCENDANT_UNMASKABLE';
  } else if (!extracted.visible || !boundingBox) {
    screenshotSuppressedReason = 'ELEMENT_NOT_VISIBLE';
  } else {
    const docLeft = extracted.rect.left + extracted.scrollX;
    const docTop = extracted.rect.top + extracted.scrollY;
    const docRight = extracted.rect.right + extracted.scrollX;
    const docBottom = extracted.rect.bottom + extracted.scrollY;

    const clipLeft = Math.max(0, docLeft);
    const clipTop = Math.max(0, docTop);
    const clipRight = Math.min(extracted.docWidth, docRight);
    const clipBottom = Math.min(extracted.docHeight, docBottom);
    const clipWidth = clipRight - clipLeft;
    const clipHeight = clipBottom - clipTop;

    if (clipWidth < 1 || clipHeight < 1) {
      screenshotSuppressedReason = 'ELEMENT_OUT_OF_VIEWPORT';
    } else if (
      await hasClosedShadowDomConflict(page, {
        left: clipLeft,
        top: clipTop,
        right: clipRight,
        bottom: clipBottom,
      })
    ) {
      screenshotSuppressedReason = 'SENSITIVE_DESCENDANT_UNMASKABLE';
    } else {
      const verifiedMasks: Locator[] = [];
      let maskFailed = false;
      for (const maskSel of maskSelectors) {
        const loc = page.locator(maskSel);
        const count = await loc.count().catch(() => 0);
        if (count !== 1) {
          maskFailed = true;
          break;
        }
        verifiedMasks.push(loc);
      }

      if (maskFailed) {
        screenshotSuppressedReason = 'SENSITIVE_DESCENDANT_UNMASKABLE';
      } else {
        let pngBuffer: Buffer | null = null;
        try {
          pngBuffer = await page.screenshot({
            type: 'png',
            fullPage: true,
            clip: {
              x: clipLeft,
              y: clipTop,
              width: clipWidth,
              height: clipHeight,
            },
            ...(verifiedMasks.length > 0
              ? { mask: verifiedMasks, maskColor: '#111827' }
              : {}),
            timeout: timeoutMs,
          });
        } catch (err) {
          if (verifiedMasks.length > 0) {
            // Fail closed if Playwright cannot apply required sensitive descendant masks
            screenshotSuppressedReason = 'SENSITIVE_DESCENDANT_UNMASKABLE';
          } else {
            throw err;
          }
        }

        if (pngBuffer !== null) {
          const { width, height } = parsePngDimensions(pngBuffer);
          const sha256 = crypto.createHash('sha256').update(pngBuffer).digest('hex');
          const seq = String(nextScreenshotSeq()).padStart(4, '0');
          const fileName = `${seq}-element-crop.png`;
          await fs.mkdir(artifactDir, { recursive: true });
          const filePath = path.join(artifactDir, fileName);
          await fs.writeFile(filePath, pngBuffer);

          const canInline = includeInlineDataUri && pngBuffer.byteLength <= maxInlinePreviewBytes;
          screenshot = {
            path: filePath,
            fileName,
            kind: 'element_crop',
            mimeType: 'image/png',
            width,
            height,
            byteLength: pngBuffer.byteLength,
            sha256,
            capturedAt: new Date().toISOString(),
            url: redactedUrl,
            label: 'element-crop',
            inlinePreview: {
              mimeType: 'image/png',
              encoding: 'base64',
              byteLength: pngBuffer.byteLength,
              truncated: includeInlineDataUri && !canInline,
              dataUri: canInline ? `data:image/png;base64,${pngBuffer.toString('base64')}` : null,
            },
          };
        }
      }
    }
  }

  return {
    ok: true,
    action: 'grabElement',
    sessionId: input.sessionId,
    mode,
    url: redactedUrl,
    element: {
      tagName: extracted.tagName,
      selector,
      alternativeSelectors,
      matchedCount: extracted.matchedCount,
      visible: extracted.visible,
      disabled: extracted.disabled,
      isSensitive: targetIsSensitive,
      redacted: anyRedacted,
      text,
      value,
      aria,
      attributes,
      boundingBox,
    },
    screenshot,
    screenshotSuppressedReason,
    durationMs: Date.now() - startedAt,
    traceId,
  };
}
