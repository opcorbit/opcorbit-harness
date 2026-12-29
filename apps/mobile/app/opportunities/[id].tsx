import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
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
import { useMobileApp } from '../../src/runtime/state';
import {
  MIN_TAP_TARGET,
  RADIUS,
  SPACING,
  TABULAR_NUMS,
} from '../../src/theme/quiet-v4';

export default function OpportunityDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const {
    palette,
    getOpportunityById,
    inboxItems,
    getActionGate,
    getInboxItemActionGate,
    runGuardedInboxAction,
    revokedNotice,
    lastActionFeedback,
  } = useMobileApp();

  const [confirmingItem, setConfirmingItem] =
    useState<InboxApprovalItem | null>(null);

  const opportunity = id ? getOpportunityById(id) : null;
  const approveItem =
    inboxItems.find(
      (i) => i.opportunityId === id && i.actionKind === 'approve',
    ) ?? null;
  const releaseItem =
    inboxItems.find(
      (i) => i.opportunityId === id && i.actionKind === 'release',
    ) ?? null;
  const releaseGate = releaseItem
    ? getInboxItemActionGate(releaseItem)
    : getActionGate('release');
  const approveGate = approveItem
    ? getInboxItemActionGate(approveItem)
    : getActionGate('approve');

  const hasStage04Blocker =
    opportunity?.missingEvidence.some((m) => m.blocksStage04Release) ?? false;

  return (
    <View style={[styles.safe, { backgroundColor: palette.chrome }]}>
      {/* Navigation Masthead */}
      <View
        style={[
          styles.masthead,
          { backgroundColor: palette.bg, borderBottomColor: palette.line },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回商机列表"
          onPress={() =>
            router.canGoBack()
              ? router.back()
              : router.replace('/(tabs)/opportunities')
          }
          style={styles.backBtn}
        >
          <Ionicons name="chevron-back" size={22} color={palette.fg} />
          <Text style={[styles.backText, { color: palette.fg }]}>返回</Text>
        </Pressable>
        <Text style={[styles.mastTitle, { color: palette.fg }]} numberOfLines={1}>
          03 商机查证详情
        </Text>
        <Badge
          label={
            opportunity ? `If-Match v${opportunity.evidenceVersion}` : '404'
          }
          tone={opportunity ? 'primary' : 'bad'}
        />
      </View>

      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: 100 + insets.bottom },
        ]}
      >
        <OfflineGuardBanner />
        <RevokedScreenGuard onReverify={() => router.push('/login')} />

        {!revokedNotice && !opportunity && (
          <Card
            title="Resource not found (404)"
            subtitle="code: RESOURCE_NOT_FOUND · G05 统一 404 契约"
            right={<Badge label="404" tone="bad" />}
          >
            <Text style={[styles.bodyText, { color: palette.sub }]}>
              请求的商机不存在或当前身份无访问权限。系统按 G05 统一 404
              规范返回完全一致的响应，不泄露任何隐藏资源存在性或计数。
            </Text>
            <ActionButton
              label="返回授权可见商机列表"
              variant="primary"
              onPress={() => router.replace('/(tabs)/opportunities')}
              style={{ marginTop: SPACING.md }}
            />
          </Card>
        )}

        {!revokedNotice && opportunity && (
          <>
            {lastActionFeedback && (
              <View
                style={[
                  styles.noticeBox,
                  {
                    backgroundColor: palette.infoBg,
                    borderColor: palette.stroke,
                  },
                ]}
              >
                <Text style={[styles.noticeText, { color: palette.info }]}>
                  {lastActionFeedback}
                </Text>
              </View>
            )}

            {/* Overview Card */}
            <Card
              title={opportunity.title}
              subtitle={`${opportunity.codeName} · ${opportunity.opportunityId}`}
              right={<Badge label="来源台账只读" tone="info" />}
            >
              <DetailRow
                label="证据版本 / 策略纪元"
                value={`v${opportunity.evidenceVersion} / policyEpoch=${opportunity.policyEpoch}`}
                mono
              />
              <DetailRow
                label="控制纪元 (C01)"
                value={`controlEpoch=${opportunity.controlEpoch}`}
                mono
              />
              <DetailRow
                label="买单人核验"
                value={
                  opportunity.buyerVerified
                    ? '已核验'
                    : '未核验（阻断 03→04 放行）'
                }
              />
            </Card>

            {/* Explicit Conflicts */}
            <Card
              title={`证据冲突比对（${opportunity.conflicts.length}）`}
              subtitle="严禁模型静默裁决或虚构成交口径"
              right={
                <Badge
                  label={
                    opportunity.conflicts.length > 0 ? '存在冲突' : '无冲突'
                  }
                  tone={opportunity.conflicts.length > 0 ? 'warn' : 'good'}
                />
              }
            >
              {opportunity.conflicts.length === 0 ? (
                <Text style={[styles.bodyText, { color: palette.mut }]}>
                  当前证据版本未检出事实冲突。
                </Text>
              ) : (
                opportunity.conflicts.map((conflict) => (
                  <View
                    key={conflict.conflictId}
                    style={[
                      styles.conflictBox,
                      {
                        backgroundColor: palette.warnBg,
                        borderColor: palette.warnLine,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.conflictTopic, { color: palette.warn }]}
                    >
                      {conflict.topic}
                    </Text>
                    <Text style={[styles.conflictClaim, { color: palette.fg }]}>
                      口径 A：{conflict.claimA}
                    </Text>
                    <Text style={[styles.conflictClaim, { color: palette.fg }]}>
                      口径 B：{conflict.claimB}
                    </Text>
                    <Text
                      style={[
                        styles.digestText,
                        { color: palette.mut },
                        TABULAR_NUMS,
                      ]}
                    >
                      引用证据：{conflict.evidenceIds.join(', ')}
                    </Text>
                  </View>
                ))
              )}
            </Card>

            {/* Missing Evidence & Stage 04 Blockers */}
            <Card
              title={`缺失证据与放行阻断项（${opportunity.missingEvidence.length}）`}
              subtitle="未闭环阻断项禁止进入 04 交付阶段"
              right={
                <Badge
                  label={hasStage04Blocker ? '阻断 03→04' : '可评估放行'}
                  tone={hasStage04Blocker ? 'bad' : 'good'}
                />
              }
            >
              {opportunity.missingEvidence.map((item) => (
                <View
                  key={item.itemKey}
                  style={[
                    styles.missingItem,
                    {
                      backgroundColor: item.blocksStage04Release
                        ? palette.badBg
                        : palette.panel,
                      borderColor: item.blocksStage04Release
                        ? palette.badLine
                        : palette.line,
                    },
                  ]}
                >
                  <View style={styles.missingHeader}>
                    <Text
                      style={[
                        styles.missingKey,
                        {
                          color: item.blocksStage04Release
                            ? palette.bad
                            : palette.sub,
                        },
                      ]}
                    >
                      {item.itemKey}
                    </Text>
                    <Badge
                      label={item.blocksStage04Release ? '阻断 03→04' : '非阻断提醒'}
                      tone={item.blocksStage04Release ? 'bad' : 'neutral'}
                    />
                  </View>
                  <Text style={[styles.bodyText, { color: palette.fg }]}>
                    {item.description}
                  </Text>
                </View>
              ))}
            </Card>

            {/* Evidence Citations */}
            <Card
              title={`已核验只读证据清单（${opportunity.evidence.length}）`}
              subtitle="每条结论绑定证据版本与 SHA-256 摘要"
            >
              {opportunity.evidence.map((ev) => (
                <View
                  key={ev.evidenceId}
                  style={[
                    styles.evidenceCard,
                    {
                      backgroundColor: palette.panel,
                      borderColor: palette.line,
                    },
                  ]}
                >
                  <View style={styles.missingHeader}>
                    <Text style={[styles.evidenceTitle, { color: palette.fg }]}>
                      {ev.sourceTitle}
                    </Text>
                    <Badge
                      label={ev.expired ? '已过期' : `v${ev.evidenceVersion}`}
                      tone={ev.expired ? 'warn' : 'good'}
                    />
                  </View>
                  <Text style={[styles.bodyText, { color: palette.sub }]}>
                    {ev.excerpt}
                  </Text>
                  <Text
                    style={[
                      styles.digestText,
                      { color: palette.mut },
                      TABULAR_NUMS,
                    ]}
                  >
                    {ev.evidenceId} · {ev.observedDate} · sha256:
                    {ev.digest.slice(0, 12)}…
                  </Text>
                </View>
              ))}
            </Card>

            {/* Prohibited Claims Guardrails */}
            <Card
              title="禁止推断红线（已核检）"
              subtitle="来源台账只读 · 零幻觉承诺"
            >
              <Text style={[styles.bodyText, { color: palette.sub }]}>
                • 禁止虚构未签认的签约日期、回款节点或会议结论{'\n'}•
                禁止将内部测试样机误报为客户已收货签收{'\n'}•
                禁止对外承诺未经实测的吞吐量或并发上限
              </Text>
            </Card>
          </>
        )}
      </ScrollView>

      {/* Sticky Safe-Area Bottom Action Dock */}
      {!revokedNotice && opportunity && (
        <View
          style={[
            styles.bottomDock,
            {
              backgroundColor: palette.bg,
              borderTopColor: palette.line,
              paddingBottom: Math.max(insets.bottom, 12),
            },
          ]}
        >
          <ActionButton
            label={
              approveGate.disabled
                ? '核准交付件（离线/待重读锁）'
                : '两段确认核准交付件'
            }
            variant="secondary"
            disabled={approveGate.disabled || !approveItem}
            onPress={() => {
              if (approveItem) setConfirmingItem(approveItem);
            }}
            style={{ flex: 1 }}
          />
          <ActionButton
            label={
              releaseGate.disabled
                ? '03→04 放行（离线/待重读锁）'
                : hasStage04Blocker
                  ? '缺买单人签字（阻断）'
                  : '03→04 放行审批'
            }
            variant="primary"
            disabled={releaseGate.disabled || hasStage04Blocker || !releaseItem}
            onPress={() => {
              if (releaseItem) setConfirmingItem(releaseItem);
            }}
            style={{ flex: 1 }}
          />
        </View>
      )}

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
    paddingHorizontal: SPACING.md,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: MIN_TAP_TARGET,
    paddingRight: 8,
  },
  backText: { fontSize: 14, fontWeight: '600' },
  mastTitle: { flex: 1, fontSize: 16, fontWeight: '700', textAlign: 'center' },
  scrollContent: { padding: SPACING.lg },
  noticeBox: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
  },
  noticeText: { fontSize: 12, lineHeight: 18, fontWeight: '600' },
  bodyText: { fontSize: 13, lineHeight: 20 },
  conflictBox: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    gap: 6,
  },
  conflictTopic: { fontSize: 14, fontWeight: '700' },
  conflictClaim: { fontSize: 13, lineHeight: 19 },
  missingItem: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.sm,
    gap: 6,
  },
  missingHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  missingKey: { fontSize: 12, fontWeight: '700' },
  evidenceCard: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.sm,
    gap: 6,
  },
  evidenceTitle: { flex: 1, fontSize: 13, fontWeight: '700' },
  digestText: { fontSize: 11 },
  bottomDock: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    gap: SPACING.sm,
    paddingHorizontal: SPACING.lg,
    paddingTop: 10,
    borderTopWidth: 1,
  },
});
