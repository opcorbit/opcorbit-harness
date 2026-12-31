/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A2 F2 Unit Verification for `features/today/wb30`:
 * - Unverified / missing / incomplete / version-mismatched decision sources render 「决定摘要」
 *   and NEVER display 「原始请求」 or 「定位到项目原话」.
 * - Server-verified originalSource with complete coordinates & matching version renders 「原始请求」
 *   and 「定位到项目原话」.
 * - Same-text deduplication continues to work in both verified and summary modes.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HomeWorkspace, resolveVerifiedOriginalSource } from '../HomeWorkspace';
import type {
  HomeDecisionDetail,
  HomeDecisionSummary,
  HomeWorkspaceProps,
} from '../types';

const baseDecision: HomeDecisionSummary = {
  kind: 'decision',
  id: 'decision-trial',
  botId: 'bot-ops',
  projectId: 'project-orbit',
  conversationId: 'conversation-trial',
  messageId: 'message-original',
  revision: 2,
  policyEpoch: 7,
  state: 'pending',
  title: '本周先邀请 6 家客户试用吗？',
  summary: '已有 20 家客户报名，团队本周最多跟进 6 家。',
  projectLabel: 'OpcOrbit',
};

function renderDecisionDrawer(detail: HomeDecisionDetail): string {
  const props: HomeWorkspaceProps = {
    page: 'overview',
    onNavigate: () => {},
    displayName: 'Albert',
    localHour: 9,
    today: '2026-12-30',
    inbox: { status: 'ready', data: [baseDecision] },
    agenda: { status: 'ready', data: [] },
    continuations: { status: 'ready', data: [] },
    favorites: { status: 'ready', data: [] },
    recent: { status: 'ready', data: [] },
    panel: {
      kind: 'decision',
      decision: baseDecision,
      content: { status: 'ready', data: detail },
    },
    onOpenDecision: () => {},
    onOpenItem: () => {},
    onClosePanel: () => {},
  };
  return renderToStaticMarkup(<HomeWorkspace {...props} />);
}

describe('F2 · HomeWorkspace decision original source vs summary closure', () => {
  it('resolves verified source ONLY when verified === true, full coordinates exist, and decisionVersion matches', () => {
    const validSource = {
      id: 'msg-1',
      botId: 'bot-ops',
      projectId: 'project-orbit',
      conversationId: 'conv-1',
      messageId: 'msg-1',
    };

    expect(
      resolveVerifiedOriginalSource(
        {
          byline: '运营助理',
          text: '原话文本',
          verified: true,
          decisionVersion: 2,
          originalSource: validSource,
        },
        2,
      ),
    ).toEqual(validSource);

    // verified omitted or false -> null
    expect(
      resolveVerifiedOriginalSource(
        { byline: '运营助理', text: '摘要', source: validSource },
        2,
      ),
    ).toBeNull();
    expect(
      resolveVerifiedOriginalSource(
        { byline: '运营助理', text: '摘要', verified: false, originalSource: validSource },
        2,
      ),
    ).toBeNull();

    // missing source -> null
    expect(
      resolveVerifiedOriginalSource(
        { byline: '运营助理', text: '摘要', verified: true },
        2,
      ),
    ).toBeNull();

    // isolated sessionId / incomplete coordinates -> null
    expect(
      resolveVerifiedOriginalSource(
        {
          byline: '运营助理',
          text: '摘要',
          verified: true,
          source: { id: 'session-only' },
        },
        2,
      ),
    ).toBeNull();

    // version mismatch -> null
    expect(
      resolveVerifiedOriginalSource(
        {
          byline: '运营助理',
          text: '旧版本原话',
          verified: true,
          decisionVersion: 1,
          originalSource: validSource,
        },
        2,
      ),
    ).toBeNull();
  });

  it('renders 「决定摘要」 without 「定位到项目原话」 whenever source is unverified, missing, or incomplete', () => {
    const cases: HomeDecisionDetail[] = [
      {
        original: {
          byline: '运营助理',
          timeLabel: '今天 08:50',
          text: baseDecision.summary,
          // verified omitted!
          source: {
            id: 'msg-1',
            botId: 'bot-ops',
            conversationId: 'conv-1',
            messageId: 'msg-1',
          },
        },
        evidence: [],
        options: [{ id: 'six', label: '首批安排 6 家' }],
      },
      {
        original: {
          byline: '运营助理',
          text: baseDecision.summary,
          verified: false,
        },
        evidence: [],
        options: [{ id: 'six', label: '首批安排 6 家' }],
      },
      {
        original: {
          byline: '运营助理',
          text: baseDecision.summary,
          verified: true,
          source: { id: 'session-lonely' },
        },
        evidence: [],
        options: [{ id: 'six', label: '首批安排 6 家' }],
      },
    ];

    for (const detail of cases) {
      const html = renderDecisionDrawer(detail);
      expect(html).toContain('<h4>决定摘要</h4>');
      expect(html).not.toContain('<h4>原始请求</h4>');
      expect(html).not.toContain('定位到项目原话');
      expect(html).toContain('data-decision-source-status="summary"');
    }
  });

  it('renders 「原始请求」 and 「定位到项目原话」 ONLY when server-verified with complete originalSource', () => {
    const html = renderDecisionDrawer({
      description: '这次需要确定首批试用名额。',
      original: {
        byline: '运营助理',
        timeLabel: '今天 08:50',
        text: '原始请求原文：20 家客户已报名，首批先排 6 家吗？',
        verified: true,
        decisionVersion: 2,
        originalSource: {
          id: 'message-original',
          botId: 'bot-ops',
          projectId: 'project-orbit',
          conversationId: 'conversation-trial',
          messageId: 'message-original',
        },
      },
      evidence: [],
      options: [{ id: 'six', label: '首批安排 6 家' }],
    });

    expect(html).toContain('<h4>原始请求</h4>');
    expect(html).not.toContain('<h4>决定摘要</h4>');
    expect(html).toContain('定位到项目原话');
    expect(html).toContain('data-decision-source-status="verified"');
    expect(html).toContain('这次需要确定首批试用名额。');
    expect(html).toContain('原始请求原文：20 家客户已报名，首批先排 6 家吗？');
  });

  it('preserves same-text deduplication when summary matches original text', () => {
    const html = renderDecisionDrawer({
      original: {
        byline: '运营助理',
        text: baseDecision.summary,
        verified: false,
      },
      evidence: [],
      options: [{ id: 'six', label: '首批安排 6 家' }],
    });

    // Summary should appear in overview card (1) + inside drawer quote (1), NOT duplicated as panelDescription!
    expect(html).not.toContain('panelDescription');
    expect(html).toContain('<h4>决定摘要</h4>');
  });
});
