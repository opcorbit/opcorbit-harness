import React, { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ApprovalConfirmModal } from '../../src/components/ApprovalConfirmModal';
import { OfflineGuardBanner } from '../../src/components/OfflineGuardBanner';
import {
  ActionButton,
  Badge,
  Card,
  DetailRow,
  RevokedScreenGuard,
} from '../../src/components/UiPrimitives';
import type { InboxApprovalItem } from '../../src/data/synthetic-fixtures';
import { isEffectivelyOffline } from '../../src/runtime/offline-guard';
import { useMobileApp } from '../../src/runtime/state';
import {
  MIN_TAP_TARGET,
  RADIUS,
  SPACING,
  TABULAR_NUMS,
} from '../../src/theme/quiet-v4';

export default function TodayScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ offline?: string }>();
  const {
    palette,
    tenantName,
    projectName,
    activeActor,
    authStatus,
    backendUrl,
    offlineGuard,
    setSimulatedOffline,
    getActionGate,
    getInboxItemActionGate,
    visibleOpportunities,
    inboxItems,
    pendingInboxBadgeCount,
    runGuardedInboxAction,
    triggerRevocationClearScreen,
    checkOptionalPermission,
    drafts,
    updateDraft,
    lastLifecycleEvent,
    lastActionFeedback,
    clearActionFeedback,
    revokedNotice,
  } = useMobileApp();

  const [confirmingItem, setConfirmingItem] =
    useState<InboxApprovalItem | null>(null);

  // Support deterministic deep-link activation for F07 QA verification (e.g. ?offline=1)
  useEffect(() => {
    if (params.offline === '1') {
      setSimulatedOffline(true);
    } else if (params.offline === '0') {
      setSimulatedOffline(false);
    }
  }, [params.offline, setSimulatedOffline]);

  const offline = isEffectivelyOffline(offlineGuard);
  const approveItem =
    inboxItems.find((i) => i.id === 'appr_alpha_v3_001') ?? null;
  const releaseItem =
    inboxItems.find((i) => i.id === 'rel_alpha_03_04_002') ?? null;
  const reviewItem =
    inboxItems.find((i) => i.id === 'sub_alpha_rev_003') ?? null;

  const approveGate = approveItem
    ? getInboxItemActionGate(approveItem)
    : getActionGate('approve');
  const releaseGate = releaseItem
    ? getInboxItemActionGate(releaseItem)
    : getActionGate('release');
  const submitGate = reviewItem
    ? getInboxItemActionGate(reviewItem)
    : getActionGate('submit_review');

  const primaryOpportunity = visibleOpportunities[0] ?? null;

  return (
    <View style={[styles.safe, { backgroundColor: palette.chrome }]}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {/* Top Masthead (BYOS 54-char verbatim banner is pinned globally above Stack in _layout.tsx) */}
        <View
          style={[
            styles.masthead,
            { backgroundColor: palette.bg, borderBottomColor: palette.line },
          ]}
        >
          <View style={styles.brandBlock}>
            <View style={styles.brandTitleRow}>
              <Text style={[styles.brandTitle, { color: palette.fg }]}>
                OpcOrbit · 今日
              </Text>
              <Badge label="Quiet v4" tone="info" />
            </View>
            <Text style={[styles.brandSub, { color: palette.mut }]}>
              {revokedNotice || !tenantName
                ? '会话已清屏 · 待重新认证'
                : `${tenantName} · ${projectName}`}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="切换身份与服务地址"
            onPress={() => router.push('/login')}
            style={[
              styles.actorPill,
              { backgroundColor: palette.box, borderColor: palette.stroke },
            ]}
          >
            <Text style={[styles.actorPillText, { color: palette.fg }]}>
              {revokedNotice ? '重新登录' : activeActor.displayName}
            </Text>
          </Pressable>
        </View>

        <ScrollView
          style={styles.flex}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* F07 Offline Approval Guard Banner & Toggle */}
          <OfflineGuardBanner showControls />

          {/* Revocation Screen-Clear Guard */}
          <RevokedScreenGuard onReverify={() => router.push('/login')} />

          {lastActionFeedback && !revokedNotice && (
            <View
              style={[
                styles.feedbackBar,
                {
                  backgroundColor: palette.infoBg,
                  borderColor: palette.stroke,
                },
              ]}
            >
              <Text style={[styles.feedbackText, { color: palette.info }]}>
                {lastActionFeedback}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭提示"
                onPress={clearActionFeedback}
                style={styles.feedbackCloseBtn}
              >
                <Text style={[styles.feedbackClose, { color: palette.key }]}>
                  知道了
                </Text>
              </Pressable>
            </View>
          )}

          {!revokedNotice && (
            <>
              {/* When offline, surface the hard-locked F07 Approval Dock immediately above the fold */}
              {offline && (
                <Card
                  title="受控审批与放行闸口（F07）"
                  subtitle="断网或未完成目标重读时硬禁用，零本地虚假回执"
                  right={<Badge label="已硬锁定" tone="bad" />}
                >
                  <Text style={[styles.bodyText, { color: palette.sub }]}>
                    待确认：核准 04 品牌单页草稿（If-Match=&quot;v
                    {offlineGuard.lastServerVersion}&quot;）。
                  </Text>

                  <TextInput
                    value={drafts.todayQuickMemo}
                    onChangeText={(text) => updateDraft('todayQuickMemo', text)}
                    placeholder="离线状态禁止提交审批备注（软键盘安全区避让）"
                    placeholderTextColor={palette.mut}
                    editable={false}
                    style={[
                      styles.input,
                      {
                        backgroundColor: palette.box,
                        borderColor: palette.line,
                        color: palette.mut,
                      },
                    ]}
                  />

                  <View style={styles.actionStack}>
                    <ActionButton
                      label="核准草稿（离线已硬锁定）"
                      variant="primary"
                      disabled={approveGate.disabled || !approveItem}
                      onPress={() => {
                        if (approveItem) setConfirmingItem(approveItem);
                      }}
                    />
                    <View style={styles.twoColRow}>
                      <ActionButton
                        label="03→04 放行（已锁定）"
                        variant="secondary"
                        disabled={releaseGate.disabled || !releaseItem}
                        onPress={() => {
                          if (releaseItem) setConfirmingItem(releaseItem);
                        }}
                        style={{ flex: 1 }}
                      />
                      <ActionButton
                        label="提交复核（已锁定）"
                        variant="secondary"
                        disabled={submitGate.disabled || !reviewItem}
                        onPress={() => {
                          if (reviewItem) setConfirmingItem(reviewItem);
                        }}
                        style={{ flex: 1 }}
                      />
                    </View>
                  </View>
                </Card>
              )}

              {/* Operational KPI Strip */}
              <View style={styles.kpiGrid}>
                <View
                  style={[
                    styles.kpiTile,
                    { backgroundColor: palette.bg, borderColor: palette.line },
                  ]}
                >
                  <Text style={[styles.kpiLabel, { color: palette.mut }]}>
                    待审批项
                  </Text>
                  <Text
                    style={[
                      styles.kpiValue,
                      { color: palette.fg },
                      TABULAR_NUMS,
                    ]}
                  >
                    {pendingInboxBadgeCount}
                  </Text>
                </View>
                <View
                  style={[
                    styles.kpiTile,
                    { backgroundColor: palette.bg, borderColor: palette.line },
                  ]}
                >
                  <Text style={[styles.kpiLabel, { color: palette.mut }]}>
                    报价冲突
                  </Text>
                  <Text
                    style={[
                      styles.kpiValue,
                      { color: palette.warn },
                      TABULAR_NUMS,
                    ]}
                  >
                    {primaryOpportunity?.conflicts.length ?? 0}
                  </Text>
                </View>
                <View
                  style={[
                    styles.kpiTile,
                    { backgroundColor: palette.bg, borderColor: palette.line },
                  ]}
                >
                  <Text style={[styles.kpiLabel, { color: palette.mut }]}>
                    权威版本
                  </Text>
                  <Text
                    style={[
                      styles.kpiValue,
                      { color: palette.key },
                      TABULAR_NUMS,
                    ]}
                  >
                    v{offlineGuard.lastServerVersion}
                  </Text>
                </View>
                <View
                  style={[
                    styles.kpiTile,
                    { backgroundColor: palette.bg, borderColor: palette.line },
                  ]}
                >
                  <Text style={[styles.kpiLabel, { color: palette.mut }]}>
                    控制纪元
                  </Text>
                  <Text
                    style={[
                      styles.kpiValue,
                      { color: offline ? palette.bad : palette.good },
                      TABULAR_NUMS,
                    ]}
                  >
                    E{offlineGuard.lastControlEpoch}
                  </Text>
                </View>
              </View>

              {/* Priority 03 Opportunity Entry */}
              {primaryOpportunity && (
                <Card
                  title={primaryOpportunity.title}
                  subtitle={`${primaryOpportunity.codeName} · 只读台账 · 证据 v${primaryOpportunity.evidenceVersion}`}
                  right={
                    <Badge
                      label={
                        primaryOpportunity.buyerVerified
                          ? '买单人已核'
                          : '缺买单人签字'
                      }
                      tone={primaryOpportunity.buyerVerified ? 'good' : 'warn'}
                    />
                  }
                >
                  <Text style={[styles.bodyText, { color: palette.sub }]}>
                    发现 1 项年度报价冲突（V1 188,000 元 vs V2 246,000
                    元）及 1 项阻断 03→04 放行的缺失证据。
                  </Text>
                  <ActionButton
                    label="进入 03 商机查证详情"
                    variant="primary"
                    onPress={() =>
                      router.push(
                        `/opportunities/${primaryOpportunity.opportunityId}`,
                      )
                    }
                    style={{ marginTop: SPACING.md }}
                  />
                </Card>
              )}

              {/* F07 Guarded Approval & Submit Dock (online position below opportunity card) */}
              {!offline && (
                <Card
                  title="受控审批与放行闸口（F07）"
                  subtitle="断网或未完成目标版本/哈希/权限/纪元重读时硬禁用，零本地虚假回执"
                  right={
                    <Badge
                      label={approveGate.disabled ? '已硬锁定' : '已校核可用'}
                      tone={approveGate.disabled ? 'bad' : 'good'}
                    />
                  }
                >
                  <Text style={[styles.bodyText, { color: palette.sub }]}>
                    待确认：核准 04 品牌单页草稿（If-Match=&quot;v
                    {offlineGuard.lastServerVersion}&quot;）。
                  </Text>

                  <TextInput
                    value={drafts.todayQuickMemo}
                    onChangeText={(text) => updateDraft('todayQuickMemo', text)}
                    placeholder="输入审批备注（软键盘自动避让，不遮挡操作栏）"
                    placeholderTextColor={palette.mut}
                    editable={!submitGate.disabled}
                    style={[
                      styles.input,
                      {
                        backgroundColor: palette.panel,
                        borderColor: palette.stroke,
                        color: palette.fg,
                      },
                    ]}
                  />

                  <View style={styles.actionStack}>
                    <ActionButton
                      label={
                        approveGate.disabled
                          ? '核准草稿（待重读/已锁定）'
                          : '核准草稿（两段确认）'
                      }
                      variant="primary"
                      disabled={approveGate.disabled || !approveItem}
                      onPress={() => {
                        if (approveItem) setConfirmingItem(approveItem);
                      }}
                    />
                    <View style={styles.twoColRow}>
                      <ActionButton
                        label={
                          releaseGate.disabled
                            ? '03→04 放行（已锁定）'
                            : '03→04 放行'
                        }
                        variant="secondary"
                        disabled={releaseGate.disabled || !releaseItem}
                        onPress={() => {
                          if (releaseItem) setConfirmingItem(releaseItem);
                        }}
                        style={{ flex: 1 }}
                      />
                      <ActionButton
                        label={
                          submitGate.disabled
                            ? '提交复核（已锁定）'
                            : '提交复核决议'
                        }
                        variant="secondary"
                        disabled={submitGate.disabled || !reviewItem}
                        onPress={() => {
                          if (reviewItem) setConfirmingItem(reviewItem);
                        }}
                        style={{ flex: 1 }}
                      />
                    </View>
                  </View>
                </Card>
              )}

              {/* Runtime & Lifecycle Telemetry */}
              <Card
                title="移动真机护栏与后台恢复（F07）"
                subtitle="安全区 · 切后台重读 · 拒权降级 · 撤权清屏"
              >
                <DetailRow label="后端基址" value={backendUrl} mono />
                <DetailRow label="会话认证状态" value={authStatus} mono />
                <DetailRow
                  label="版本同步状态"
                  value={offlineGuard.versionSyncState}
                  mono
                />
                <DetailRow
                  label="目标快照校验"
                  value={
                    offlineGuard.targetSnapshotVerified
                      ? `已校核 (${Object.keys(offlineGuard.verifiedTargets).length} 项)`
                      : '未重读（硬锁定）'
                  }
                  mono
                />
                <DetailRow
                  label="当前身份"
                  value={`${activeActor.actorId} (${activeActor.role})`}
                  mono
                />
                <DetailRow label="生命周期状态" value={lastLifecycleEvent} />

                <View style={[styles.twoColRow, { marginTop: SPACING.md }]}>
                  <ActionButton
                    label="测试拒权降级"
                    variant="secondary"
                    onPress={() => {
                      void checkOptionalPermission('notifications', 'denied');
                    }}
                    style={{ flex: 1 }}
                  />
                  <ActionButton
                    label="模拟撤权清屏"
                    variant="danger"
                    onPress={() =>
                      triggerRevocationClearScreen('c01_mobile_revoke')
                    }
                    style={{ flex: 1 }}
                  />
                </View>
              </Card>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>

      <ApprovalConfirmModal
        item={confirmingItem}
        onCancel={() => setConfirmingItem(null)}
        onConfirm={async (confirmation) => {
          if (!confirmingItem) return;
          const targetId = confirmingItem.id;
          setConfirmingItem(null);
          await runGuardedInboxAction(targetId, { confirmation });
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  masthead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
    borderBottomWidth: 1,
    gap: SPACING.sm,
  },
  brandBlock: { flex: 1, gap: 2 },
  brandTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  brandTitle: { fontSize: 17, fontWeight: '700' },
  brandSub: { fontSize: 13 },
  actorPill: {
    minHeight: MIN_TAP_TARGET,
    minWidth: MIN_TAP_TARGET,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  actorPillText: { fontSize: 14, fontWeight: '600' },
  scrollContent: {
    padding: SPACING.lg,
    paddingBottom: 28,
  },
  feedbackBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
    gap: SPACING.sm,
  },
  feedbackText: { flex: 1, fontSize: 14, lineHeight: 20, fontWeight: '500' },
  feedbackCloseBtn: {
    minHeight: MIN_TAP_TARGET,
    minWidth: MIN_TAP_TARGET,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  feedbackClose: { fontSize: 14, fontWeight: '700' },
  kpiGrid: {
    flexDirection: 'row',
    gap: SPACING.sm,
    marginBottom: SPACING.md,
  },
  kpiTile: {
    flex: 1,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    paddingVertical: 10,
    paddingHorizontal: 8,
    alignItems: 'center',
    gap: 4,
  },
  kpiLabel: { fontSize: 12 },
  kpiValue: { fontSize: 18, fontWeight: '700' },
  bodyText: { fontSize: 16, lineHeight: 24 },
  input: {
    minHeight: MIN_TAP_TARGET,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    marginTop: SPACING.md,
  },
  actionStack: {
    gap: SPACING.sm,
    marginTop: SPACING.md,
  },
  twoColRow: {
    flexDirection: 'row',
    gap: SPACING.sm,
  },
});
