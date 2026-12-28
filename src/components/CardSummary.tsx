import React from 'react';
import { View } from 'react-native';
import dayjs from 'dayjs';
import { router } from 'expo-router';
import { useDbQuery } from '@/hooks/useDbQuery';
import { loadCards, type CardLedger } from '@/lib/creditCard';
import { useTheme } from '@/theme';
import { useMoney } from './finance';
import { Card, SectionTitle, T } from './ui';

export function CardAmounts({ cards }: { cards: CardLedger[] }) {
  const t = useTheme();
  const { fmt } = useMoney();
  const groups = [
    ['overdue', 'Overdue', t.danger],
    ['payable', 'Bills payable', t.primary],
    ['unbilled', 'Unbilled', t.warning],
  ] as const;
  const next = cards.flatMap(c => c.statements.filter(s => s.remaining > 0).map(s => s.due)).sort((a, b) => a - b)[0];
  return <>
    {groups.map(([key, label, color]) => (
      <View key={key} style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
        <T v="small" style={{ flex: 1 }}>{label}</T>
        <T v="label" color={color}>{fmt(cards.reduce((sum, c) => sum + c[key], 0))}</T>
      </View>
    ))}
    {next ? <T v="tiny">Earliest unpaid bill · due {dayjs(next).format('D MMM YYYY')}</T> : null}
  </>;
}

export function CardSummary() {
  const { data } = useDbQuery(db => loadCards(db), [], [] as CardLedger[]);
  const { fmt } = useMoney();
  if (!data.length) return null;
  const open = () => router.push('/credit-cards');
  return <Card onPress={open} style={{ gap: 10 }}>
    <SectionTitle title="Credit cards" action="View cards" onAction={open} />
    <T v="h2">{fmt(data.reduce((n, c) => n + c.liability, 0))} outstanding</T>
    <CardAmounts cards={data} />
    {data.some(c => c.receipts.length) ? <T v="small">Payment confirmations to review</T> : null}
  </Card>;
}
