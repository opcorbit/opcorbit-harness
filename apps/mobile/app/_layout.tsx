import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { ByosBanner } from '../src/components/ByosBanner';
import { MobileAppProvider, useMobileApp } from '../src/runtime/state';
import { RADIUS, SPACING } from '../src/theme/quiet-v4';

/**
 * C01 / US-045 Opaque Privacy Curtain Overlay:
 * Renders a 100% opaque cover whenever the app enters `inactive`/`background`
 * OR returns to foreground prior to authoritative auth/epoch re-verification.
 * Displays zero tenant names, opportunity titles, badge counts, or draft content.
 */
function PrivacyCurtainOverlay() {
  const { palette, privacyCurtainVisible, foregroundAuthPending } =
    useMobileApp();

  if (!privacyCurtainVisible) {
    return null;
  }

  return (
    <View
      testID="c01-privacy-curtain-overlay"
      accessibilityViewIsModal
      accessibilityRole="alert"
      style={[
        styles.privacyCurtain,
        { backgroundColor: palette.bg },
      ]}
    >
      <View
        style={[
          styles.curtainCard,
          { backgroundColor: palette.panel, borderColor: palette.stroke },
        ]}
      >
        <Text style={[styles.curtainTitle, { color: palette.fg }]}>
          OpcOrbit · 隐私遮蔽已生效
        </Text>
        <Text style={[styles.curtainBody, { color: palette.sub }]}>
          {foregroundAuthPending
            ? '正在向服务端重读会话认证、目标版本与控制纪元，校验完成前隐藏全部业务内容。'
            : '应用已进入后台或非活跃状态，所有租户信息、待办计数与草稿内容均已遮蔽保护。'}
        </Text>
      </View>
    </View>
  );
}

function RootNavigator() {
  const { palette, privacyCurtainVisible } = useMobileApp();
  return (
    <View style={[styles.root, { backgroundColor: palette.chrome }]}>
      <StatusBar style={palette.mode === 'dark' ? 'light' : 'dark'} />

      {/* R0-04 Global Pinned Non-Collapsible BYOS Top Bar (strictly outside all ScrollViews & KeyboardAvoidingViews) */}
      <SafeAreaView
        edges={['top']}
        style={[styles.pinnedTopSafe, { backgroundColor: palette.bg }]}
      >
        <ByosBanner pinned includeModal />
      </SafeAreaView>

      <View
        style={styles.stackContainer}
        importantForAccessibility={
          privacyCurtainVisible ? 'no-hide-descendants' : 'auto'
        }
        accessibilityElementsHidden={privacyCurtainVisible}
      >
        <Stack
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: palette.chrome },
          }}
        >
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen
            name="opportunities/[id]"
            options={{ headerShown: false, animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="login"
            options={{ headerShown: false, presentation: 'modal' }}
          />
        </Stack>
      </View>

      <PrivacyCurtainOverlay />
    </View>
  );
}

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <MobileAppProvider>
        <RootNavigator />
      </MobileAppProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  pinnedTopSafe: {
    flexShrink: 0,
  },
  stackContainer: {
    flex: 1,
  },
  privacyCurtain: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    opacity: 1,
    zIndex: 9999,
    elevation: 9999,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.xxl,
  },
  curtainCard: {
    width: '100%',
    maxWidth: 360,
    borderWidth: 1,
    borderRadius: RADIUS.lg,
    padding: SPACING.xl,
    gap: SPACING.sm,
  },
  curtainTitle: {
    fontSize: 18,
    fontWeight: '700',
    textAlign: 'center',
  },
  curtainBody: {
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
  },
});
