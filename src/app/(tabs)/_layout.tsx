import { useAccess } from '@/components/DeviceGate';
import React from 'react';
import { Tabs } from 'expo-router';
import { useTheme } from '@/theme';
import { GlassTabBar } from '@/components/GlassTabBar';

export default function TabLayout() {
  const t = useTheme();
  const access = useAccess();
  return (
    <Tabs
      tabBar={(props) => <GlassTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor: t.bg },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Home' }} />
      <Tabs.Screen name="transactions" options={{ title: 'Activity' }} />
      <Tabs.Screen name="reports" options={{ title: 'Reports' }} />
      <Tabs.Screen name="more" options={{ title: 'More' }} />
      <Tabs.Protected guard={!!access?.device.admin}>
        <Tabs.Screen name="admin" options={{ title: 'Admin' }} />
      </Tabs.Protected>
    </Tabs>
  );
}
