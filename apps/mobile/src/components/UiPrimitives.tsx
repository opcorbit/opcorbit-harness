import React, { type ReactNode } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useMobileApp } from '../runtime/state';
import {
  MIN_TAP_TARGET,
  RADIUS,
  SPACING,
  TABULAR_NUMS,
} from '../theme/quiet-v4';

export type BadgeTone = 'neutral' | 'primary' | 'good' | 'warn' | 'bad' | 'info' | 'ai';

export function Badge({
  label,
  tone = 'neutral',
}: {
  label: string;
  tone?: BadgeTone;
}) {
  const { palette } = useMobileApp();
  const colorMap: Record<BadgeTone, { bg: string; fg: string; border: string }> = {
    neutral: { bg: palette.box, fg: palette.sub, border: palette.line },
    primary: { bg: palette.current, fg: palette.key, border: palette.stroke },
    good: { bg: palette.goodBg, fg: palette.good, border: palette.goodLine },
    warn: { bg: palette.warnBg, fg: palette.warn, border: palette.warnLine },
    bad: { bg: palette.badBg, fg: palette.bad, border: palette.badLine },
    info: { bg: palette.infoBg, fg: palette.info, border: palette.stroke },
    ai: { bg: palette.aiBg, fg: palette.ai, border: palette.stroke },
  };
  const colors = colorMap[tone];

  return (
    <View
      style={[
        styles.badge,
        {
          backgroundColor: colors.bg,
          borderColor: colors.border,
        },
      ]}
    >
      <Text style={[styles.badgeText, { color: colors.fg }]}>{label}</Text>
    </View>
  );
}

export function Card({
  title,
  subtitle,
  right,
  children,
  style,
}: {
  title?: string;
  subtitle?: string;
  right?: ReactNode;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const { palette } = useMobileApp();
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: palette.bg,
          borderColor: palette.line,
        },
        style,
      ]}
    >
      {(title || subtitle || right) && (
        <View style={styles.cardHeader}>
          <View style={styles.cardTitleGroup}>
            {title && (
              <Text style={[styles.cardTitle, { color: palette.fg }]}>
                {title}
              </Text>
            )}
            {subtitle && (
              <Text style={[styles.cardSubtitle, { color: palette.mut }]}>
                {subtitle}
              </Text>
            )}
          </View>
          {right}
        </View>
      )}
      {children}
    </View>
  );
}

export function ActionButton({
  label,
  onPress,
  variant = 'secondary',
  disabled = false,
  accessibilityLabel,
  style,
}: {
  label: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { palette } = useMobileApp();

  const getColors = () => {
    if (disabled) {
      return {
        bg: palette.box,
        fg: palette.mut,
        border: palette.line,
      };
    }
    switch (variant) {
      case 'primary':
        return {
          bg: palette.primary,
          fg: palette.inverse,
          border: palette.primary,
        };
      case 'danger':
        return {
          bg: palette.badBg,
          fg: palette.bad,
          border: palette.badLine,
        };
      case 'ghost':
        return {
          bg: 'transparent',
          fg: palette.key,
          border: 'transparent',
        };
      case 'secondary':
      default:
        return {
          bg: palette.panel,
          fg: palette.fg,
          border: palette.stroke,
        };
    }
  };

  const colors = getColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: colors.bg,
          borderColor: colors.border,
          opacity: disabled ? 0.65 : pressed ? 0.82 : 1,
        },
        style,
      ]}
    >
      <Text
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.85}
        style={[styles.buttonText, { color: colors.fg }]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function DetailRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  const { palette } = useMobileApp();
  return (
    <View style={[styles.detailRow, { borderBottomColor: palette.line }]}>
      <Text style={[styles.detailLabel, { color: palette.mut }]}>{label}</Text>
      <Text
        style={[
          styles.detailValue,
          { color: palette.fg },
          mono ? TABULAR_NUMS : null,
        ]}
      >
        {value}
      </Text>
    </View>
  );
}

export function RevokedScreenGuard({
  onReverify,
}: {
  onReverify: () => void;
}) {
  const { palette, revokedNotice } = useMobileApp();
  if (!revokedNotice) return null;
  return (
    <View
      style={[
        styles.revokedBox,
        {
          backgroundColor: palette.badBg,
          borderColor: palette.badLine,
        },
      ]}
    >
      <Text style={[styles.revokedTitle, { color: palette.bad }]}>
        会话或控制纪元已撤销 · 本端缓存已清空
      </Text>
      <Text style={[styles.revokedBody, { color: palette.fg }]}>
        {revokedNotice}
      </Text>
      <ActionButton
        label="前往独立身份页重新验证"
        variant="primary"
        onPress={onReverify}
        style={{ marginTop: SPACING.md }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    borderWidth: 1,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 9,
    paddingVertical: 3,
    alignSelf: 'flex-start',
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  card: {
    borderWidth: 1,
    borderRadius: RADIUS.lg,
    padding: SPACING.lg,
    marginBottom: SPACING.md,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: SPACING.sm,
    marginBottom: SPACING.md,
  },
  cardTitleGroup: {
    flex: 1,
    gap: 2,
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  cardSubtitle: {
    fontSize: 12,
  },
  button: {
    minHeight: MIN_TAP_TARGET,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: SPACING.md,
    paddingVertical: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  buttonText: {
    fontSize: 14,
    fontWeight: '600',
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: SPACING.md,
  },
  detailLabel: {
    fontSize: 12,
  },
  detailValue: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
    textAlign: 'right',
  },
  revokedBox: {
    borderWidth: 1,
    borderRadius: RADIUS.lg,
    padding: SPACING.lg,
    marginBottom: SPACING.md,
  },
  revokedTitle: {
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 6,
  },
  revokedBody: {
    fontSize: 13,
    lineHeight: 19,
  },
});
