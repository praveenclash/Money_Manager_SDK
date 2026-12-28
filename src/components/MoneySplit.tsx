import React from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import dayjs from 'dayjs';
import { useTheme, withAlpha } from '@/theme';
import { followsSmsBalance } from '@/db/repo';
import type { AccountType, AccountWithBalance } from '@/db/types';
import { Card, Icon, SectionTitle, T } from '@/components/ui';
import { useMoney } from '@/components/finance';

const POCKET = '#9333EA';

const GROUPS: { key: AccountType; label: string; color: string }[] = [
  { key: 'bank', label: 'Bank', color: '#2563EB' },
  { key: 'cash', label: 'Cash', color: '#16A34A' },
  { key: 'wallet', label: 'Wallet', color: '#D97706' },
  { key: 'card', label: 'Card', color: '#DC2626' },
];

type Part = { key: string; label: string; amount: number; color: string; count: number };

/**
 * Home: where the money is. Type-wise split (bank / cash / wallet / card / pocket)
 * and one tile per account; pocket savings sit at the end, outside the total.
 */
export function MoneySplit({
  accounts,
  pocket,
  onAccount,
  onPocket,
  onManage,
}: {
  accounts: AccountWithBalance[];
  /** pocket savings kept aside (not in any account) */
  pocket: number;
  onAccount: (id: string) => void;
  onPocket: () => void;
  onManage: () => void;
}) {
  const t = useTheme();
  const { fmt } = useMoney();

  const parts: Part[] = GROUPS.map((g) => {
    const list = accounts.filter((a) => a.type === g.key);
    return { ...g, amount: list.reduce((s, a) => s + a.balance, 0), count: list.length };
  }).filter((p) => p.count > 0);
  if (pocket > 0) parts.push({ key: 'pocket', label: 'Pocket', amount: pocket, color: POCKET, count: 1 });

  // the bar shows only money you have; card dues (minus) are listed below it
  const bar = parts.filter((p) => p.amount > 0);
  const barTotal = bar.reduce((s, p) => s + p.amount, 0);

  return (
    <Card style={{ gap: 12 }}>
      <SectionTitle title="Your money" action="Manage" onAction={onManage} />

      {barTotal > 0 ? (
        <View style={{ flexDirection: 'row', height: 10, borderRadius: 5, overflow: 'hidden', gap: 2 }}>
          {bar.map((p) => (
            <View key={p.key} style={{ flex: p.amount / barTotal, minWidth: 6, backgroundColor: p.color }} />
          ))}
        </View>
      ) : null}

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 16, rowGap: 6 }}>
        {parts.map((p) => {
          const due = p.amount < 0;
          return (
            <View key={p.key} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p.color }} />
              <T v="small">{due && p.key === 'card' ? 'Card debt' : p.label}</T>
              <T v="small" color={due ? t.danger : t.text} style={{ fontWeight: '700' }}>
                {fmt(due && p.key === 'card' ? -p.amount : p.amount)}
              </T>
            </View>
          );
        })}
      </View>

      <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -16, flexGrow: 0 }} contentContainerStyle={{ gap: 10, paddingHorizontal: 16 }}>
        {accounts.map((a) => {
          const due = a.type === 'card' && a.balance < 0;
          const sub = due
            ? 'Card outstanding'
            : a.sms_balance != null && followsSmsBalance(a)
              ? `As per bank SMS · ${dayjs(a.sms_balance_at ?? 0).format('D MMM')}`
              : [GROUPS.find((g) => g.key === a.type)?.label, a.last4 ? `••${a.last4}` : null].filter(Boolean).join(' · ');
          return (
            <Tile key={a.id} color={a.color} icon={a.icon} name={a.name} amount={fmt(due ? -a.balance : a.balance)} amountColor={a.balance < 0 ? t.danger : t.text} sub={sub} onPress={() => onAccount(a.id)} />
          );
        })}
        <Tile color={POCKET} icon="wallet-giftcard" name="Pocket" amount={fmt(pocket)} amountColor={t.text} sub={pocket > 0 ? 'Kept aside · not in total' : 'Tap to keep money aside'} dashed onPress={onPocket} />
      </ScrollView>

      {pocket > 0 ? (
        <T v="tiny">Total balance = bank + cash + wallet − card due. Pocket savings are kept aside, not in the total.</T>
      ) : null}
    </Card>
  );
}

function Tile({
  color,
  icon,
  name,
  amount,
  amountColor,
  sub,
  dashed,
  onPress,
}: {
  color: string;
  icon: string;
  name: string;
  amount: string;
  amountColor: string;
  sub: string;
  dashed?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityLabel={`${name} ${amount}`}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 150,
        padding: 12,
        gap: 6,
        borderRadius: 18,
        backgroundColor: withAlpha(color, 0.1),
        borderWidth: 1.5,
        borderColor: withAlpha(color, dashed ? 0.6 : 0.25),
        borderStyle: dashed ? 'dashed' : 'solid',
        transform: [{ scale: pressed ? 0.96 : 1 }],
      })}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View style={{ width: 30, height: 30, borderRadius: 10, backgroundColor: color, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={icon} size={17} color="#fff" />
        </View>
        <T v="label" numberOfLines={1} style={{ flex: 1, fontSize: 14 }}>
          {name}
        </T>
      </View>
      <T v="h2" fit color={amountColor}>
        {amount}
      </T>
      <T v="tiny" numberOfLines={1}>
        {sub}
      </T>
    </Pressable>
  );
}
