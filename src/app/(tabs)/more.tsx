import React from 'react';
import { Pressable, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { smsCounts } from '@/db/repo';
import { Card, GradientHeader, Grid, HeaderIconButton, IconCircle, Row, Screen, SectionTitle, T } from '@/components/ui';
import { AppearanceCard } from '@/components/AppearanceCard';

type Tile = { icon: string; label: string; sub: string; href: Href; color: string; badge?: number };

export default function More() {
  const t = useTheme();
  const { data } = useDbQuery((db) => smsCounts(db), [], null);
  const money: Tile[] = [
    { icon: 'bank', label: 'Accounts', sub: 'Banks, cash, cards', href: '/accounts', color: '#2563EB' },
    { icon: 'wallet-outline', label: 'Salary split', sub: 'Plan income & track payments', href: '/salary', color: '#087F8C' },
    { icon: 'target', label: 'Budgets', sub: 'Limits & alerts', href: '/budgets', color: '#E11D48' },
    { icon: 'shape', label: 'Categories', sub: 'Icons & colours', href: '/categories', color: '#7C3AED' },
    { icon: 'flag-checkered', label: 'Goals', sub: 'Save for things', href: '/goals', color: '#CA8A04' },
    { icon: 'hand-coin', label: 'Money reminders', sub: 'Lent money to collect', href: '/lent', color: '#0D9488' },
    { icon: 'account-group-outline', label: 'Split with friends', sub: 'Shares & repayments', href: '/splits', color: '#087F8C' },
    { icon: 'account-arrow-down-outline', label: 'Borrowed', sub: 'Loans to repay', href: '/borrow', color: '#D97706' },
    { icon: 'piggy-bank-outline', label: 'Provident fund', sub: 'PF contributions', href: '/pf', color: '#0F766E' },
    { icon: 'wallet-giftcard', label: 'Pocket savings', sub: 'Money set aside', href: '/pocket', color: '#9333EA' },
  ];
  const tools: Tile[] = [
    { icon: 'message-processing', label: 'SMS auto-import', sub: 'Bank messages', href: '/sms', color: t.primary, badge: data?.pending },
    { icon: 'compare-horizontal', label: 'Compare', sub: 'Compare periods', href: '/compare', color: '#0891B2' },
    { icon: 'brain', label: 'Merchant rules', sub: 'Auto-categorise', href: '/rules', color: '#DB2777' },
  ];
  return (
    <Screen padded={false} scrim>
      <GradientHeader title="More" subtitle="Tools & settings" right={<HeaderIconButton icon="cog-outline" accessibilityLabel="Profile & settings" onPress={() => router.push('/settings')} />} />
      <View style={{ padding: 16, gap: 14 }}>
        <Card style={{ gap: 2 }}>
          <SectionTitle title="Payments" />
          <Row icon="bank-outline" iconColor="#0D9488" title="Loans & EMIs" subtitle="Schedules, instalments and reminders" onPress={() => router.push({ pathname: '/bills', params: { section: 'loans' } })} />
          <Row icon="credit-card-outline" iconColor="#7C3AED" title="Credit cards" subtitle="Statements, dues and payments" onPress={() => router.push('/credit-cards')} />
          <Row icon="calendar-clock" iconColor="#D97706" title="Bills & subscriptions" subtitle="Recurring payments and alerts" onPress={() => router.push({ pathname: '/bills', params: { section: 'bills' } })} />
        </Card>
        <SectionTitle title="Your money" />
        <ToolGrid tiles={money} />
        <SectionTitle title="Tools" />
        <ToolGrid tiles={tools} />
        <AppearanceCard />
        <Card style={{ gap: 2 }}>
          <SectionTitle title="Settings & data" />
          <Row icon="account-circle-outline" title="Profile & settings" subtitle="Preferences, security and reminders" onPress={() => router.push('/settings')} />
          <Row icon="bell-outline" title="Notifications" onPress={() => router.push('/notifications')} />
          <Row icon="file-delimited-outline" title="CSV & backup" onPress={() => router.push('/data')} />
          <Row icon="google-spreadsheet" title="Google Sheets" onPress={() => router.push('/sheets')} />
        </Card>
      </View>
    </Screen>
  );
}

function ToolGrid({ tiles }: { tiles: Tile[] }) {
  const t = useTheme();
  return (
    <Grid minItemWidth={100} maxColumns={3} gap={10}>
      {tiles.map((x) => (
        <Pressable key={x.label} accessibilityRole="button" accessibilityLabel={x.label} onPress={() => router.push(x.href)} style={({ pressed }) => ({ flex: 1, opacity: pressed ? 0.8 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] })}>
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
            <T v="label" style={{ textAlign: 'center', fontSize: 13 }} numberOfLines={2}>
              {x.label}
            </T>
            <T v="tiny" style={{ textAlign: 'center' }} numberOfLines={2}>
              {x.sub}
            </T>
          </Card>
        </Pressable>
      ))}
    </Grid>
  );
}
