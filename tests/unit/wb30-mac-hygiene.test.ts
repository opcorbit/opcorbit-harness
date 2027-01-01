/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Immutable PR-2b-1a unit guards (`E-T1-01` single-module SSR, `E-T1-02` WCAG AA & audit fallback).
 * Strictly ZERO runtime import of `UnifiedWorkbench.tsx` or `@opcorbit/plane1-*`
 * so root Vitest and CI execute deterministically without Plane 1/desktop aliases.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '../../contracts/identity';
import { inspectUiCopy } from '../../contracts/ui-copy-guard';
import { recentConversations } from '../../app/cockpit/wb30/scope';
import { ChatWorkspace } from '../../features/assignment/wb30/chat/ChatWorkspace';
import { WorkComposer } from '../../features/assignment/wb30/chat/WorkComposer';
import { createChatSubmissionGate } from '../../features/assignment/wb30/chat/submission';
import type { ChatDestination, ChatMessage } from '../../features/assignment/wb30/chat/types';
import { BotDirectory } from '../../features/administration/wb30/directory/BotDirectory';
import { BotProfile } from '../../features/administration/wb30/profile/BotProfile';
import { Overview } from '../../features/administration/wb30/profile/Overview';
import type { BotProfileProps, ProfileBot, ProfileOverview } from '../../features/administration/wb30/profile/types';
import { WorkbenchNav } from '../../features/shell/wb30/WorkbenchNav';
import { HomeWorkspace } from '../../features/today/wb30/HomeWorkspace';
import type { HomeWorkItem, HomeWorkspaceProps } from '../../features/today/wb30/types';
import { TurnDrawer } from '../../features/assignment/wb30/turn/TurnDrawer';
import type { TurnDrawerProps } from '../../features/assignment/wb30/turn/types';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

