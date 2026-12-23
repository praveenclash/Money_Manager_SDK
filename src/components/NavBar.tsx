import React from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { Text } from './AppText';
import { BlurView } from 'expo-blur';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import type { NativeStackHeaderProps } from 'expo-router/native-stack';
import { useTheme } from '@/theme';
import { GlassSurface, Icon, tapFeedback } from './ui';

export const NAV_BAR_HEIGHT = 54;

/** iOS-style navigation bar: round glass back pill + centered title. */
export function GlassNavBar({ navigation, options }: NativeStackHeaderProps) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const modal = options.presentation === 'modal';
  const title = typeof options.title === 'string' ? options.title : '';
  // Modals on iOS are cards without the status bar area.
  const top = modal && Platform.OS === 'ios' ? 8 : insets.top;
  const bar = t.navBar;
  const colored = bar.colors != null;
  return (
    <View style={{ paddingTop: top, backgroundColor: t.bg }}>
      {colored ? (
        <>
          <LinearGradient colors={bar.colors!} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />
          <StatusBar style={bar.fg === '#FFFFFF' ? 'light' : 'dark'} />
        </>
      ) : Platform.OS === 'ios' ? (
        <BlurView intensity={70} tint={t.dark ? 'systemChromeMaterialDark' : 'systemChromeMaterialLight'} style={StyleSheet.absoluteFill} />
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, height: NAV_BAR_HEIGHT }}>
        <View style={{ width: 44 }}>
          {/* Every stack screen gets a back button; opened from a notification there is no history, so it goes home. */}
          <Pressable
            onPress={() => {
              tapFeedback();
              if (navigation.canGoBack()) navigation.goBack();
              else router.replace('/');
            }}
            hitSlop={8}
            style={({ pressed }) => ({ transform: [{ scale: pressed ? 0.9 : 1 }] })}
          >
            {colored ? (
              <View style={{ width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: bar.pill }}>
                <Icon name={modal ? 'close' : 'chevron-left'} size={modal ? 20 : 26} color={bar.fg} />
              </View>
            ) : (
              <GlassSurface radius={20} style={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name={modal ? 'close' : 'chevron-left'} size={modal ? 20 : 26} color={t.text} />
              </GlassSurface>
            )}
          </Pressable>
        </View>
        <Text numberOfLines={1} style={{ flex: 1, textAlign: 'center', fontSize: 17, fontWeight: '700', color: bar.fg, letterSpacing: -0.3 }}>
          {title}
        </Text>
        <View style={{ width: 44 }} />
      </View>
      {colored ? null : <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: t.border }} />}
    </View>
  );
}
