import React from 'react';
import { Alert, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listAccounts } from '@/db/repo';
import { deleteSplit, listSplits, type FriendSplit } from '@/db/extra';
import { Button, Card, EmptyState, Icon, ProgressBar, Screen, T, toast } from '@/components/ui';
import { useMoney } from '@/components/finance';
import { LoanHeader } from '@/components/LoanHeader';

/**
 * Purchases split with friends (like GPay split): you paid the full amount (on the card it is all card debt), only
 * your share is your spending, and each friend's share is money to collect in Money reminders.
 */
export default function Splits() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const { data } = useDbQuery(
    async (db) => {
      const [splits, accs] = await Promise.all([listSplits(db), listAccounts(db)]);
      return { splits, card: accs.find((a) => a.type === 'card')?.id ?? null };
    },
    [],
    { splits: [] as FriendSplit[], card: null as string | null },
  );
  const owed = (s: FriendSplit) => s.friends.reduce((n, f) => n + Math.max(0, f.amount - f.returned), 0);
  const total = data.splits.reduce((n, s) => n + owed(s), 0);
  const people = new Set(data.splits.flatMap((s) => s.friends.filter((f) => f.returned < f.amount).map((f) => f.person.toLowerCase()))).size;

  const remove = (s: FriendSplit) =>
    Alert.alert('Delete this split?', 'The purchase and every friend’s share are removed (balances go back).', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => deleteSplit(db, s.id).then(() => toast('Split deleted'), (e: Error) => toast(e.message, 'error')) },
    ]);

  return (
    <Screen>
      <LoanHeader page="splits" amount={total} summary={people ? `${people} friend${people === 1 ? '' : 's'} to collect from` : 'Nobody owes you for a split'} />
      <Button
        title={data.card ? 'Split a card purchase' : 'Add a card first to split'}
        icon="account-multiple-plus-outline"
        variant="gradient"
        disabled={!data.card}
        onPress={() => data.card && router.push({ pathname: '/transaction/new', params: { type: 'expense', fromCard: data.card, split: '1' } })}
      />
      <T v="tiny" style={{ textAlign: 'center' }}>
        You paid the full bill, so the card owes all of it. Only your share counts as your spending; your friends&apos; shares are collected in Money reminders.
      </T>

      {data.splits.length === 0 ? <EmptyState icon="account-group-outline" title="No splits yet" subtitle="Split a card purchase with friends from the purchase form." /> : null}

      {data.splits.map((s) => {
        const due = owed(s);
        const back = s.friends.reduce((n, f) => n + Math.min(f.amount, f.returned), 0);
        const shared = s.total - s.own.amount;
        return (
          <Card key={s.id} style={{ gap: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="label" numberOfLines={1}>
                  {s.own.merchant || s.own.note || 'Split purchase'}
                </T>
                <T v="small" numberOfLines={1}>
                  {[dayjs(s.own.date).format('D MMM YYYY'), s.own.account_name, s.own.card_user_name].filter(Boolean).join(' · ')}
                </T>
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <T v="h2">{fmt(s.total)}</T>
                <T v="tiny">your share {fmt(s.own.amount)}</T>
              </View>
            </View>
            <ProgressBar value={shared > 0 ? back / shared : 1} color={due > 0 ? t.primary : t.income} />
            {s.friends.map((f) => {
              const paid = f.returned >= f.amount;
              return (
                <Pressable key={f.id} onPress={() => router.push('/lent')} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }} accessibilityLabel={`${f.person} share`}>
                  <Icon name={paid ? 'check-circle' : 'account-clock-outline'} size={18} color={paid ? t.income : t.warning} />
                  <T v="small" style={{ flex: 1 }} numberOfLines={1}>
                    {f.person}
                  </T>
                  <T v="small" color={paid ? t.income : t.text}>
                    {paid ? `Paid ${fmt(f.amount)}` : `${fmt(f.amount - f.returned)} due`}
                  </T>
                  <Icon name="chevron-right" size={16} color={t.textMuted} />
                </Pressable>
              );
            })}
            <T v="tiny">{due > 0 ? `${fmt(due)} still to collect · tap a friend to mark it received` : 'Everyone paid back ✓'}</T>
            <Button title="Delete split" icon="delete-outline" small variant="danger" onPress={() => remove(s)} />
          </Card>
        );
      })}
    </Screen>
  );
}
