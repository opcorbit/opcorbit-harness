import React from 'react';
import { Tabs } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMobileApp } from '../../src/runtime/state';

export default function TabsLayout() {
  const { palette, pendingInboxBadgeCount, revokedNotice } = useMobileApp();
  const insets = useSafeAreaInsets();
  const bottomPad = Math.max(insets.bottom, 8);
  const inboxBadge =
    !revokedNotice && pendingInboxBadgeCount > 0
      ? pendingInboxBadgeCount
      : undefined;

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
          height: 56 + bottomPad,
          paddingTop: 6,
          paddingBottom: bottomPad,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '600',
        },
      }}
    >
      <Tabs.Screen
        name="today"
        options={{
          title: '今日',
          tabBarIcon: ({ color, size }) => (
            <Ionicons
              name="home-outline"
              size={size - 2}
              color={typeof color === 'string' ? color : palette.railFg}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="opportunities"
        options={{
          title: '03商机',
          tabBarIcon: ({ color, size }) => (
            <Ionicons
              name="document-text-outline"
              size={size - 2}
              color={typeof color === 'string' ? color : palette.railFg}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="assistant"
        options={{
          title: '主助手',
          tabBarIcon: ({ color, size }) => (
            <Ionicons
              name="sparkles-outline"
              size={size - 2}
              color={typeof color === 'string' ? color : palette.railFg}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="workboard"
        options={{
          title: '看板',
          tabBarIcon: ({ color, size }) => (
            <Ionicons
              name="git-branch-outline"
              size={size - 2}
              color={typeof color === 'string' ? color : palette.railFg}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="inbox"
        options={{
          title: '收件箱',
          tabBarBadge: inboxBadge,
          tabBarIcon: ({ color, size }) => (
            <Ionicons
              name="mail-unread-outline"
              size={size - 2}
              color={typeof color === 'string' ? color : palette.railFg}
            />
          ),
        }}
      />
    </Tabs>
  );
}
