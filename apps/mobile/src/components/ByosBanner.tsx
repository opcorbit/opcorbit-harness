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
 * R0-04 Non-Collapsible Pinned BYOS Top Bar:
 * - Mounted strictly OUTSIDE any ScrollView or KeyboardAvoidingView (in root
 *   `_layout.tsx` and modal `login.tsx`) so the verbatim 54-char notice remains
 *   100% visible across long scrolls, maximum system Dynamic Type font scaling,
 *   and software keyboard pop-up.
 * - Never truncates (`numberOfLines` intentionally omitted), never clips, and
 *   exposes zero collapse toggle.
 */
export function ByosBanner({
  pinned = true,
  compact = false,
  showModeChips = false,
  includeModal = false,
}: {
  pinned?: boolean;
  compact?: boolean;
  showModeChips?: boolean;
  includeModal?: boolean;
}) {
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
        testID="byos-persistent-top-banner"
        accessibilityRole="alert"
        collapsable={false}
        style={[
          pinned ? styles.pinnedBanner : styles.cardBanner,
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
            常驻不可折叠 · 禁止静默切换
          </Text>
        </View>

        <Text
          testID="byos-verbatim-notice-text"
          allowFontScaling
          style={[
            styles.noticeText,
            { color: isByos ? palette.warn : palette.good },
          ]}
        >
          {isByos
            ? INTERNAL_SELF_USE_NOTICE
            : '正式受控通道已启用：原始供应商采集（G02）与逐次撤权闸口（C01）保持完整激活；切换通道须显式再授权并新建运行。'}
        </Text>

        {showModeChips && !compact && (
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
      {includeModal && (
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
      )}
    </>
  );
}

/**
 * Execution mode switcher card (uses >=44pt touch targets) that triggers the
 * global explicit re-auth confirmation modal in root ByosBanner.
 */
export function ByosModeSelector() {
  const { palette, executionMode, requestExecutionModeSwitch } = useMobileApp();
  return (
    <View
      style={[
        styles.selectorCard,
        { backgroundColor: palette.bg, borderColor: palette.line },
      ]}
    >
      <Text style={[styles.selectorLabel, { color: palette.sub }]}>
        执行通道切换（须显式再授权并新建运行）
      </Text>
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
                  backgroundColor: selected ? palette.primary : palette.panel,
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
    </View>
  );
}

const styles = StyleSheet.create({
  pinnedBanner: {
    flexShrink: 0,
    borderBottomWidth: 1,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    gap: 6,
  },
  cardBanner: {
    flexShrink: 0,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
    gap: 8,
  },
  topRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: SPACING.xs,
  },
  tagText: {
    fontSize: 12,
    fontWeight: '600',
  },
  noticeText: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '600',
  },
  selectorCard: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
    gap: 8,
  },
  selectorLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  modeRow: {
    flexDirection: 'row',
    gap: 8,
  },
  modeChip: {
    flex: 1,
    minHeight: MIN_TAP_TARGET,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  modeChipText: {
    fontSize: 13,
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
    fontSize: 17,
    fontWeight: '700',
  },
  modalBody: {
    fontSize: 15,
    lineHeight: 22,
  },
  modalActions: {
    flexDirection: 'row',
    gap: SPACING.sm,
    marginTop: SPACING.xs,
    minHeight: MIN_TAP_TARGET,
  },
});
