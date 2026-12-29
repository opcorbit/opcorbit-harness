import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { ApprovalConfirmModal } from '../../src/components/ApprovalConfirmModal';
import { OfflineGuardBanner } from '../../src/components/OfflineGuardBanner';
import {
  ActionButton,
  Badge,
  Card,
  RevokedScreenGuard,
} from '../../src/components/UiPrimitives';
import type { InboxApprovalItem } from '../../src/data/synthetic-fixtures';
import { useMobileApp } from '../../src/runtime/state';
import { RADIUS, SPACING, TABULAR_NUMS } from '../../src/theme/quiet-v4';

export default function InboxScreen() {
  const router = useRouter();
  const {
    palette,
    authStatus,
    inboxItems,
    pendingInboxBadgeCount,
    getInboxItemActionGate,
    runGuardedInboxAction,
    markInboxItemRead,
    lastActionFeedback,
    revokedNotice,
  } = useMobileApp();

  const [confirmingItem, setConfirmingItem] =
    useState<InboxApprovalItem | null>(null);

  return (
    <View style={[styles.safe, { backgroundColor: palette.chrome }]}>
      <View
        style={[
          styles.masthead,
          { backgroundColor: palette.bg, borderBottomColor: palette.line },
        ]}
      >
        <View style={styles.titleBlock}>
          <Text style={[styles.title, { color: palette.fg }]}>
            待拍板 · 30秒通勤遥控
          </Text>
          <Text style={[styles.sub, { color: palette.mut }]}>
            已读（/read）绝不代签 · 审批须经两段确认与服务端持久化回执
          </Text>
        </View>
        <Badge
          label={
            revokedNotice
              ? '待办 0'
              : `待办 ${pendingInboxBadgeCount}`
          }
          tone={revokedNotice ? 'neutral' : 'primary'}
        />
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <OfflineGuardBanner showControls />
        <RevokedScreenGuard onReverify={() => router.push('/login')} />

        {lastActionFeedback && !revokedNotice && (
          <View
            style={[
              styles.feedback,
              { backgroundColor: palette.infoBg, borderColor: palette.stroke },
            ]}
          >
            <Text style={[styles.feedbackText, { color: palette.info }]}>
              {lastActionFeedback}
            </Text>
          </View>
        )}

        {!revokedNotice &&
          inboxItems.map((item) => {
            const gate = getInboxItemActionGate(item);
            const isInvalidated = item.status === 'invalidated';
            const isApproved = item.status === 'approved';
            const hasVerifiedReceipt = Boolean(
              item.approvalReceiptId &&
                item.approvalReceiptId.trim().length >= 6,
            );
            const isVerifiedApproved = isApproved && hasVerifiedReceipt;
            const isUnverifiedApproved = isApproved && !hasVerifiedReceipt;
            const hasRealServerInboxId = Boolean(
              item.inboxId && item.inboxId.trim().length >= 3,
            );
            const disabled =
              gate.disabled || isInvalidated || isVerifiedApproved;
            const targetVersion =
              item.actionKind === 'release'
                ? item.version
                : (item.draftVersion ?? item.version);

            const actionLabel = isVerifiedApproved
              ? '已完成服务端签认'
              : isUnverifiedApproved
                ? '回执未核实（待复核）'
                : isInvalidated
                  ? '旧版本已失效（不可执行）'
                  : gate.disabled
                    ? `${
                        item.actionKind === 'approve'
                          ? '正式核准'
                          : item.actionKind === 'release'
                            ? '03→04 放行'
                            : '提交复核'
                      }（已锁定）`
                    : item.actionKind === 'approve'
                      ? '两段确认并正式核准'
                      : item.actionKind === 'release'
                        ? '两段确认并 03→04 放行'
                        : '两段确认并提交复核';

            return (
              <Card
                key={item.id}
                title={item.title}
                subtitle={`If-Match="v${targetVersion}" · P${item.policyEpoch} · E${item.controlEpoch} · ${item.updatedAt}`}
                right={
                  <View style={styles.badgeGroup}>
                    <Badge
                      label={item.isRead ? '已读（不代签）' : '未读'}
                      tone={item.isRead ? 'neutral' : 'info'}
                    />
                    <Badge
                      label={
                        isVerifiedApproved
                          ? '已批准'
                          : isUnverifiedApproved
                            ? '回执未核实'
                            : isInvalidated
                              ? '已失效'
                              : '待处理'
                      }
                      tone={
                        isVerifiedApproved
                          ? 'good'
                          : isInvalidated
                            ? 'bad'
                            : 'warn'
                      }
                    />
                  </View>
                }
              >
                <Text style={[styles.summary, { color: palette.sub }]}>
                  {item.summary}
                </Text>
                <Text
                  style={[styles.meta, { color: palette.mut }, TABULAR_NUMS]}
                >
                  项目：{item.projectId} · 商机：{item.opportunityId} · 目标：
                  {item.targetDraftId ?? item.opportunityId}
                </Text>
                {isVerifiedApproved && item.approvalReceiptId && (
                  <Text
                    style={[styles.meta, { color: palette.good }, TABULAR_NUMS]}
                  >
                    服务端回执：{item.approvalReceiptId}
                  </Text>
                )}
                {isUnverifiedApproved && (
                  <Text
                    style={[styles.meta, { color: palette.warn }, TABULAR_NUMS]}
                  >
                    服务端审批回执缺失，请重新拉取核实后再确认已批准状态。
                  </Text>
                )}
                {item.expectedRenderedSha256 && (
                  <Text
                    style={[styles.meta, { color: palette.mut }, TABULAR_NUMS]}
                  >
                    渲染摘要 sha256:{item.expectedRenderedSha256.slice(0, 16)}…
                  </Text>
                )}

                <View style={styles.actionStack}>
                  {!item.isRead && !isInvalidated && hasRealServerInboxId && (
                    <ActionButton
                      label="标记已读（仅 /read，不改写审批态）"
                      variant="secondary"
                      disabled={authStatus !== 'AUTHENTICATED'}
                      onPress={() => {
                        void markInboxItemRead(item.id);
                      }}
                    />
                  )}

                  {item.actionKind !== 'mark_read' && (
                    <ActionButton
                      label={actionLabel}
                      variant={
                        isInvalidated
                          ? 'danger'
                          : item.actionKind === 'approve'
                            ? 'primary'
                            : 'secondary'
                      }
                      disabled={disabled}
                      onPress={() => {
                        setConfirmingItem(item);
                      }}
                    />
                  )}
                </View>
              </Card>
            );
          })}
      </ScrollView>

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
  masthead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
    borderBottomWidth: 1,
    gap: SPACING.sm,
  },
  titleBlock: { flex: 1 },
  title: { fontSize: 17, fontWeight: '700' },
  sub: { fontSize: 12, marginTop: 2 },
  scrollContent: { padding: SPACING.lg, paddingBottom: 28 },
  feedback: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
  },
  feedbackText: { fontSize: 14, lineHeight: 20, fontWeight: '600' },
  badgeGroup: {
    alignItems: 'flex-end',
    gap: 4,
  },
  summary: { fontSize: 16, lineHeight: 24, marginBottom: 6 },
  meta: { fontSize: 12, lineHeight: 18 },
  actionStack: {
    gap: SPACING.sm,
    marginTop: SPACING.md,
  },
});
