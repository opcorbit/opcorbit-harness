import React from 'react';
import { Tabs } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  COMMUTE_TABS,
  MIN_TOUCH_TARGET_PT,
} from '../../src/runtime/commute-remote-store';
import { useMobileApp } from '../../src/runtime/state';

/**
 * R2-04 30-Second One-Handed iOS Commute Remote:
 * Strictly 3 solid big bottom tabs (>=44pt touch target):
 *   1. 待拍板 (inbox / needs_you)
 *   2. 主力对话 (assistant / chat)
 *   3. 跑着的任务 (workboard / runs)
 * Secondary Wave 0 screens (`today`, `opportunities`) remain routable via `href: null`.
 */
export default function TabsLayout() {
  const {
    palette,
    pendingInboxBadgeCount,
    commuteSnapshot,
    setCommuteActiveTab,
    revokedNotice,
  } = useMobileApp();
  const insets = useSafeAreaInsets();
  const bottomPad = Math.max(insets.bottom, 10);

  const needsYouBadge =
    !revokedNotice && pendingInboxBadgeCount > 0
      ? pendingInboxBadgeCount
      : undefined;
  const runsBadge =
    !revokedNotice && commuteSnapshot.runningCount > 0
      ? commuteSnapshot.runningCount
      : undefined;

  const [needsYouTab, chatTab, runsTab] = COMMUTE_TABS;

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: palette.primary,
        tabBarInactiveTintColor: palette.railFg,
        tabBarStyle: {
          backgroundColor: palette.bg,
          borderTopColor: palette.line,
          borderTopWidth: 1,
          height: 62 + bottomPad,
          paddingTop: 6,
          paddingBottom: bottomPad,
        },
        tabBarItemStyle: {
          minHeight: MIN_TOUCH_TARGET_PT,
          paddingVertical: 4,
        },
        tabBarLabelStyle: {
          fontSize: 13,
          fontWeight: '700',
        },
      }}
    >
      <Tabs.Screen
        name="inbox"
        listeners={{
          tabPress: () => setCommuteActiveTab('needs_you'),
        }}
        options={{
          title: needsYouTab.label,
          tabBarAccessibilityLabel: needsYouTab.accessibilityLabel,
          tabBarBadge: needsYouBadge,
          tabBarIcon: ({ color, focused }) => (
            <Ionicons
              name={focused ? 'checkmark-done-circle' : 'checkmark-done-circle-outline'}
              size={24}
              color={typeof color === 'string' ? color : palette.railFg}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="assistant"
        listeners={{
          tabPress: () => setCommuteActiveTab('chat'),
        }}
        options={{
          title: chatTab.label,
          tabBarAccessibilityLabel: chatTab.accessibilityLabel,
          tabBarIcon: ({ color, focused }) => (
            <Ionicons
              name={focused ? 'chatbubbles' : 'chatbubbles-outline'}
              size={24}
              color={typeof color === 'string' ? color : palette.railFg}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="workboard"
        listeners={{
          tabPress: () => setCommuteActiveTab('runs'),
        }}
        options={{
          title: runsTab.label,
          tabBarAccessibilityLabel: runsTab.accessibilityLabel,
          tabBarBadge: runsBadge,
          tabBarIcon: ({ color, focused }) => (
            <Ionicons
              name={focused ? 'pulse' : 'pulse-outline'}
              size={24}
              color={typeof color === 'string' ? color : palette.railFg}
            />
          ),
        }}
      />
      {/* Secondary Wave 0 screens kept routable without adding a 4th/5th bottom tab */}
      <Tabs.Screen
        name="today"
        options={{
          href: null,
          title: '今日概览',
        }}
      />
      <Tabs.Screen
        name="opportunities"
        options={{
          href: null,
          title: '03商机',
        }}
      />
    </Tabs>
  );
}
