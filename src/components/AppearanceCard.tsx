import React from 'react';
import { Pressable, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { router } from 'expo-router';
import { useSettings } from '@/store/settings';
import { ACCENTS, useTheme } from '@/theme';
import { FONT_OPTIONS } from '@/theme/fonts';
import { Card, Icon, T, tapFeedback } from './ui';

export function AppearanceCard() {
  const t = useTheme();
  const mode = useSettings(s => s.themeMode);
  const accent = useSettings(s => s.accent);
  const font = useSettings(s => s.fontStyle);
  const modeLabel = mode === 'system' ? 'System mode' : mode === 'dark' ? 'Dark mode' : 'Light mode';
  const colour = accent === 'custom' ? 'Custom colour' : ACCENTS[accent]?.name ?? 'Teal';
  const fontLabel = FONT_OPTIONS.find(f => f.key === font)?.label ?? 'System';

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Appearance, ${modeLabel}, ${colour}, ${fontLabel} font`}
      onPress={() => {
        tapFeedback();
        router.push('/appearance');
      }}
      style={({ pressed }) => ({ opacity: pressed ? 0.8 : 1 })}
    >
      <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <LinearGradient
          colors={t.gradient}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={{ width: 54, height: 58, borderRadius: 16, justifyContent: 'center', alignItems: 'center' }}
        >
          <T v="h2" color="#fff" fit>Aa</T>
        </LinearGradient>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <T v="h2">Appearance</T>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
            <Icon name={t.dark ? 'weather-night' : 'white-balance-sunny'} size={15} color={t.primary} />
            <T v="small" style={{ flexShrink: 1 }}>{modeLabel} · {colour}</T>
          </View>
          <T v="tiny">{fontLabel} font</T>
        </View>
        <Icon name="chevron-right" size={22} color={t.textMuted} />
      </Card>
    </Pressable>
  );
}
