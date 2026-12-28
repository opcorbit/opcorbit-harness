import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ByosBanner } from '../../src/components/ByosBanner';
import { OfflineGuardBanner } from '../../src/components/OfflineGuardBanner';
import {
  ActionButton,
  Badge,
  Card,
  RevokedScreenGuard,
} from '../../src/components/UiPrimitives';
import { useMobileApp } from '../../src/runtime/state';
import { RADIUS, SPACING, TABULAR_NUMS } from '../../src/theme/quiet-v4';

export default function InboxScreen() {
  const router = useRouter();
  const {
    palette,
    inboxItems,
    getActionGate,
    runGuardedInboxAction,
    lastActionFeedback,
    revokedNotice,
  } = useMobileApp();

  return (
    <SafeAreaView
      edges={['top']}
      style={[styles.safe, { backgroundColor: palette.chrome }]}
    >
      <View
        style={[
          styles.masthead,
          { backgroundColor: palette.bg, borderBottomColor: palette.line },
        ]}
      >
        <View>
          <Text style={[styles.title, { color: palette.fg }]}>
            收件箱 · 审批与失效通知
          </Text>
          <Text style={[styles.sub, { color: palette.mut }]}>
            按版本 If-Match 串行裁决 · 离线强制禁审
          </Text>
        </View>
        <Badge
          label={`待办 ${inboxItems.filter((i) => i.status === 'pending').length}`}
          tone="primary"
        />
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <ByosBanner compact />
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
            const gate = getActionGate(item.actionKind);
            const isInvalidated = item.status === 'invalidated';
            const isApproved = item.status === 'approved';
            const disabled = gate.disabled || isInvalidated || isApproved;

            const actionLabel = isApproved
              ? '已完成审批'
              : isInvalidated
                ? '旧版本已失效（不可执行）'
                : gate.disabled
                  ? `${
                      item.actionKind === 'approve'
                        ? '审批'
                        : item.actionKind === 'release'
                          ? '放行'
                          : '提交'
                    }（离线已锁定）`
                  : item.actionKind === 'approve'
                    ? '审批通过'
                    : item.actionKind === 'release'
                      ? '执行 03→04 放行'
                      : '提交复核';

            return (
              <Card
                key={item.id}
                title={item.title}
                subtitle={`If-Match="v${item.version}" · E${item.controlEpoch} · ${item.updatedAt}`}
                right={
                  <Badge
                    label={
                      isApproved
                        ? '已批准'
                        : isInvalidated
                          ? '已失效'
                          : '待处理'
                    }
                    tone={
                      isApproved ? 'good' : isInvalidated ? 'bad' : 'warn'
                    }
                  />
                }
              >
                <Text style={[styles.summary, { color: palette.sub }]}>
                  {item.summary}
                </Text>
                <Text
                  style={[styles.meta, { color: palette.mut }, TABULAR_NUMS]}
                >
                  商机：{item.opportunityId} · 操作类型：{item.actionKind}
                </Text>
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
                    void runGuardedInboxAction(item.id);
                  }}
                  style={{ marginTop: SPACING.md }}
                />
              </Card>
            );
          })}
      </ScrollView>
    </SafeAreaView>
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
  },
  title: { fontSize: 17, fontWeight: '700' },
  sub: { fontSize: 12, marginTop: 2 },
  scrollContent: { padding: SPACING.lg, paddingBottom: 28 },
  feedback: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
  },
  feedbackText: { fontSize: 12, lineHeight: 18, fontWeight: '600' },
  summary: { fontSize: 13, lineHeight: 20, marginBottom: 6 },
  meta: { fontSize: 11 },
});
