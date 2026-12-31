import React, { useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listAccounts } from '@/db/repo';
import { deleteBorrow, listBorrows, repayBorrow, undoBorrowPayment, type Borrow } from '@/db/extra';
import type { AccountWithBalance } from '@/db/types';
import { evalAmount } from '@/lib/calc';
import { Button, Card, Chip, ChipRow, EmptyState, Icon, Input, ProgressBar, Screen, Sheet, T, toast } from '@/components/ui';
import { DateTimeField, useMoney } from '@/components/finance';
import { LoanHeader } from '@/components/LoanHeader';

// clock for the repayment date (read in handlers, not during a pure calculation)
const nowMs = () => Date.now();

type Repay = { loan: Borrow; amount: string; account: string | null; date: number };

/**
 * Money you borrowed (from a friend, family): what is left to repay, each repayment, and the account it moved.
 * Borrowing adds the money to the account you picked; a repayment takes it out. Not income or spending.
 */
export default function BorrowScreen() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const [repay, setRepay] = useState<Repay | null>(null);
  const [busy, setBusy] = useState(false);

  const { data } = useDbQuery(
    async (db) => {
      const [loans, accs] = await Promise.all([listBorrows(db), listAccounts(db)]);
      return { loans, accs: accs.filter((a) => a.type !== 'card') };
    },
    [],
    { loans: [] as Borrow[], accs: [] as AccountWithBalance[] },
  );
  const open = data.loans.filter((l) => l.returned < l.amount);
  const left = open.reduce((n, l) => n + (l.amount - l.returned), 0);
  const accName = (id: string | null) => (id ? (data.accs.find((a) => a.id === id)?.name ?? 'Account') : null);

  const fail = (e: unknown) => toast((e as Error).message, 'error');

  const saveRepay = async () => {
    if (!repay) return;
    const amount = evalAmount(repay.amount) ?? 0;
    if (!(amount > 0)) return toast('Enter the amount repaid', 'error');
    setBusy(true);
    try {
      await repayBorrow(db, repay.loan.id, amount, repay.account, repay.date);
      toast(`Repaid ${fmt(amount)} to ${repay.loan.person}`);
      setRepay(null);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = (l: Borrow) =>
    Alert.alert(`Delete loan from ${l.person}?`, 'The borrowed money and its repayments are taken off your accounts too.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => deleteBorrow(db, l.id).then(() => toast('Deleted'), fail) },
    ]);

  const undo = (l: Borrow, p: Borrow['payments'][number]) =>
    Alert.alert('Undo this repayment?', `${fmt(p.amount)} on ${dayjs(p.date).format('D MMM YYYY')} goes back as still to repay.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Undo', style: 'destructive', onPress: () => undoBorrowPayment(db, p.id).then(() => toast('Repayment removed'), fail) },
    ]);

  return (
    <Screen>
      <LoanHeader page="borrow" amount={left} summary={open.length ? `${open.length} loan${open.length === 1 ? '' : 's'} to repay` : 'Nothing to repay'} />
      <Button title="I borrowed money" icon="plus" variant="gradient" onPress={() => router.push({ pathname: '/transaction/new', params: { type: 'income', loan: 'borrow' } })} />
      <T v="tiny" style={{ textAlign: 'center' }}>
        Borrowed money goes into the account you pick and leaves it when you repay. Reports don&apos;t count it as income or spending.
      </T>

      {data.loans.length === 0 ? <EmptyState icon="hand-coin-outline" title="No loans" subtitle="Money you borrow from someone shows here until it is repaid." /> : null}

      {data.loans.map((l) => {
        const done = l.returned >= l.amount;
        return (
          <Card key={l.id} style={{ gap: 10, opacity: done ? 0.75 : 1 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="label" numberOfLines={1}>
                  {l.person}
                </T>
                <T v="small" numberOfLines={1}>
                  {[`Borrowed ${dayjs(l.date).format('D MMM YYYY')}`, accName(l.account_id) ? `into ${accName(l.account_id)}` : 'not in an account', l.note].filter(Boolean).join(' · ')}
                </T>
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <T v="h2" color={done ? t.income : t.text}>
                  {fmt(done ? l.amount : l.amount - l.returned)}
                </T>
                <T v="tiny">{done ? 'Repaid ✓' : `left of ${fmt(l.amount)}`}</T>
              </View>
            </View>
            <ProgressBar value={l.amount ? l.returned / l.amount : 0} color={done ? t.income : t.primary} />
            {l.remind_at && !done ? <T v="tiny">🔔 Reminder {dayjs(l.remind_at).format('ddd, D MMM · h:mm A')}</T> : null}
            {l.payments.map((p) => (
              <View key={p.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Icon name="arrow-top-right" size={16} color={t.expense} />
                <T v="small" style={{ flex: 1 }}>
                  Repaid {fmt(p.amount)} · {dayjs(p.date).format('D MMM YYYY')}
                  {accName(p.account_id) ? ` · from ${accName(p.account_id)}` : ''}
                </T>
                <Pressable accessibilityLabel="Undo repayment" hitSlop={8} onPress={() => undo(l, p)}>
                  <Icon name="undo-variant" size={18} color={t.textMuted} />
                </Pressable>
              </View>
            ))}
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {!done ? (
                <Button
                  title="Repay"
                  icon="cash-minus"
                  small
                  style={{ flex: 1 }}
                  onPress={() => setRepay({ loan: l, amount: String(Math.round((l.amount - l.returned) * 100) / 100), account: data.accs.some((a) => a.id === l.account_id) ? l.account_id : null, date: nowMs() })}
                />
              ) : null}
              <Button title="Delete" icon="delete-outline" small variant="danger" style={{ flex: 1 }} onPress={() => remove(l)} />
            </View>
          </Card>
        );
      })}

      <Sheet visible={!!repay} onClose={() => setRepay(null)} title={repay ? `Repay ${repay.loan.person}` : undefined}>
        {repay ? (
          <>
            <Input label="Amount repaid" value={repay.amount} onChangeText={(v) => setRepay({ ...repay, amount: v })} keyboardType="decimal-pad" />
            <T v="small">Paid from</T>
            <ChipRow>
              <Chip label="Not from an account" selected={!repay.account} onPress={() => setRepay({ ...repay, account: null })} />
              {data.accs.map((a) => (
                <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={repay.account === a.id} onPress={() => setRepay({ ...repay, account: a.id })} />
              ))}
            </ChipRow>
            <DateTimeField label="Repaid on" value={repay.date} onChange={(v) => setRepay({ ...repay, date: Math.min(v, nowMs()) })} />
            <Button title="Save repayment" icon="check" variant="gradient" loading={busy} onPress={saveRepay} />
          </>
        ) : null}
      </Sheet>
    </Screen>
  );
}
