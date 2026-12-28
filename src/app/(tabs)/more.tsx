import React from 'react';
import { Pressable, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { smsCounts } from '@/db/repo';
import { Card, GradientHeader, Grid, IconCircle, Screen, SectionTitle, T } from '@/components/ui';
import { ThemePicker } from '@/components/ThemePicker';

type Tile = { icon: string; label: string; sub: string; href: Href; color: string; badge?: number };

export default function More() {
  const t = useTheme();
  const { data } = useDbQuery((db) => smsCounts(db), [], null);
  const tiles: Tile[] = [
    { icon: 'message-processing', label: 'SMS auto-import', sub: 'Bank SMS → entries', href: '/sms', color: t.primary, badge: data?.pending },
    { icon: 'target', label: 'Budgets', sub: 'Limits & alerts', href: '/budgets', color: '#E11D48' },
    { icon: 'calendar-clock', label: 'Bills', sub: 'Recurring & reminders', href: '/bills', color: '#D97706' },
    { icon: 'bank', label: 'Accounts', sub: 'Banks, cash, cards', href: '/accounts', color: '#2563EB' },
    { icon: 'shape', label: 'Categories', sub: 'Icons & colours', href: '/categories', color: '#7C3AED' },
    { icon: 'compare-horizontal', label: 'Compare', sub: 'Month vs month', href: '/compare', color: '#0891B2' },
    { icon: 'brain', label: 'Merchant rules', sub: 'Auto-categorise', href: '/rules', color: '#DB2777' },
    { icon: 'file-delimited', label: 'CSV & backup', sub: 'Export / import', href: '/data', color: '#16A34A' },
    { icon: 'flag-checkered', label: 'Goals', sub: 'Save for things', href: '/goals', color: '#CA8A04' },
    { icon: 'hand-coin', label: 'Money reminders', sub: 'Lent money to collect', href: '/lent', color: '#0D9488' },
    { icon: 'wallet-giftcard', label: 'Pocket savings', sub: 'Kept aside · not in balance', href: '/pocket', color: '#9333EA' },
    { icon: 'bell-outline', label: 'Notifications', sub: 'Alerts & reminders', href: '/notifications', color: '#E11D48' },
    { icon: 'google-spreadsheet', label: 'Google Sheets', sub: 'Auto sync', href: '/sheets', color: '#059669' },
    { icon: 'account-circle', label: 'Profile', sub: 'Settings, lock, theme…', href: '/settings', color: '#475569' },
  ];
  return (
    <Screen padded={false} scrim>
      <GradientHeader title="More" subtitle="Tools & settings" />
      <View style={{ padding: 16, gap: 14 }}>
        <Grid minItemWidth={100} gap={10}>
          {tiles.map((x) => (
            <Pressable key={x.label} onPress={() => router.push(x.href)} style={({ pressed }) => ({ flex: 1, opacity: pressed ? 0.8 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] })}>
              <Card style={{ alignItems: 'center', gap: 6, paddingVertical: 16, paddingHorizontal: 6 }} padded={false}>
                <View>
                  <IconCircle icon={x.icon} color={x.color} size={46} />
                  {x.badge ? (
                    <View style={{ position: 'absolute', top: -4, right: -6, backgroundColor: t.danger, borderRadius: 9, minWidth: 18, height: 18, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 }}>
                      <T v="tiny" color="#fff" style={{ fontWeight: '800' }}>
                        {x.badge}
                      </T>
                    </View>
                  ) : null}
                </View>
                <T v="label" style={{ textAlign: 'center', fontSize: 13 }} numberOfLines={1}>
                  {x.label}
                </T>
                <T v="tiny" style={{ textAlign: 'center' }} numberOfLines={1}>
                  {x.sub}
                </T>
              </Card>
            </Pressable>
          ))}
        </Grid>
        <Card style={{ gap: 12 }}>
          <SectionTitle title="Appearance" />
          <ThemePicker />
        </Card>
        <T v="tiny" style={{ textAlign: 'center' }}>
          All data is stored only on this phone (SQLite). Use CSV & backup to keep a copy.
        </T>
      </View>
    </Screen>
  );
}
