import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  F07_OFFLINE_APPROVAL_REJECTED_TEXT,
  LIFECYCLE_LOCKED_BANNER_TEXT,
  OFFLINE_APPROVAL_BANNER_TEXT,
  RECONNECT_RESYNC_BANNER_TEXT,
  TARGET_REHYDRATE_REQUIRED_BANNER_TEXT,
  isEffectivelyOffline,
} from '../runtime/offline-guard';
import { useMobileApp } from '../runtime/state';
import { RADIUS, SPACING, TABULAR_NUMS } from '../theme/quiet-v4';
import { ActionButton, Badge } from './UiPrimitives';

/**
 * F07 Hard Requirement Banner:
 * - Offline: hard-blocks ALL approval, release, and submit actions with exact message
 * - Reconnect: requires authoritative server version/controlEpoch re-read before unlocking
 */
export function OfflineGuardBanner({
  showControls = false,
}: {
  showControls?: boolean;
}) {
  const {
    palette,
    offlineGuard,
    setSimulatedOffline,
    rehydrateFromServer,
  } = useMobileApp();

  const offline = isEffectivelyOffline(offlineGuard);
  const lifecycleLocked = !offline && offlineGuard.appLifecycleLocked;
  const staleOffline =
    !offline &&
    !lifecycleLocked &&
    offlineGuard.versionSyncState === 'stale_offline';
  const needsRehydrate =
    !offline &&
    !lifecycleLocked &&
    !staleOffline &&
    (offlineGuard.requiresServerRehydrate ||
      offlineGuard.phase === 'reconnecting_resync_required' ||
      !offlineGuard.targetSnapshotVerified);

  if (
    !offline &&
    !lifecycleLocked &&
    !staleOffline &&
    !needsRehydrate &&
    !showControls
  ) {
    return null;
  }

  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.box,
        {
          backgroundColor:
            offline || staleOffline
              ? palette.badBg
              : needsRehydrate
                ? palette.warnBg
                : palette.goodBg,
          borderColor:
            offline || staleOffline
              ? palette.badLine
              : needsRehydrate
                ? palette.warnLine
                : palette.goodLine,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <Badge
          label={
            offline
              ? 'F07 离线硬阻断'
              : staleOffline
                ? 'F07 版本离线过期 (stale_offline)'
                : needsRehydrate
                  ? 'F07 恢复待重读'
                  : 'F07 在线已校核'
          }
          tone={
            offline || staleOffline ? 'bad' : needsRehydrate ? 'warn' : 'good'
          }
        />
        <Text style={[styles.metaText, { color: palette.sub }, TABULAR_NUMS]}>
          v{offlineGuard.lastServerVersion} · epoch={offlineGuard.lastControlEpoch} · {offlineGuard.versionSyncState}
        </Text>
      </View>

      <Text
        style={[
          styles.message,
          {
            color:
              offline || staleOffline || lifecycleLocked
                ? palette.bad
                : needsRehydrate
                  ? palette.warn
                  : palette.good,
          },
        ]}
      >
        {offline
          ? OFFLINE_APPROVAL_BANNER_TEXT
          : lifecycleLocked
            ? LIFECYCLE_LOCKED_BANNER_TEXT
            : staleOffline
              ? F07_OFFLINE_APPROVAL_REJECTED_TEXT
              : needsRehydrate
                ? offlineGuard.sessionEpochVerified &&
                  !offlineGuard.targetSnapshotVerified
                  ? TARGET_REHYDRATE_REQUIRED_BANNER_TEXT
                  : RECONNECT_RESYNC_BANNER_TEXT
                : '当前已校核服务端目标版本、渲染摘要与控制纪元，审批、放行与提交均附带 If-Match 与幂等键，零本地虚假回执。'}
      </Text>

      {(offline || staleOffline) && (
        <Text style={[styles.subHint, { color: palette.sub }]}>
          全部「审批 / 放行 / 提交」按钮已禁用，禁止生成本地离线回执。
        </Text>
      )}

      {(showControls || offline || staleOffline || needsRehydrate) && (
        <View style={styles.actions}>
          {offline ? (
            <ActionButton
              label="恢复网络连接"
              variant="secondary"
              onPress={() => setSimulatedOffline(false)}
              style={{ flex: 1 }}
            />
          ) : staleOffline || needsRehydrate ? (
            <ActionButton
              label="按服务端当前版本重读并解锁"
              variant="primary"
              onPress={() => {
                void rehydrateFromServer();
              }}
              style={{ flex: 1 }}
            />
          ) : (
            <ActionButton
              label="模拟断网（F07 离线锁验证）"
              variant="danger"
              onPress={() => setSimulatedOffline(true)}
              style={{ flex: 1 }}
            />
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
    gap: 8,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  metaText: {
    fontSize: 12,
    fontWeight: '600',
  },
  message: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '700',
  },
  subHint: {
    fontSize: 12,
    lineHeight: 17,
  },
  actions: {
    flexDirection: 'row',
    gap: SPACING.sm,
    marginTop: 2,
  },
});
