import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { OfflineGuardBanner } from '../../src/components/OfflineGuardBanner';
import {
  ActionButton,
  Badge,
  Card,
  DetailRow,
  RevokedScreenGuard,
  type BadgeTone,
} from '../../src/components/UiPrimitives';
import type { WorkNodeRecord } from '../../src/data/synthetic-fixtures';
import { MIN_BODY_FONT_PT } from '../../src/runtime/commute-remote-store';
import { useMobileApp } from '../../src/runtime/state';
import { MIN_TAP_TARGET, RADIUS, SPACING, TABULAR_NUMS } from '../../src/theme/quiet-v4';

const STATUS_META: Record<
  WorkNodeRecord['status'],
  { label: string; tone: BadgeTone }
> = {
  not_dispatched: { label: '未派发', tone: 'neutral' },
  queued: { label: '排队中', tone: 'info' },
  running: { label: '运行中 (S1 槽)', tone: 'primary' },
  waiting_human: { label: '等待人工审批', tone: 'warn' },
  waiting_dependency: { label: '等待前置节点', tone: 'neutral' },
  completed: { label: '已完成', tone: 'good' },
  failed: { label: '已失败', tone: 'bad' },
  pending_remote_unknown: { label: '远端状态未知', tone: 'warn' },
  manual_closed: { label: '人工终结', tone: 'warn' },
  invalidated: { label: '已失效', tone: 'bad' },
};

export default function WorkboardScreen() {
  const router = useRouter();
  const {
    palette,
    workNodes,
    commuteSnapshot,
    offlineGuard,
    rehydrateFromServer,
    revokedNotice,
  } = useMobileApp();

  const totalBudgetCents = workNodes.reduce(
    (sum, node) => sum + node.budgetCapCents,
    0,
  );

  return (
    <View style={[styles.safe, { backgroundColor: palette.chrome }]}>
      <View
        style={[
          styles.masthead,
          { backgroundColor: palette.bg, borderBottomColor: palette.line },
        ]}
      >
        <View style={{ flex: 1 }}>
          <Text style={[styles.title, { color: palette.fg }]}>
            跑着的任务 · 后台执行状态
          </Text>
          <Text style={[styles.sub, { color: palette.mut }]}>
            单活槽位 S1 · 活跃 {commuteSnapshot.runningCount} 项 · 触控 ≥44pt / 正文 ≥16pt
          </Text>
        </View>
        <Badge
          label={revokedNotice ? '运行 0' : `活跃 ${commuteSnapshot.runningCount}`}
          tone={revokedNotice ? 'neutral' : 'primary'}
        />
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <OfflineGuardBanner showControls />
        <RevokedScreenGuard onReverify={() => router.push('/login')} />

        {!revokedNotice && (
          <>
            <View style={styles.quickBar}>
              <ActionButton
                label="从服务端重读任务状态"
                variant="secondary"
                onPress={() => {
                  void rehydrateFromServer();
                }}
                style={{ flex: 1, minHeight: MIN_TAP_TARGET }}
              />
              <ActionButton
                label="身份 / 撤权"
                variant="ghost"
                onPress={() => router.push('/login')}
                style={{ minHeight: MIN_TAP_TARGET }}
              />
            </View>
            <Card
              title="版本与预算总览（SYNTH-ALPHA）"
              subtitle="所有写操作受 If-Match 与租约围栏保护"
            >
              <DetailRow
                label="workRev / planRev / graphRev"
                value={`v${offlineGuard.lastServerVersion} / v2 / v2`}
                mono
              />
              <DetailRow
                label="controlEpoch (C01)"
                value={`epoch=${offlineGuard.lastControlEpoch}`}
                mono
              />
              <DetailRow
                label="总预算上限（合成计量）"
                value={`¥${(totalBudgetCents / 100).toFixed(2)}`}
                mono
              />
            </Card>

            {workNodes.map((node, index) => {
              const meta = STATUS_META[node.status];
              return (
                <View
                  key={node.nodeId}
                  style={[
                    styles.nodeCard,
                    { backgroundColor: palette.bg, borderColor: palette.line },
                  ]}
                >
                  <View style={styles.nodeHeader}>
                    <Text
                      style={[
                        styles.nodeIndex,
                        { color: palette.key },
                        TABULAR_NUMS,
                      ]}
                    >
                      #{index + 1} · {node.nodeId}
                    </Text>
                    <Badge label={meta.label} tone={meta.tone} />
                  </View>
                  <Text style={[styles.nodeTitle, { color: palette.fg }]}>
                    {node.title}
                  </Text>
                  <View style={styles.nodeFooter}>
                    <Text
                      style={[
                        styles.nodeMeta,
                        { color: palette.mut },
                        TABULAR_NUMS,
                      ]}
                    >
                      预算上限：¥{(node.budgetCapCents / 100).toFixed(2)}
                    </Text>
                    <Text style={[styles.nodeMeta, { color: palette.mut }]}>
                      依赖：
                      {node.dependsOnNodeIds.length > 0
                        ? node.dependsOnNodeIds.join(', ')
                        : '无'}
                    </Text>
                  </View>
                </View>
              );
            })}
          </>
        )}
      </ScrollView>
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
  },
  title: { fontSize: 17, fontWeight: '700' },
  sub: { fontSize: 12, marginTop: 2 },
  scrollContent: { padding: SPACING.lg, paddingBottom: 28 },
  quickBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
    marginBottom: SPACING.md,
  },
  nodeCard: {
    borderWidth: 1,
    borderRadius: RADIUS.lg,
    padding: SPACING.md,
    marginBottom: SPACING.md,
    gap: 6,
  },
  nodeHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  nodeIndex: { fontSize: 13, fontWeight: '700' },
  nodeTitle: { fontSize: MIN_BODY_FONT_PT, fontWeight: '600', lineHeight: 24 },
  nodeFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  nodeMeta: { fontSize: 13 },
});
