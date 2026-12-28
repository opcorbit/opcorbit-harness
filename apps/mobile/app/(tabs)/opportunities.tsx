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
  DetailRow,
  RevokedScreenGuard,
} from '../../src/components/UiPrimitives';
import { useMobileApp } from '../../src/runtime/state';
import { SPACING } from '../../src/theme/quiet-v4';

export default function OpportunitiesScreen() {
  const router = useRouter();
  const { palette, visibleOpportunities, activeActor, revokedNotice } =
    useMobileApp();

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
            03 商机查证台账
          </Text>
          <Text style={[styles.sub, { color: palette.mut }]}>
            G05 授权投影可见：{visibleOpportunities.length} 条 · 来源台账只读
          </Text>
        </View>
        <Badge label={activeActor.role} tone="info" />
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <ByosBanner compact />
        <OfflineGuardBanner />
        <RevokedScreenGuard onReverify={() => router.push('/login')} />

        {!revokedNotice &&
          visibleOpportunities.map((opp) => (
            <Card
              key={opp.opportunityId}
              title={opp.title}
              subtitle={`${opp.codeName} · 项目 ${opp.projectId}`}
              right={
                <Badge
                  label={`v${opp.evidenceVersion} · E${opp.controlEpoch}`}
                  tone="primary"
                />
              }
            >
              <View style={styles.badgeRow}>
                <Badge label="来源台账只读" tone="info" />
                <Badge
                  label={`冲突 ${opp.conflicts.length}`}
                  tone={opp.conflicts.length > 0 ? 'warn' : 'good'}
                />
                <Badge
                  label={`缺证 ${opp.missingEvidence.length}`}
                  tone={
                    opp.missingEvidence.some((m) => m.blocksStage04Release)
                      ? 'bad'
                      : 'neutral'
                  }
                />
              </View>

              <DetailRow label="已收录证据" value={`${opp.evidence.length} 份`} mono />
              <DetailRow
                label="买单人核验"
                value={opp.buyerVerified ? '已核验' : '未核验（阻断 03→04）'}
              />

              <ActionButton
                label="查看证据、冲突与缺证详情"
                variant="primary"
                onPress={() => router.push(`/opportunities/${opp.opportunityId}`)}
                style={{ marginTop: SPACING.md }}
              />
            </Card>
          ))}

        {!revokedNotice && (
          <Card
            title="G05 越权统一 404 验证入口"
            subtitle="未授权与不存在商机返回完全一致的 404 RESOURCE_NOT_FOUND"
          >
            <Text style={[styles.bodyText, { color: palette.sub }]}>
              点击下方测试未授权商机 ID 访问，确认客户端与服务端均不泄露隐藏资源是否存在。
            </Text>
            <ActionButton
              label="访问未授权 ID（预期统一 404）"
              variant="secondary"
              onPress={() => router.push('/opportunities/opp_unauth_hidden_999')}
              style={{ marginTop: SPACING.md }}
            />
          </Card>
        )}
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
  badgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: SPACING.sm,
  },
  bodyText: { fontSize: 13, lineHeight: 19 },
});
