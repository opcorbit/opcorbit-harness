import React from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { INTERNAL_SELF_USE_NOTICE, type ExecutionMode } from '../runtime/api';
import { useMobileApp } from '../runtime/state';
import { MIN_TAP_TARGET, RADIUS, SPACING } from '../theme/quiet-v4';
import { ActionButton, Badge } from './UiPrimitives';

const MODE_LABELS: Record<ExecutionMode, string> = {
  byos_internal_self_use: '内部自用 (agy / Codex)',
  byok: '企业 BYOK（正式通道）',
  n1x_vllm: '私有化 N1X vLLM',
};

const MODES: ExecutionMode[] = ['byos_internal_self_use', 'byok', 'n1x_vllm'];

/**
 * Persistent explicit BYOS self-use banner + explicit re-auth confirmation modal
 * before switching execution mode (mirrors WorkbenchShell & InternalSelfUseBanner).
 */
export function ByosBanner({ compact = false }: { compact?: boolean }) {
  const {
    palette,
    executionMode,
    pendingExecutionMode,
    requestExecutionModeSwitch,
    confirmExecutionModeSwitch,
    cancelExecutionModeSwitch,
  } = useMobileApp();

  const isByos = executionMode === 'byos_internal_self_use';

  return (
    <>
      <View
        accessibilityRole="alert"
        style={[
          styles.banner,
          {
            backgroundColor: isByos ? palette.warnBg : palette.goodBg,
            borderColor: isByos ? palette.warnLine : palette.goodLine,
          },
        ]}
      >
        <View style={styles.topRow}>
          <Badge
            label={MODE_LABELS[executionMode]}
            tone={isByos ? 'warn' : 'good'}
          />
          <Text
            style={[
              styles.tagText,
              { color: isByos ? palette.warn : palette.good },
            ]}
          >
            禁止静默切换
          </Text>
        </View>

        <Text
          style={[
            styles.noticeText,
            { color: isByos ? palette.warn : palette.good },
          ]}
        >
          {isByos
            ? INTERNAL_SELF_USE_NOTICE
            : '正式受控通道已启用：原始供应商采集（G02）与逐次撤权闸口（C01）保持完整激活；切换通道须显式再授权并新建运行。'}
        </Text>

        {!compact && (
          <View style={styles.modeRow}>
            {MODES.map((mode) => {
              const selected = mode === executionMode;
              return (
                <Pressable
                  key={mode}
                  accessibilityRole="button"
                  onPress={() => requestExecutionModeSwitch(mode)}
                  style={[
                    styles.modeChip,
                    {
                      backgroundColor: selected ? palette.primary : palette.bg,
                      borderColor: selected ? palette.primary : palette.stroke,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.modeChipText,
                      { color: selected ? palette.inverse : palette.fg },
                    ]}
                  >
                    {mode === 'byos_internal_self_use'
                      ? 'BYOS 自用'
                      : mode === 'byok'
                        ? '企业 BYOK'
                        : 'N1X vLLM'}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </View>

      {/* Explicit Re-Auth Confirmation Modal before switching execution mode */}
      <Modal
        visible={pendingExecutionMode !== null}
        transparent
        animationType="fade"
        onRequestClose={cancelExecutionModeSwitch}
      >
        <View style={styles.modalBackdrop}>
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: palette.bg,
                borderColor: palette.warnLine,
              },
            ]}
          >
            <Badge label="显式再授权确认 · C01 / BYOS 护栏" tone="warn" />
            <Text style={[styles.modalTitle, { color: palette.fg }]}>
              切换运行路径须显式再授权并新建运行
            </Text>
            <Text style={[styles.modalBody, { color: palette.sub }]}>
              当前保持「{MODE_LABELS[executionMode]}」不变。确认后将重新授权并切换至「
              {pendingExecutionMode ? MODE_LABELS[pendingExecutionMode] : ''}
              」，未完成会话不会静默回落或混跑。
            </Text>
            <View style={styles.modalActions}>
              <ActionButton
                label="取消并保留原路径"
                variant="secondary"
                onPress={cancelExecutionModeSwitch}
                style={{ flex: 1 }}
              />
              <ActionButton
                label="确认再授权切换"
                variant="primary"
                onPress={confirmExecutionModeSwitch}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  banner: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
    gap: 8,
  },
  topRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: SPACING.sm,
  },
  tagText: {
    fontSize: 11,
    fontWeight: '600',
  },
  noticeText: {
    fontSize: 12,
    lineHeight: 18,
    fontWeight: '500',
  },
  modeRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 2,
  },
  modeChip: {
    flex: 1,
    minHeight: 36,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 6,
  },
  modeChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(20, 22, 28, 0.56)',
    justifyContent: 'center',
    padding: SPACING.xl,
  },
  modalCard: {
    borderWidth: 1,
    borderRadius: RADIUS.lg,
    padding: SPACING.lg,
    gap: SPACING.md,
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  modalBody: {
    fontSize: 13,
    lineHeight: 20,
  },
  modalActions: {
    flexDirection: 'row',
    gap: SPACING.sm,
    marginTop: SPACING.xs,
    minHeight: MIN_TAP_TARGET,
  },
});