function visibleText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hexToRgb(hex: string): readonly [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((ch) => ch + ch)
          .join('')
      : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractRuleTokens(css: string, selectorRegex: RegExp): Record<string, string> {
  const match = selectorRegex.exec(css);
  if (!match?.[1]) {
    throw new Error(`Missing CSS rule block for ${selectorRegex}`);
  }
  const tokens: Record<string, string> = {};
  const propRe = /(--(?:wb30|home)-[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\s*;/g;
  let propMatch: RegExpExecArray | null;
  while ((propMatch = propRe.exec(match[1])) !== null) {
    if (propMatch[1] && propMatch[2]) {
      tokens[propMatch[1]] = propMatch[2];
    }
  }
  return tokens;
}

const sampleDestination: ChatDestination = {
  botId: 'bot_researcher',
  draftId: 'draft-1',
  space: { kind: 'project', projectId: 'wb30-opcorbit', label: 'OpcOrbit' },
  modelId: 'gemini-4-neon',
};

const sampleProfileBot: ProfileBot = {
  botId: 'bot_researcher',
  name: '研究员',
  description: '核查资料、整理依据与方案对比',
  status: 'enabled',
  icon: 'researcher',
  tone: 'blue',
};

const sampleOverviewWithLocations: ProfileOverview = {
  conversations: [],
  suggestions: [],
  locations: [{ scope: { kind: 'project', projectId: 'wb30-opcorbit' }, label: 'OpcOrbit', description: '已授权项目空间' }],
  work: [],
};

const sampleOverviewEmptyLocations: ProfileOverview = {
  conversations: [],
  suggestions: [],
  locations: [],
  work: [],
};

function makeProfileHost(
  overview: ProfileOverview,
  overrides: Partial<BotProfileProps & { readonly desktopCopyMode?: boolean }> = {},
): BotProfileProps & { readonly desktopCopyMode?: boolean } {
  return {
    contextId: 'ctx-1',
    mode: 'connected',
    bot: { status: 'ready', value: sampleProfileBot },
    tab: 'overview',
    overview: { status: 'ready', value: overview },
    onTabChange: () => {},
    ...overrides,
  };
}

describe('E-T1-01 (unit): single-component SSR desktop copy hygiene & Web zero regression', () => {
  it('keeps this root unit test strictly free of UnifiedWorkbench / @opcorbit/plane1-* runtime imports', () => {
    const selfSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    expect(selfSource).not.toMatch(/from\s+['"][^'"]*UnifiedWorkbench/);
    expect(selfSource).not.toMatch(/from\s+['"]@opcorbit\/plane1-/);
  });

  it('WorkComposer suppresses partial-access & non-simulated channel noise in desktop mode while staying honest on offline-stub', () => {
    const gate = createChatSubmissionGate(() => 'req-1');
    const baseProps = {
      access: { canWrite: true },
      bot: { id: 'bot_researcher', label: '研究员', glyph: 'book' as const, tone: 'blue' as const },
      destination: sampleDestination,
      draft: { text: '', revision: '0', attachments: [], quotes: [] },
      gate,
      modelLabel: 'gemini-4-neon',
      onDraftTextChange: () => {},
      onSubmit: async () => ({
        status: 'rejected' as const,
        operationId: 'op-1',
        message: 'unused',
      }),
    };

    const desktopByosHtml = renderToStaticMarkup(
      createElement(WorkComposer, {
        ...baseProps,
        executionChannel: { configuredModelId: 'gemini-4-neon', actualChannel: 'byos_internal_self_use' },
        suppressPartialNotices: true,
      }),
    );
    const desktopByosText = visibleText(desktopByosHtml);
    expect(inspectUiCopy(desktopByosText, 'main_card')).toEqual({
      ok: true,
      surface: 'main_card',
      violations: [],
    });
    expect(desktopByosText).not.toContain('部分接入');
    expect(desktopByosText).not.toContain('离线模拟');
    expect(desktopByosHtml).not.toContain('data-testid="composer-execution-channel"');
    expect(desktopByosHtml).toContain('data-actual-channel="byos_internal_self_use"');

    const desktopOfflineHtml = renderToStaticMarkup(
      createElement(WorkComposer, {
        ...baseProps,
        executionChannel: {
          configuredModelId: 'gemini-4-neon',
          actualChannel: 'offline-stub',
          actualModelVersion: 'offline-stub-v1',
        },
        suppressPartialNotices: true,
      }),
    );
    const desktopOfflineText = visibleText(desktopOfflineHtml);
    expect(inspectUiCopy(desktopOfflineText, 'main_card').ok).toBe(true);
    expect(desktopOfflineText).not.toContain('部分接入');
    expect(desktopOfflineHtml).toContain('data-testid="composer-execution-channel"');
    expect(desktopOfflineText).toContain('离线模拟');

    const desktopNoSubmitText = visibleText(
      renderToStaticMarkup(
        createElement(WorkComposer, {
          ...baseProps,
          onSubmit: undefined,
          suppressPartialNotices: true,
        }),
      ),
    );
    expect(desktopNoSubmitText).toContain('当前通道暂未开通消息发送。');
    expect(desktopNoSubmitText).not.toContain('部分接入');

    // Web default regression check: preserves original notice unchanged
    const webDefaultText = visibleText(
      renderToStaticMarkup(
        createElement(WorkComposer, {
          ...baseProps,
          executionChannel: { configuredModelId: 'gemini-4-neon', actualChannel: 'offline-stub' },
        }),
      ),
    );
    expect(webDefaultText).toContain('部分接入 · 当前通道不支持传输附件。');
  });

  it('Overview & BotProfile switch to 适用项目 without 部分接入 in desktopCopyMode while preserving 可用位置 in Web default', () => {
    const desktopWithLocText = visibleText(
      renderToStaticMarkup(
        createElement(Overview, {
          bot: sampleProfileBot,
          data: sampleOverviewWithLocations,
          host: makeProfileHost(sampleOverviewWithLocations, {
            desktopCopyMode: true,
            onOpenLocation: () => {},
          }),
          go: () => {},
          leave: (next) => next(),
        }),
      ),
    );
    expect(inspectUiCopy(desktopWithLocText, 'main_card')).toEqual({
      ok: true,
      surface: 'main_card',
      violations: [],
    });
    expect(desktopWithLocText).toContain('适用项目');
    expect(desktopWithLocText).not.toContain('可用位置');
    expect(desktopWithLocText).not.toContain('部分接入');

    const desktopEmptyLocText = visibleText(
      renderToStaticMarkup(
        createElement(Overview, {
          bot: sampleProfileBot,
          data: sampleOverviewEmptyLocations,
          host: makeProfileHost(sampleOverviewEmptyLocations, { desktopCopyMode: true }),
          go: () => {},
          leave: (next) => next(),
        }),
      ),
    );
    expect(inspectUiCopy(desktopEmptyLocText, 'main_card').ok).toBe(true);
    expect(desktopEmptyLocText).toContain('暂无适用项目');
    expect(desktopEmptyLocText).toContain('未单独指定（随工作区默认）');
    expect(desktopEmptyLocText).not.toContain('可用位置');
    expect(desktopEmptyLocText).not.toContain('部分接入');

    const desktopProfileText = visibleText(
      renderToStaticMarkup(
        createElement(
          BotProfile,
          makeProfileHost(sampleOverviewWithLocations, {
            desktopCopyMode: true,
            limitations: { overview: '仅展示当前已授权项目摘要。' },
          }),
        ),
      ),
    );
    expect(inspectUiCopy(desktopProfileText, 'main_card').ok).toBe(true);
    expect(desktopProfileText).toContain('仅展示当前已授权项目摘要。');
    expect(desktopProfileText).not.toContain('部分接入');

    // Web default negative control protecting features/administration/wb30/profile/tests/run.cjs:403,422-440
    const webOverviewText = visibleText(
      renderToStaticMarkup(
        createElement(Overview, {
          bot: sampleProfileBot,
          data: sampleOverviewEmptyLocations,
          host: makeProfileHost(sampleOverviewEmptyLocations),
          go: () => {},
          leave: (next) => next(),
        }),
      ),
    );
    expect(webOverviewText).toContain('可用位置');
    expect(webOverviewText).toContain('暂无可用位置');
    expect(webOverviewText).toContain('部分接入 · 待宿主提供');

    const webProfileText = visibleText(
      renderToStaticMarkup(
        createElement(
          BotProfile,
          makeProfileHost(sampleOverviewWithLocations, {
            limitations: { overview: '概览仍待接通。' },
          }),
        ),
      ),
    );
    expect(webProfileText).toContain('部分接入 · 概览仍待接通。');
  });

  it('WorkbenchNav renders SSR-safe bottom-left BYOS capsule and respects suppressPartialNotices', () => {
    const desktopNavHtml = renderToStaticMarkup(
      createElement(WorkbenchNav, {
        activeSection: 'apps',
        collapsed: false,
        theme: 'light',
        suppressPartialNotices: true,
        byosNoticeCapsule: {
          label: '内部自用模式',
          fullNotice: INTERNAL_SELF_USE_NOTICE,
          testId: 'byos-status-capsule',
        },
        onNavigate: () => {},
        onCollapsedChange: () => {},
      }),
    );
    const desktopNavText = visibleText(desktopNavHtml);
    expect(inspectUiCopy(desktopNavText, 'navigation')).toEqual({
      ok: true,
      surface: 'navigation',
      violations: [],
    });
    expect(desktopNavText).toContain('固定功能暂不可用');
    expect(desktopNavText).not.toContain('部分接入');
    expect(desktopNavHtml).toContain('data-testid="byos-status-capsule"');
    expect(desktopNavHtml).toContain('aria-label="内部自用模式"');
    expect(desktopNavHtml).toContain('aria-expanded="false"');
    expect(desktopNavHtml).toContain('aria-haspopup="dialog"');
    expect(desktopNavHtml).not.toContain('title="内部自用模式');

    // Web default preserves original partial-access status prefix and omits capsule
    const webNavHtml = renderToStaticMarkup(
      createElement(WorkbenchNav, {
        activeSection: 'apps',
        collapsed: false,
        theme: 'light',
        onNavigate: () => {},
        onCollapsedChange: () => {},
      }),
    );
    expect(visibleText(webNavHtml)).toContain('部分接入 · 固定功能暂不可用');
    expect(webNavHtml).not.toContain('data-testid="byos-status-capsule"');
  });
});

describe('E-T1-02 (unit): WCAG AA >= 4.5:1 BYOS capsule/popover contrast & UnifiedWorkbench audit fallback', () => {
  it('guarantees WCAG AA >= 4.5:1 contrast across light and dark tokens in WorkbenchNav.module.css and workbench.css', () => {
    const navCss = fs.readFileSync(
      path.join(REPO_ROOT, 'features/shell/wb30/WorkbenchNav.module.css'),
      'utf8',
    );
    const wbCss = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/workbench.css'), 'utf8');

    const lightCapsule = extractRuleTokens(navCss, /\.shell\s+\.byosCapsule\s*\{([^}]+)\}/);
    const darkCapsule = extractRuleTokens(navCss, /\.shell\[data-theme='dark'\]\s+\.byosCapsule\s*\{([^}]+)\}/);
    const lightPopover = extractRuleTokens(navCss, /\.byosPopover\s*\{([^}]+)\}/);
    const darkPopover = extractRuleTokens(navCss, /\.byosPopover\[data-theme='dark'\]\s*\{([^}]+)\}/);
    const wbLightPopover = extractRuleTokens(wbCss, /\.wb30-byos-popover\s*\{([^}]+)\}/);
    const wbDarkPopover = extractRuleTokens(wbCss, /\.wb30-byos-popover\[data-theme='dark'\]\s*\{([^}]+)\}/);

    expect(contrastRatio(lightCapsule['--wb30-byos-capsule-fg']!, lightCapsule['--wb30-byos-capsule-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightCapsule['--wb30-byos-capsule-hover-fg']!, lightCapsule['--wb30-byos-capsule-hover-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkCapsule['--wb30-byos-capsule-fg']!, darkCapsule['--wb30-byos-capsule-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkCapsule['--wb30-byos-capsule-hover-fg']!, darkCapsule['--wb30-byos-capsule-hover-bg']!)).toBeGreaterThanOrEqual(4.5);

    for (const tokens of [lightPopover, darkPopover, wbLightPopover, wbDarkPopover]) {
      const bg = tokens['--wb30-byos-popover-bg']!;
      expect(contrastRatio(tokens['--wb30-byos-popover-title']!, bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens['--wb30-byos-popover-fg']!, bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens['--wb30-byos-popover-accent']!, bg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('guards UnifiedWorkbench.tsx audit fallback (?? IP01_INTERNAL_NOTICE), desktop props, and dynamic offline-stub gate', () => {
    const wbSource = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/UnifiedWorkbench.tsx'), 'utf8');

    // Audit fallback when capsule popover is closed MUST NOT read undefined
    expect(wbSource).not.toMatch(
      /querySelector\('\[data-testid="byos-boundary-notice-text"\]'\)\?\.textContent\s*\?\?\s*undefined/,
    );
    expect(wbSource).toMatch(
      /querySelector\('\[data-testid="byos-boundary-notice-text"\]'\)\?\.textContent\s*\?\?\s*IP01_INTERNAL_NOTICE/,
    );

    // Desktop chrome gates bottom full-width notice, wires capsule & desktop copy modes
    expect(wbSource).toMatch(/\{!isDesktop\s*&&\s*<p className="wb30-notice" data-testid="byos-boundary-notice-text">\{IP01_INTERNAL_NOTICE\}<\/p>\}/);
    expect(wbSource).toMatch(/byosNoticeCapsule=\{isDesktop\s*\?/);
    expect(wbSource).toMatch(/suppressPartialNotices=\{isDesktop\}/);
    expect(wbSource).toMatch(/desktopCopyMode=\{isDesktop\}/);
    expect(wbSource).toMatch(/if\s*\(\(!isDesktop\s*\|\|\s*dtoIsOfflineStub\)\s*&&\s*dto\.connectionId\s*!==\s*'conn-offline-stub'\)/);
    // R1 guards: B11 never borrows chat/workspace channel when executionChannel is null,
    // desktop drafting discloses local synthetic generation, and fallback overview never invents defaultModel
    expect(wbSource).toMatch(/dto\.connectionId === 'conn-offline-stub' \|\| dto\.executionChannel == null \? 'offline-stub' : dto\.executionChannel/);
    expect(wbSource).toContain('本地合成配置草稿（不消耗模型额度）');
    expect(wbSource).not.toMatch(/defaultModel:\s*state\.engineSelection\.model/);
  });
});

describe('E-T3-01 (unit): ChatWorkspace desktop compact footer & top channel dedup + Web zero regression', () => {
  const convRef = {
    conversationId: 'conv-c03',
    botId: 'bot_researcher',
    projectId: 'wb30-buycn',
  } as const;
  const chatDestination: ChatDestination = {
    draftId: 'draft-c03',
    botId: 'bot_researcher',
    conversationId: 'conv-c03',
    space: { kind: 'project', projectId: 'wb30-buycn', label: 'BuyCN' },
    modelId: 'gemini-4-neon',
  };
  const citedReply: ChatMessage = {
    source: { ...convRef, messageId: 'msg-cited-1', runId: 'run-cited-1' },
    role: 'assistant',
    senderName: '研究员',
    blocks: [[{ kind: 'text', text: '建议先上 4 家老客户。' }, { kind: 'citation', citationId: 'cit-1' }]],
    citations: [{ id: 'cit-1', number: 1, label: '试用报名表.xlsx' }],
  };
  const plainReply: ChatMessage = {
    source: { ...convRef, messageId: 'msg-plain-2' },
    role: 'assistant',
    senderName: '研究员',
    blocks: [[{ kind: 'text', text: '好的，我已同步记录后续跟进节奏。' }]],
    citations: [],
  };
  const runOnlyReply: ChatMessage = {
    source: { ...convRef, messageId: 'msg-run-3', runId: 'run-only-3' },
    role: 'assistant',
    senderName: '研究员',
    blocks: [[{ kind: 'text', text: '已完成无引用核查。' }]],
    citations: [],
  };
  const optimisticReply: ChatMessage = {
    source: { ...convRef, messageId: 'client_tmp_4' },
    role: 'assistant',
    senderName: '研究员',
    blocks: [[{ kind: 'text', text: '本地未落库占位消息' }]],
    citations: [],
  };

  function extractArticleHtml(fullHtml: string, matchText: string): string {
    const articles = fullHtml.match(/<article\b[\s\S]*?<\/article>/g) ?? [];
    const found = articles.find((item) => item.includes(matchText));
    if (!found) {
      throw new Error(`Missing <article> containing "${matchText}"`);
    }
    return found;
  }

  it('exposes all 4 non-exclusive actions on both cited and plain persisted assistant replies and suppresses duplicate top channel banner in desktop mode', () => {
    const gate = createChatSubmissionGate(() => 'req-c03');
    const composerEl = createElement(WorkComposer, {
      access: { canWrite: true },
      bot: { id: 'bot_researcher', label: '研究员', glyph: 'book', tone: 'blue' },
      destination: chatDestination,
      draft: { text: '', revision: '0', attachments: [], quotes: [] },
      gate,
      modelLabel: 'gemini-4-neon',
      executionChannel: { configuredModelId: 'gemini-4-neon', actualChannel: 'offline-stub' },
      suppressPartialNotices: true,
      onDraftTextChange: () => {},
    });

    const desktopHtml = renderToStaticMarkup(
      createElement(ChatWorkspace, {
        title: '首批试用方案',
        bot: { id: 'bot_researcher', label: '研究员', glyph: 'book', tone: 'blue' },
        destination: chatDestination,
        thread: {
          status: 'ready',
          ref: convRef,
          messages: [citedReply, plainReply, optimisticReply],
        },
        access: { canWrite: true },
        executionChannel: { configuredModelId: 'gemini-4-neon', actualChannel: 'offline-stub' },
        desktopCompactActions: true,
        composer: composerEl,
        onFillSuggestion: () => {},
        onOpenDetail: () => {},
        onOpenExecutionLog: () => {},
        onSplitMessageTask: () => {},
        onToggleBookmark: () => {},
      }),
    );

    // Top channel banner suppressed when composer is present under desktopCompactActions
    expect(desktopHtml).not.toContain('data-testid="workspace-execution-channel"');
    expect(desktopHtml).toContain('data-testid="composer-execution-channel"');

    // Cited reply: non-exclusive 1 处依据 + 执行记录 + 拆分任务 + 个人收藏
    const citedArticle = extractArticleHtml(desktopHtml, '建议先上 4 家老客户。');
    expect(citedArticle).toContain('1 处依据');
    expect(citedArticle).toContain('执行记录');
    expect(citedArticle).toContain('拆分任务');
    expect(citedArticle).toContain('个人收藏');

    // Plain reply (no citations, no ResultCard, no runId): still exposes 本轮详情 + 执行记录 + 拆分任务 + 个人收藏
    const plainArticle = extractArticleHtml(desktopHtml, '好的，我已同步记录后续跟进节奏。');
    expect(plainArticle).toContain('本轮详情');
    expect(plainArticle).toContain('执行记录');
    expect(plainArticle).toContain('拆分任务');
    expect(plainArticle).toContain('个人收藏');

    // Unpersisted client_* optimistic reply hides persisted-only turn/bookmark actions in desktop compact mode
    const optimisticArticle = extractArticleHtml(desktopHtml, '本地未落库占位消息');
    expect(optimisticArticle).not.toContain('本轮详情');
    expect(optimisticArticle).not.toContain('执行记录');
    expect(optimisticArticle).not.toContain('拆分任务');
    expect(optimisticArticle).not.toContain('个人收藏');

    // suppressTopChannelBanner works even when composer is mounted externally (as in UnifiedWorkbench)
    const externalComposerHtml = renderToStaticMarkup(
      createElement(ChatWorkspace, {
        title: '首批试用方案',
        bot: { id: 'bot_researcher', label: '研究员', glyph: 'book', tone: 'blue' },
        destination: chatDestination,
        thread: { status: 'ready', ref: convRef, messages: [citedReply] },
        access: { canWrite: true },
        executionChannel: { configuredModelId: 'gemini-4-neon', actualChannel: 'byos_internal_self_use' },
        desktopCompactActions: true,
        suppressTopChannelBanner: true,
        onFillSuggestion: () => {},
        onOpenDetail: () => {},
        onOpenExecutionLog: () => {},
        onSplitMessageTask: () => {},
        onToggleBookmark: () => {},
      }),
    );
    expect(externalComposerHtml).not.toContain('data-testid="workspace-execution-channel"');
  });

  it('preserves default Web ChatWorkspace DOM structure and mutual-exclusion semantics with zero regression', () => {
    const webHtml = renderToStaticMarkup(
      createElement(ChatWorkspace, {
        title: '首批试用方案',
        bot: { id: 'bot_researcher', label: '研究员', glyph: 'book', tone: 'blue' },
        destination: chatDestination,
        thread: {
          status: 'ready',
          ref: convRef,
          messages: [citedReply, plainReply, runOnlyReply],
        },
        access: { canWrite: true },
        executionChannel: { configuredModelId: 'gemini-4-neon', actualChannel: 'offline-stub' },
        onFillSuggestion: () => {},
        onOpenDetail: () => {},
        onOpenExecutionLog: () => {},
        onSplitMessageTask: () => {},
        onToggleBookmark: () => {},
      }),
    );

    // Web default retains top workspace-execution-channel
    expect(webHtml).toContain('data-testid="workspace-execution-channel"');

    // Cited reply in Web mode shows 1 处依据 only (no compact 执行记录 / 拆分任务 injection)
    const citedArticle = extractArticleHtml(webHtml, '建议先上 4 家老客户。');
    expect(citedArticle).toContain('1 处依据');
    expect(citedArticle).not.toContain('执行记录');
    expect(citedArticle).not.toContain('拆分任务');

    // Plain reply without citations or runId/turnId keeps Web default (no 本轮详情 / 执行记录 / 拆分任务)
    const plainArticle = extractArticleHtml(webHtml, '好的，我已同步记录后续跟进节奏。');
    expect(plainArticle).not.toContain('本轮详情');
    expect(plainArticle).not.toContain('执行记录');
    expect(plainArticle).not.toContain('拆分任务');

    // Non-cited reply with runId keeps Web default 本轮详情 without 执行记录 / 拆分任务
    const runOnlyArticle = extractArticleHtml(webHtml, '已完成无引用核查。');
    expect(runOnlyArticle).toContain('本轮详情');
    expect(runOnlyArticle).not.toContain('执行记录');
    expect(runOnlyArticle).not.toContain('拆分任务');
  });

  it('guards UnifiedWorkbench.tsx wiring of display-hygiene helpers and desktop .wb30-turn-actions deduplication', () => {
    const wbSource = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/UnifiedWorkbench.tsx'), 'utf8');
    expect(wbSource).toMatch(/from\s+['"]\.\/wb30\/display-hygiene['"]/);
    expect(wbSource).toContain('formatActorDisplayName');
    expect(wbSource).toContain('formatBotDisplayMeta');
    expect(wbSource).toContain('formatSpaceDisplayName');
    expect(wbSource).toMatch(/desktopCompactActions=\{isDesktop\}/);
    expect(wbSource).toMatch(/suppressTopChannelBanner=\{isDesktop\}/);
    expect(wbSource).toMatch(/\{!isDesktop\s*&&\s*currentMessage\s*&&\s*messageRef\s*&&\s*<div className="wb30-actions wb30-turn-actions"/);
    // R1 regression guards: S1-01 per-message runId isolation, S1-02 detail card targetLabel hygiene, #5111592066 clean fallback
    expect(wbSource).toMatch(/const turnRunId = wb30TurnMessage\s*\?\s*\(turnPanel\?\.source\?\.runId \?\? wb30TurnMessage\.runId \?\? undefined\)/);
    expect(wbSource).toMatch(/card\.targetLabel\s*\?\s*\{\s*targetLabel:\s*formatSpaceDisplayName\(/);
    expect(wbSource).not.toContain("b.name !== meta.name ? b.name + ' · '");
  });
});

describe('E-T2-01 (unit): sidebar run indicators, H01 dual-column active tasks, WCAG AA >= 4.5:1 & Web zero regression', () => {
  const baseHomeProps: HomeWorkspaceProps = {
    theme: 'light',
    page: 'overview',
    onNavigate: () => {},
    displayName: 'Zane',
    localHour: 10,
    today: '2026-12-30',
    inbox: { status: 'ready', data: [] },
    agenda: {
      status: 'ready',
      data: [{ kind: 'task', id: 'task-1', title: '复核试用客户名单', day: '2026-12-30', time: '14:00', done: false }],
    },
    continuations: { status: 'ready', data: [] },
    favorites: { status: 'ready', data: [] },
    recent: { status: 'ready', data: [] },
    onOpenDecision: () => {},
    onOpenItem: () => {},
    onClosePanel: () => {},
  };

  it('recentConversations attaches optional runIndicator without breaking legacy callers or prototype keys', () => {
    const sampleThreads = [
      { conversationId: 'conv-a', botId: 'bot_researcher', title: '会话 A', updatedAt: '2026-12-30T10:00:00.000Z' },
      { conversationId: 'conv-b', botId: 'bot_researcher', title: '会话 B', updatedAt: '2026-12-30T09:00:00.000Z' },
      { conversationId: 'toString', botId: 'bot_researcher', title: '原型键防污染', updatedAt: '2026-12-30T08:00:00.000Z' },
    ] as const;

    const legacyItems = recentConversations('wb30-opcorbit', sampleThreads).flatMap((g) => g.items);
    expect(legacyItems.every((item) => item.runIndicator === undefined)).toBe(true);

    const mappedItems = recentConversations('wb30-opcorbit', sampleThreads, {
      'conv-a': 'running',
      'conv-b': 'needs_decision',
    }).flatMap((g) => g.items);
    expect(mappedItems.find((i) => i.id === 'conv-a')?.runIndicator).toBe('running');
    expect(mappedItems.find((i) => i.id === 'conv-b')?.runIndicator).toBe('needs_decision');
    expect(mappedItems.find((i) => i.id === 'toString')?.runIndicator).toBe('idle');

    const fnItems = recentConversations('wb30-opcorbit', sampleThreads, (cid) =>
      cid === 'conv-a' ? 'running' : 'idle',
    ).flatMap((g) => g.items);
    expect(fnItems.find((i) => i.id === 'conv-a')?.runIndicator).toBe('running');
    expect(fnItems.find((i) => i.id === 'conv-b')?.runIndicator).toBe('idle');
  });

  it('WorkbenchNav renders running/needs_decision/idle indicators with accessible labels and preserves zero-indicator Web baseline', () => {
    const withIndicatorsHtml = renderToStaticMarkup(
      createElement(WorkbenchNav, {
        activeSection: 'chat',
        collapsed: false,
        theme: 'light',
        suppressPartialNotices: true,
        chat: {
          bots: { status: 'ready', value: [{ id: 'bot_researcher', label: '研究员', icon: 'book' }] },
          pinned: {
            status: 'ready',
            value: [
              {
                id: 'conv-pin',
                label: '置顶运行会话',
                runIndicator: 'running',
                scope: { projectId: 'wb30-opcorbit', botId: 'bot_researcher', conversationId: 'conv-pin' },
              },
            ],
          },
          recent: {
            status: 'ready',
            value: [
              {
                id: '今天',
                label: '今天',
                items: [
                  {
                    id: 'conv-run',
                    label: '首批试用方案',
                    runIndicator: 'running',
                    unread: true,
                    scope: { projectId: 'wb30-opcorbit', botId: 'bot_researcher', conversationId: 'conv-run' },
                  },
                  {
                    id: 'conv-dec',
                    label: '定价复核讨论',
                    runIndicator: 'needs_decision',
                    scope: { projectId: 'wb30-opcorbit', botId: 'bot_researcher', conversationId: 'conv-dec' },
                  },
                  {
                    id: 'conv-idle',
                    label: '历史归档讨论',
                    runIndicator: 'idle',
                    scope: { projectId: 'wb30-opcorbit', botId: 'bot_researcher', conversationId: 'conv-idle' },
                  },
                ],
              },
            ],
          },
        },
        onNavigate: () => {},
        onCollapsedChange: () => {},
      }),
    );

    expect(inspectUiCopy(visibleText(withIndicatorsHtml), 'navigation')).toEqual({
      ok: true,
      surface: 'navigation',
      violations: [],
    });
    expect(withIndicatorsHtml).toContain('data-run-indicator="running"');
    expect(withIndicatorsHtml).toContain('data-run-indicator="needs_decision"');
    expect(withIndicatorsHtml).toContain('data-run-indicator="idle"');
    expect(withIndicatorsHtml).toContain('role="img"');
    expect(withIndicatorsHtml).toContain('aria-label="运行中"');
    expect(withIndicatorsHtml).toContain('aria-label="待决定"');
    expect(withIndicatorsHtml).toContain('aria-label="空闲"');
    // S2-04: when unread + runIndicator coexist, button aria-label includes 未读 without duplicating 运行中 (announced once via aria-describedby)
    expect(withIndicatorsHtml).toContain('aria-label="首批试用方案 未读"');
    expect(withIndicatorsHtml).toContain('aria-label="定价复核讨论"');
    expect(withIndicatorsHtml).toContain('aria-describedby=');

    const webNoIndicatorsHtml = renderToStaticMarkup(
      createElement(WorkbenchNav, {
        activeSection: 'chat',
        collapsed: false,
        theme: 'light',
        chat: {
          bots: { status: 'ready', value: [{ id: 'bot_researcher', label: '研究员', icon: 'book' }] },
          pinned: { status: 'ready', value: [] },
          recent: {
            status: 'ready',
            value: [
              {
                id: '今天',
                label: '今天',
                items: [
                  {
                    id: 'conv-web',
                    label: '首批试用方案',
                    scope: { projectId: 'wb30-opcorbit', botId: 'bot_researcher', conversationId: 'conv-web' },
                  },
                ],
              },
            ],
          },
        },
        onNavigate: () => {},
        onCollapsedChange: () => {},
      }),
    );
    expect(webNoIndicatorsHtml).not.toContain('data-run-indicator');
  });

  it('HomeWorkspace renders dual-column 今日安排 + 后台进行中任务 (populated & honest empty) and keeps Web default unchanged', () => {
    const activeItems: readonly HomeWorkItem[] = [
      {
        kind: 'run',
        id: 'active:run:run-1',
        title: '首批试用方案',
        meta: '研究员 · OpcOrbit',
        status: { label: '运行中', tone: 'positive' },
        botId: 'bot_researcher',
        conversationId: 'conv-run',
      },
      {
        kind: 'run',
        id: 'active:bot:bot_engineer',
        title: '工程师 等待确认',
        botName: '工程师',
        status: { label: '待决定', tone: 'warm' },
        botId: 'bot_engineer',
      },
    ];

    const populatedHtml = renderToStaticMarkup(
      createElement(HomeWorkspace, {
        ...baseHomeProps,
        activeTasks: { status: 'ready', data: activeItems },
      }),
    );
    const populatedText = visibleText(populatedHtml);
    expect(inspectUiCopy(populatedText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    expect(populatedHtml).toContain('data-testid="home-overview-pair"');
    expect(populatedHtml).toContain('data-testid="home-active-tasks"');
    expect(populatedText).toContain('今日安排');
    expect(populatedText).toContain('查看日程');
    expect(populatedText).toContain('后台进行中任务');
    expect(populatedText).toContain('2 项');
    expect(populatedText).toContain('首批试用方案');
    expect(populatedText).toContain('研究员 · OpcOrbit');
    // #5114286134: omitting spaceLabel renders only botName without trailing separator
    expect(populatedHtml).toContain('>工程师</span>');
    expect(populatedText).not.toContain('工程师 ·');
    expect(populatedText).toContain('运行中');
    expect(populatedText).toContain('待决定');
    expect(populatedText).not.toContain('当前无后台运行中任务');

    const emptyHtml = renderToStaticMarkup(
      createElement(HomeWorkspace, {
        ...baseHomeProps,
        activeTasks: { status: 'ready', data: [] },
      }),
    );
    const emptyText = visibleText(emptyHtml);
    expect(inspectUiCopy(emptyText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    expect(emptyHtml).toContain('data-testid="home-overview-pair"');
    expect(emptyText).toContain('后台进行中任务');
    expect(emptyText).toContain('当前无后台运行中任务');
    expect(emptyText).not.toContain('部分接入');

    // Web default regression check: omitting activeTasks keeps original single-column layout
    const webHtml = renderToStaticMarkup(createElement(HomeWorkspace, baseHomeProps));
    expect(webHtml).not.toContain('data-testid="home-overview-pair"');
    expect(webHtml).not.toContain('data-testid="home-active-tasks"');
    expect(visibleText(webHtml)).not.toContain('后台进行中任务');
    expect(visibleText(webHtml)).not.toContain('当前无后台运行中任务');
    expect(visibleText(webHtml)).toContain('今日安排');
  });

  it('guarantees WCAG AA >= 4.5:1 contrast for light/dark status indicators & task badges and respects prefers-reduced-motion', () => {
    const navCss = fs.readFileSync(path.join(REPO_ROOT, 'features/shell/wb30/WorkbenchNav.module.css'), 'utf8');
    const homeCss = fs.readFileSync(path.join(REPO_ROOT, 'features/today/wb30/home.module.css'), 'utf8');

    const navLight = extractRuleTokens(navCss, /\.shell\s*\{([^}]+)\}/);
    const navDark = extractRuleTokens(navCss, /\.shell\[data-theme='dark'\]\s*\{([^}]+)\}/);
    for (const tokens of [navLight, navDark]) {
      const surfaces = [tokens['--wb30-panel']!, tokens['--wb30-hover']!, tokens['--wb30-selected']!];
      for (const fgKey of ['--wb30-status-running', '--wb30-status-decision', '--wb30-status-idle'] as const) {
        for (const bg of surfaces) {
          expect(contrastRatio(tokens[fgKey]!, bg), `${fgKey} vs ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
    expect(navCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*animation:\s*none/);

    const homeLight = extractRuleTokens(homeCss, /\.root\s*\{([^}]+)\}/);
    const homeDark = extractRuleTokens(homeCss, /\.root\[data-theme='dark'\]\s*\{([^}]+)\}/);
    for (const tokens of [homeLight, homeDark]) {
      expect(contrastRatio(tokens['--home-task-badge-running-fg']!, tokens['--home-task-badge-running-bg']!)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens['--home-task-badge-warm-fg']!, tokens['--home-task-badge-warm-bg']!)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens['--home-task-badge-neutral-fg']!, tokens['--home-task-badge-neutral-bg']!)).toBeGreaterThanOrEqual(4.5);
      const cardBg = tokens['--home-task-card-bg']!;
      expect(contrastRatio(tokens['--home-text']!, cardBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens['--home-muted']!, cardBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens['--home-faint']!, cardBg)).toBeGreaterThanOrEqual(4.5);
    }
    expect(homeCss).toMatch(/@container\s*\(min-width:\s*720px\)\s*\{[\s\S]*\.overviewPair\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  });

  it('guards UnifiedWorkbench.tsx wiring of projectWorkbenchRuntime, verified decisionConversationMap, and desktop-only activeTasks/indicators', () => {
    const wbSource = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/UnifiedWorkbench.tsx'), 'utf8');
    expect(wbSource).toMatch(/import\s*\{\s*projectWorkbenchRuntime\s*\}\s*from\s*['"]\.\/wb30\/runtime-projection['"]/);
    expect(wbSource).toContain('verifiedDecisionOriginalSource(source, expectedVersion, currentProject)');
    expect(wbSource).toContain('isDesktop ? runtimeProjection.indicatorByConversationId : undefined');
    expect(wbSource).toContain('activeTasks={isDesktop ? homeProjection(projectedActiveTasks) : undefined}');
    expect(wbSource).toContain('prefetchedRunsRef.current.keys.has(`${id}:${revision}`)');
    expect(wbSource).toContain('const appliedIds = new Set<string>()');
    expect(wbSource).toContain('const appliedKeys = new Set<string>()');
    // G-P1-01 / #5114286119: active: task handler must never invoke startNew(...)
    const activeBranch = /if\s*\(ref\.id\.startsWith\('active:'\)\)\s*\{[\s\S]*?return;\s*\}/.exec(wbSource)?.[0] ?? '';
    expect(activeBranch.length).toBeGreaterThan(0);
    expect(activeBranch).not.toContain('startNew(');
  });
});

describe('E-T4-01/02/03-A (unit): standalone TurnDrawer & HomeWorkspace overlay SSR, desktop fallback copy, height:100% & zero platform sniffing', () => {
  const sampleTurnProps: TurnDrawerProps = {
    mode: 'source',
    turn: { projectId: 'wb30-opcorbit', botId: 'bot_researcher', conversationId: 'conv-1', messageId: 'msg-1', revision: 'rev-1' },
    identity: { botName: '研究员', spaceLabel: 'OpcOrbit' },
    evidence: { state: 'empty', reason: '当前消息暂无附件依据。' },
    run: { state: 'empty', reason: '暂无执行记录。' },
    onTabChange: () => {},
    onClose: () => {},
  };

  it('TurnDrawer renders dialog overlay & backdrop only when overlayMode=true and keeps Web default unchanged', () => {
    const overlayHtml = renderToStaticMarkup(createElement(TurnDrawer, { ...sampleTurnProps, overlayMode: true }));
    expect(inspectUiCopy(visibleText(overlayHtml), 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    expect(overlayHtml).toContain('data-drawer-mode="overlay"');
    expect(overlayHtml).toContain('data-testid="turn-drawer-backdrop"');
    expect(overlayHtml).toContain('role="dialog"');
    expect(overlayHtml).toContain('aria-modal="true"');

    const webHtml = renderToStaticMarkup(createElement(TurnDrawer, sampleTurnProps));
    expect(webHtml).not.toContain('data-drawer-mode="overlay"');
    expect(webHtml).not.toContain('data-testid="turn-drawer-backdrop"');
    expect(webHtml).not.toContain('role="dialog"');
  });

  it('HomeWorkspace renders overlay dialog + desktop fallback copy cleanly while preserving Web default L550 notice', () => {
    const decisionRef = { id: 'dec-1', botId: 'bot_researcher', projectId: 'wb30-opcorbit', revision: 1, policyEpoch: 1 };
    const sharedProps: HomeWorkspaceProps = {
      theme: 'light',
      page: 'overview',
      onNavigate: () => {},
      displayName: 'Zane',
      localHour: 10,
      today: '2026-12-30',
      inbox: {
        status: 'ready',
        data: [{ kind: 'decision', ...decisionRef, title: '批准试用', summary: '需要决定', state: 'pending' }],
      },
      agenda: { status: 'ready', data: [] },
      continuations: { status: 'ready', data: [] },
      favorites: { status: 'ready', data: [] },
      recent: { status: 'ready', data: [] },
      panel: {
        kind: 'decision',
        decision: decisionRef,
        content: { status: 'ready', data: { evidence: [], options: [{ id: 'opt-1', label: '批准' }] } },
      },
      onOpenDecision: () => {},
      onOpenItem: () => {},
      onClosePanel: () => {},
    };

    const desktopHtml = renderToStaticMarkup(
      createElement(HomeWorkspace, { ...sharedProps, drawerOverlay: true, suppressPartialNotices: true }),
    );
    const desktopText = visibleText(desktopHtml);
    expect(inspectUiCopy(desktopText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    expect(desktopText).not.toContain('部分接入');
    expect(desktopHtml).toContain('data-drawer-mode="overlay"');
    expect(desktopHtml).toContain('data-testid="home-drawer-backdrop"');
    expect(desktopHtml).toContain('role="dialog"');
    expect(desktopHtml).toContain('aria-modal="true"');

    const webHtml = renderToStaticMarkup(createElement(HomeWorkspace, sharedProps));
    expect(webHtml).not.toContain('data-drawer-mode="overlay"');
    expect(webHtml).not.toContain('data-testid="home-drawer-backdrop"');
    expect(visibleText(webHtml)).toContain('部分接入：可查看详情，确认请在宿主原决定中处理。');
  });

  it('guards desktop height:100%, overlay CSS, Cmd+K modal/leave guards, and zero platform sniffing in PR-2b-3a files', () => {
    const wbCss = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/workbench.css'), 'utf8');
    const homeCss = fs.readFileSync(path.join(REPO_ROOT, 'features/today/wb30/home.module.css'), 'utf8');
    expect(wbCss).toMatch(/\.wb30-workbench\[data-chrome='desktop'\]\s*\{[^}]*height:\s*100%;[^}]*min-height:\s*0;/);
    expect(homeCss).toContain(".layout[data-panel='open']:not([data-drawer-mode='overlay']) .main { display: none; }");

    // Static guards: modal drawer blocks Cmd+K/Cmd+\ penetration, Cmd+K respects profileLeaveGuardRef (#5114677716) & aria-activedescendant (#5114677722)
    const wbSource = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/UnifiedWorkbench.tsx'), 'utf8');
    expect(wbSource).toContain('[role="dialog"][aria-modal="true"]');
    expect(wbSource).toContain('guardProfileLeave');
    expect(wbSource).toContain('aria-activedescendant');

    const touchedProdFiles = [
      'app/cockpit/UnifiedWorkbench.tsx',
      'app/cockpit/workbench.css',
      'features/assignment/wb30/turn/types.ts',
      'features/assignment/wb30/turn/TurnDrawer.tsx',
      'features/assignment/wb30/turn/TurnDrawer.module.css',
      'features/today/wb30/types.ts',
      'features/today/wb30/HomeWorkspace.tsx',
      'features/today/wb30/home.module.css',
    ];
    for (const rel of touchedProdFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(content, `${rel} must not contain platform sniffing`).not.toMatch(
        /\bisMac\b|navigator\.platform|__TAURI__|__TAURI_INTERNALS__|@tauri-apps|apps\/desktop/,
      );
    }
  });
});

describe('E-T4-04 · standalone overlay headers', () => {
  const noop = () => {};
  const empty = { status: 'ready', data: [] } as const;
  const cases = [
    ['WorkbenchNav', 1, (overlayTitleBar?: boolean) => createElement(WorkbenchNav, {
      overlayTitleBar, activeSection: 'home', collapsed: false, onNavigate: noop, onCollapsedChange: noop,
    })],
    ['HomeWorkspace', 5, (overlayTitleBar?: boolean) => createElement(HomeWorkspace, {
      overlayTitleBar, page: 'overview', onNavigate: noop, displayName: 'Zane', localHour: 10, today: '2026-12-30',
      inbox: empty, agenda: empty, continuations: empty, favorites: empty, recent: empty,
      onOpenDecision: noop, onOpenItem: noop, onClosePanel: noop,
      headerActions: createElement('div', null,
        createElement('button'), createElement('a', { href: '#' }), createElement('input'),
        createElement('select'), createElement('span', { role: 'button' })),
    })],
    ['ChatWorkspace', 4, (overlayTitleBar?: boolean) => createElement(ChatWorkspace, {
      overlayTitleBar, title: '对话', bot: { id: sampleDestination.botId, label: '研究员' },
      destination: sampleDestination, thread: { status: 'new', suggestions: [] }, access: { canWrite: true },
      onFillSuggestion: noop, onChooseBot: noop, onSearch: noop, onToggleDetails: noop, onOpenConversationActions: noop,
    })],
    ['BotDirectory', 0, (overlayTitleBar?: boolean) => createElement(BotDirectory, {
      overlayTitleBar, accessKey: 'directory', access: 'manage', availability: 'connected',
      bots: { state: 'ready', items: [] }, templates: { state: 'ready', items: [] },
      view: { tab: 'enabled', query: '' }, createRequest: null, onViewChange: noop,
      onRequestCreate: noop, onDismissCreate: noop, onOpenBot: noop,
    })],
    ['BotProfile', 1, (overlayTitleBar?: boolean) => createElement(BotProfile, {
      ...makeProfileHost(sampleOverviewWithLocations), overlayTitleBar, onBack: noop,
    })],
  ] as const;

  it.each(cases)('%s limits deep drag to the header and excludes every action', (name, count, render) => {
    const markup = renderToStaticMarkup(render(true));
    const header = markup.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0] ?? '';
    expect(header).toMatch(/^<header\b[^>]*data-tauri-drag-region="deep"/);
    const controls = header.match(/<(?:button\b|a\b|input\b|select\b|[^>]+role="button")[^>]*>/g) ?? [];
    expect(controls).toHaveLength(count);
    for (const tag of controls) expect(tag).toContain('data-tauri-drag-region="false"');
    // B06 search/create live in the toolbar below the title-only header.
    if (name === 'BotDirectory') {
      expect(markup).toMatch(/<input[^>]+type="search"[^>]+data-tauri-drag-region="false"/);
      expect(markup).toMatch(/<button[^>]+data-tauri-drag-region="false"[^>]*>[\s\S]*?新建 Bot/);
    }
    expect(renderToStaticMarkup(render())).not.toContain('data-tauri-drag-region');
    expect(renderToStaticMarkup(render(false))).not.toContain('data-tauri-drag-region');
  });

  it('uses static Bot colors for light, dark and system appearance', () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/workbench.css'), 'utf8');
    expect(css).not.toMatch(/light-dark\s*\(/i);
    const light = extractRuleTokens(css, /\.wb30-workbench\[data-theme='light'\]\s*\{([^}]+)\}/);
    const dark = extractRuleTokens(css, /\.wb30-workbench\[data-theme='dark'\]\s*\{([^}]+)\}/);
    const system = extractRuleTokens(css, /@media\s*\(prefers-color-scheme: dark\)\s*\{\s*\.wb30-workbench\[data-theme='system'\]\s*\{([^}]+)\}/);
    for (const key of ['bot', 'sparkles', 'book', 'panel', 'code', 'megaphone'].flatMap(icon =>
      [`--wb30-${icon}-ink`, `--wb30-${icon}-bg`])) {
      expect(light[key]).toMatch(/^#[0-9a-f]{6}$/i);
      expect(dark[key]).toMatch(/^#[0-9a-f]{6}$/i);
      expect(dark[key]).not.toBe(light[key]);
      expect(system[key]).toBe(dark[key]);
    }
  });
});

describe('E-T4-03 / PR-2b-3b (unit): standalone HomeWorkspace activeTasksLoading/activeTasksError SSR, banner contrast & sync state-machine guards', () => {
  const baseHomeProps: HomeWorkspaceProps = {
    theme: 'light',
    page: 'overview',
    onNavigate: () => {},
    displayName: 'Zane',
    localHour: 10,
    today: '2026-12-30',
    inbox: { status: 'ready', data: [] },
    agenda: { status: 'ready', data: [] },
    continuations: { status: 'ready', data: [] },
    favorites: { status: 'ready', data: [] },
    recent: { status: 'ready', data: [] },
    onOpenDecision: () => {},
    onOpenItem: () => {},
    onClosePanel: () => {},
    onRetry: () => {},
  };

  it('HomeWorkspace renders activeTasksLoading and activeTasksError (empty & partial) cleanly passing inspectUiCopy while preserving Web default', () => {
    const loadingHtml = renderToStaticMarkup(
      createElement(HomeWorkspace, {
        ...baseHomeProps,
        activeTasks: { status: 'ready', data: [] },
        activeTasksLoading: true,
      }),
    );
    const loadingText = visibleText(loadingHtml);
    expect(inspectUiCopy(loadingText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    expect(loadingText).toContain('正在同步后台任务状态…');
    expect(loadingText).not.toContain('当前无后台运行中任务');

    const emptyErrHtml = renderToStaticMarkup(
      createElement(HomeWorkspace, {
        ...baseHomeProps,
        activeTasks: { status: 'ready', data: [] },
        activeTasksLoading: false,
        activeTasksError: '后台任务状态同步失败，请重试。',
      }),
    );
    const emptyErrText = visibleText(emptyErrHtml);
    expect(inspectUiCopy(emptyErrText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    expect(emptyErrText).toContain('后台任务状态同步失败，请重试。');
    expect(emptyErrText).toContain('重试');
    expect(emptyErrText).not.toContain('当前无后台运行中任务');

    const partialItems: readonly HomeWorkItem[] = [
      {
        kind: 'run',
        id: 'active:run:run-1',
        title: '首批试用方案',
        botName: '研究员',
        spaceLabel: 'OpcOrbit',
        status: { label: '运行中', tone: 'positive' },
        botId: 'bot_researcher',
        conversationId: 'conv-trial',
        runId: 'run-1',
      },
    ];
    const partialErrHtml = renderToStaticMarkup(
      createElement(HomeWorkspace, {
        ...baseHomeProps,
        activeTasks: { status: 'ready', data: partialItems },
        activeTasksLoading: false,
        activeTasksError: '后台任务状态同步失败，请重试。',
      }),
    );
    const partialErrText = visibleText(partialErrHtml);
    expect(inspectUiCopy(partialErrText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    expect(partialErrText).toContain('首批试用方案');
    expect(partialErrText).toContain('运行中');
    expect(partialErrText).toContain('部分任务或状态同步失败，可重试刷新。');
    expect(partialErrText).toContain('重试');

    // Web default omits activeTasks/loading/error completely
    const webHtml = renderToStaticMarkup(createElement(HomeWorkspace, baseHomeProps));
    const webText = visibleText(webHtml);
    expect(webText).not.toContain('正在同步后台任务状态…');
    expect(webText).not.toContain('后台任务状态同步失败，请重试。');
    expect(webText).not.toContain('部分任务或状态同步失败，可重试刷新。');
  });

  it('guards inline runtime-health banner WCAG AA >= 4.5:1 contrast, reactive sync state, epoch/seq isolation & non-looping effect deps', () => {
    const wbSource = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/UnifiedWorkbench.tsx'), 'utf8');

    // Strictly zero mutable ref failure tracking (NEW-R2-01 / e4365)
    expect(wbSource).not.toContain('prefetchedRunsRef.current.failed');
    expect(wbSource).not.toContain('prefetchedDecisionSourcesRef.current.failed');

    // Epoch + monotonic seq + queued host retry + network error classifier + versioned decision check
    expect(wbSource).toContain('adapterEpochRef');
    expect(wbSource).toContain('isCurrentEpoch');
    expect(wbSource).toContain('networkTripSeqRef');
    expect(wbSource).toContain('homeReqSeqRef');
    expect(wbSource).toContain('committedHomeSeqRef');
    expect(wbSource).toContain('commitWb30Home');
    expect(wbSource).toContain('retryQueuedHostRetryRef');
    expect(wbSource).toContain('isNetworkFailureError');
    expect(wbSource).toContain('verifiedDecisionOriginalSource(wb30DecisionSources[item.id], item.expectedVersion, currentProject)');

    // R2 structural guards: strict status===0 & AbortSignal bypass, layout-effect ref sync, suggestion/theme/bookmark/inset guards
    expect(wbSource).toContain('!signal?.aborted && isCurrentEpoch(reqAdapter, reqEpoch) && !res.ok && res.status === 0');
    expect(wbSource).not.toContain('adapterEpochRef.current += 1');
    expect(wbSource).toContain("marginInlineStart: overlayTitleBar && !expanded ? 'var(--wb30-header-inset)' : undefined");
    expect(wbSource).toContain('onToggleBookmark={writeLocked ? undefined :');
    expect(wbSource).toContain('if (writeLocked || !canEditDraft || dest.draftId !== inputKey) return;');
    expect(wbSource).toContain('function theme() {\n    if (writeLocked) return;');

    // e4866 / R2-delta guards: cross-epoch clearCommittedDraft (#5115228277), post-onRetryRuntime seq + transportTripSeqRef (#5115228275),
    // fail-closed passive workspace reads (e4965), and native showModal contraction (NEW S1-01)
    expect(wbSource).toContain('draft.text === submittedDraftText');
    expect(wbSource).toContain('if (!sameEpoch) { clearCommittedDraft(); return confirmed; }');
    expect(wbSource).toContain('transportTripSeqRef');
    expect(wbSource).toContain('const seq = networkTripSeqRef.current, tTripSeq = transportTripSeqRef.current;');
    expect(wbSource).not.toContain('workspaceReadRef');
    expect(wbSource).toContain('setFailed(true);\n        setWorkspaceRead(undefined);\n        show(undefined);');
    expect(wbSource).toContain('access={writeLocked ? \'read-only\' : \'manage\'}');
    expect(wbSource).toContain('agenda.draft.kind === \'plan\' && !writeLocked');

    // Both NeedsYouDecisionCard call sites gate onMarkDecisionRead by writeLocked (Gemini S1-01)
    const markReadMatches = wbSource.match(/onMarkDecisionRead=\{writeLocked \? undefined : adapter\.onMarkDecisionRead\}/g) ?? [];
    expect(markReadMatches.length).toBe(2);

    // Prefetch effect deps include runtimeWriteLocked and NEVER failedRunSync/failedDecisionSync/inFlightRunFetches
    expect(wbSource).toContain('[adapter, trackedRunIdsSig, revision, runtimeWriteLocked]');
    expect(wbSource).toContain('[adapter, isDesktop, pendingDecisionPrefetchSig, runtimeWriteLocked]');

    // Cmd+K result button focus sync (#5114801229)
    expect(wbSource).toContain('onFocus={() => setQuickIndex(idx)}');

    // Light & dark runtime-health banner copy & contrast >= 4.5:1
    expect(inspectUiCopy('本地运行时连接已断开，写入操作已暂停，未发送草稿已保留。', 'main_card').ok).toBe(true);
    expect(inspectUiCopy('正在重新连接本地运行时，恢复核验前写入保持锁定。', 'main_card').ok).toBe(true);
    expect(wbSource).toContain("background: '#fff3cd', color: '#663c00'");
    expect(wbSource).toContain("background: '#7c2d12', color: '#ffffff'");
    expect(wbSource).toContain("background: '#3b2314', color: '#fde68a'");
    expect(wbSource).toContain("background: '#fef3c7', color: '#291507'");
    expect(contrastRatio('#663c00', '#fff3cd')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', '#7c2d12')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#fde68a', '#3b2314')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#291507', '#fef3c7')).toBeGreaterThanOrEqual(4.5);
  });
});
