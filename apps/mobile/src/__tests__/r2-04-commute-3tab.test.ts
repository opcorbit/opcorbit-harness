import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COMMUTE_TABS,
  CommuteRemoteStore,
  MIN_BODY_FONT_PT,
  MIN_TOUCH_TARGET_PT,
  parseCommuteDeepLink,
  validateCommuteAccessibilityMetrics,
} from '../runtime/commute-remote-store';
import { buildTargetRehydrateRequirement } from '../runtime/inbox-actions';
import {
  applyConnectivityChange,
  completeServerRehydrate,
  createInitialOfflineGuardState,
  evaluateOfflineGuard,
} from '../runtime/offline-guard';
import { ScopedCacheStore } from '../runtime/scoped-cache';
import { MobileSessionController } from '../runtime/session-controller';

describe('R2-04 iOS 30-Second Commute Remote (3 Solid Tabs + >=44pt/>=16pt + F07 + C01)', () => {
  it('defines strictly 3 solid commute tabs (待拍板 / 主力对话 / 跑着的任务) with >=44pt touch targets and >=16pt body typography', () => {
    expect(COMMUTE_TABS).toHaveLength(3);
    expect(COMMUTE_TABS.map((t) => t.id)).toEqual(['needs_you', 'chat', 'runs']);
    expect(COMMUTE_TABS.map((t) => t.label)).toEqual([
      '待拍板',
      '主力对话',
      '跑着的任务',
    ]);
    expect(MIN_TOUCH_TARGET_PT).toBe(44);
    expect(MIN_BODY_FONT_PT).toBe(16);

    expect(
      validateCommuteAccessibilityMetrics({ touchTargetPt: 44, bodyFontPt: 16 })
        .valid,
    ).toBe(true);
    expect(
      validateCommuteAccessibilityMetrics({ touchTargetPt: 36, bodyFontPt: 14 })
        .valid,
    ).toBe(false);

    // Verify (tabs)/_layout.tsx exposes strictly 3 solid tabs and hides secondary routes via href: null
    const tabsLayoutSrc = readFileSync(
      resolve(__dirname, '../../app/(tabs)/_layout.tsx'),
      'utf8',
    );
    expect(tabsLayoutSrc).toContain('COMMUTE_TABS');
    expect(tabsLayoutSrc).toContain('minHeight: MIN_TOUCH_TARGET_PT');
    expect(tabsLayoutSrc).toContain('name="inbox"');
    expect(tabsLayoutSrc).toContain('name="assistant"');
    expect(tabsLayoutSrc).toContain('name="workboard"');
    // Codex P2-06: Bottom tab bar MUST NOT display synthetic demo node count badge before live task stream exists
    expect(tabsLayoutSrc).not.toContain('commuteSnapshot.runningCount');
    expect(tabsLayoutSrc).toContain('const runsBadge = undefined;');
    expect(COMMUTE_TABS[2].accessibilityLabel).toContain('静态演示');
    expect(tabsLayoutSrc).toMatch(/name="today"[\s\S]*?href:\s*null/);
    expect(tabsLayoutSrc).toMatch(/name="opportunities"[\s\S]*?href:\s*null/);

    // Verify >=16pt body copy across all 3 primary tabs
    const inboxSrc = readFileSync(
      resolve(__dirname, '../../app/(tabs)/inbox.tsx'),
      'utf8',
    );
    const assistantSrc = readFileSync(
      resolve(__dirname, '../../app/(tabs)/assistant.tsx'),
      'utf8',
    );
    const workboardSrc = readFileSync(
      resolve(__dirname, '../../app/(tabs)/workboard.tsx'),
      'utf8',
    );
    expect(inboxSrc).toMatch(/summary:\s*\{\s*fontSize:\s*16\b/);
    expect(assistantSrc).toMatch(/bubbleText:\s*\{\s*fontSize:\s*16\b/);
    expect(workboardSrc).toContain('fontSize: MIN_BODY_FONT_PT');
    // P2-06: Honest labeling for static demo work nodes and refresh button
    expect(workboardSrc).toContain('重读会话与待办版本');
    expect(workboardSrc).toContain('静态演示工作节点');
    expect(workboardSrc).not.toContain('从服务端重读任务状态');
  });

  it('P2-07: aligns getCardApprovalGate with business-object target rehydration when inboxId differs from targetDraftId', () => {
    const cache = new ScopedCacheStore();
    const controller = new MobileSessionController({ cacheStore: cache });
    const baseSnap = controller.getSnapshot();
    const firstItem = baseSnap.inboxItems.find(
      (i) => i.actionKind === 'approve' && i.targetDraftId,
    );
    expect(firstItem).toBeDefined();
    const distinctItem = {
      ...firstItem!,
      id: 'inb_distinct_card_99',
      inboxId: 'inb_server_99',
      targetDraftId: 'drf_business_obj_42',
      draftVersion: 3,
      version: 3,
      expectedRenderedSha256: 'a'.repeat(64),
      policyEpoch: 2,
      controlEpoch: 2,
      status: 'pending' as const,
    };

    const onlineConnected = applyConnectivityChange(
      createInitialOfflineGuardState(),
      { isConnected: true, isInternetReachable: true, simulatedOffline: false },
    );
    const rehydratedGuard = completeServerRehydrate(onlineConnected, {
      version: 3,
      policyEpoch: 2,
      controlEpoch: 2,
      syncedAt: new Date().toISOString(),
      verifiedTargets: [
        {
          targetId: distinctItem.targetDraftId,
          targetKind: 'deliverable_draft',
          projectId: distinctItem.projectId,
          version: 3,
          renderedSha256: distinctItem.expectedRenderedSha256,
          policyEpoch: 2,
          controlEpoch: 2,
          allowedActions: ['approve_internal_only'],
          status: 'draft_pending_review',
          verifiedAt: new Date().toISOString(),
          syncGeneration: onlineConnected.syncGeneration,
        },
      ],
    });

    const onlineSnap = {
      ...baseSnap,
      offlineGuard: rehydratedGuard,
      inboxItems: [distinctItem],
    };

    const inboxReq = buildTargetRehydrateRequirement(distinctItem, 'approve');
    expect(inboxReq).not.toBeNull();
    const inboxGate = evaluateOfflineGuard(rehydratedGuard, 'approve', inboxReq!);
    expect(inboxGate.disabled).toBe(false);
    expect(inboxGate.reasonCode).toBe('ALLOWED');

    const store = new CommuteRemoteStore(onlineSnap);
    const commuteGate = store.getCardApprovalGate(distinctItem.id);
    expect(commuteGate.disabled).toBe(false);
    expect(commuteGate.reasonCode).toBe('ALLOWED');

    controller.dispose();
  });

  it('enforces F07 offline lock, C01 atomic clear-screen badge/card/run/draft zeroing, and revoked deep-link rejection', () => {
    const cache = new ScopedCacheStore();
    const controller = new MobileSessionController({ cacheStore: cache });
    const store = new CommuteRemoteStore(controller.getSnapshot());

    // Initial state starts stale_offline -> F07 MUST block approval
    const initialSnap = store.getSnapshot();
    expect(initialSnap.tabs).toHaveLength(3);
    expect(initialSnap.activeTab).toBe('needs_you');
    expect(initialSnap.needsYouBadgeCount).toBeGreaterThan(0);
    const firstCardId = initialSnap.needsYouCards[0]?.cardId ?? 'appr_alpha_v3_001';
    expect(store.getCardApprovalGate(firstCardId).disabled).toBe(true);

    // Valid deep-links switch tabs cleanly while unrevoked
    const linkToRun = store.handleDeepLink('opcorbit://runs/node_04_onepager');
    expect(linkToRun.ok).toBe(true);
    if (linkToRun.ok) {
      expect(linkToRun.targetTab).toBe('runs');
      expect(linkToRun.routePath).toBe('/(tabs)/workboard');
    }
    expect(store.getSnapshot().activeTab).toBe('runs');

    const invalidLink = parseCommuteDeepLink('https://evil.example.com/phish');
    expect(invalidLink.ok).toBe(false);

    // Update draft before C01 revocation
    controller.updateDraft('assistantComposer', '通勤待发送草稿');
    store.syncFromSession(controller.getSnapshot());
    expect(store.getSnapshot().chatDraft).toBe('通勤待发送草稿');

    // Trigger C01 revocation -> atomically zeroes badges, cards, runs, messages & drafts!
    controller.atomicClearOnRevocation('C01 mobile commute revocation test');
    store.syncFromSession(controller.getSnapshot());

    const wiped = store.getSnapshot();
    expect(wiped.revoked).toBe(true);
    expect(wiped.needsYouBadgeCount).toBe(0);
    expect(wiped.runningCount).toBe(0);
    expect(wiped.needsYouCards).toEqual([]);
    expect(wiped.activeRuns).toEqual([]);
    expect(wiped.chatDraft).toBe('');
    expect(wiped.chatMessageCount).toBe(0);

    // Deep-link while revoked MUST fail closed
    const revokedLink = store.handleDeepLink('opcorbit://needs-you/appr_alpha_v3_001');
    expect(revokedLink.ok).toBe(false);
    if (!revokedLink.ok) {
      expect(revokedLink.code).toBe('ERR_DEEP_LINK_REVOKED');
    }

    controller.dispose();
  });
});
