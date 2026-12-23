import React, { useState } from 'react';
import { Alert, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { deleteRecurring, listAccounts, listCategories, listRecurring } from '@/db/repo';
import type { Frequency, Recurring } from '@/db/types';
import { FREQUENCIES, markRecurringPaid, saveBill, skipRecurring } from '@/lib/recurring';
import { cancelNotification } from '@/lib/notify';
import { Button, Card, Chip, ChipRow, EmptyState, IconCircle, Input, Screen, Segmented, Sheet, SwitchRow, T, toast } from '@/components/ui';
import { CategoryGrid, DateTimeField, useMoney } from '@/components/finance';

type Draft = {
  id?: string;
  title: string;
  amount: string;
  type: 'expense' | 'income';
  category_id: string | null;
  account_id: string | null;
  frequency: Frequency;
  next_date: number;
  remind_days_before: number;
  auto_add: boolean;
  active: boolean;
  notification_id: string | null;
};

export default function Bills() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt } = useMoney();
  const [draft, setDraft] = useState<Draft | null>(null);
  const { data } = useDbQuery(
    async (db) => {
      const [bills, cats, accs] = await Promise.all([listRecurring(db), listCategories(db), listAccounts(db)]);
      return { bills, cats, accs };
    },
    [],
    null,
  );

  const monthlyTotal = (data?.bills ?? [])
    .filter((b) => b.active && b.type === 'expense')
    .reduce((s, b) => s + b.amount * ({ daily: 30, weekly: 4.33, monthly: 1, yearly: 1 / 12 } as const)[b.frequency], 0);

  const open = (b?: Recurring) =>
    setDraft(
      b
        ? { ...b, amount: String(b.amount), auto_add: !!b.auto_add, active: !!b.active }
        : {
            title: '',
            amount: '',
            type: 'expense',
            category_id: data?.cats.find((c) => c.name === 'Bills & Utilities')?.id ?? null,
            account_id: data?.accs[0]?.id ?? null,
            frequency: 'monthly',
            next_date: dayjs().add(1, 'month').startOf('day').hour(9).valueOf(),
            remind_days_before: 1,
            auto_add: false,
            active: true,
            notification_id: null,
          },
    );

  const save = async () => {
    if (!draft) return;
    const amount = parseFloat(draft.amount.replace(/,/g, ''));
    if (!draft.title.trim() || !amount) return toast('Title and amount needed', 'error');
    await saveBill(db, { ...draft, amount, auto_add: draft.auto_add ? 1 : 0, active: draft.active ? 1 : 0 });
    setDraft(null);
    toast('Bill saved · reminder scheduled');
  };

  return (
    <Screen>
      <Card style={{ gap: 4 }}>
        <T v="small">Committed every month</T>
        <T v="title">{fmt(monthlyTotal)}</T>
        <T v="small">{data?.bills.filter((b) => b.active).length ?? 0} active bills & subscriptions</T>
      </Card>

      {data?.bills.length === 0 ? (
        <EmptyState icon="calendar-clock" title="No bills yet" subtitle="Rent, EB, Netflix, EMI… get a reminder before each due date. UPI AutoPay SMS can create these for you." />
      ) : null}

      {data?.bills.map((b) => {
        const overdue = b.active && b.next_date < now;
        const days = dayjs(b.next_date).startOf('day').diff(dayjs().startOf('day'), 'day');
        return (
          <Card key={b.id} style={{ gap: 10, opacity: b.active ? 1 : 0.55 }} onPress={() => open(b)}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <IconCircle icon={b.category_icon ?? 'calendar-clock'} color={b.category_color ?? t.primary} />
              <View style={{ flex: 1 }}>
                <T v="label">{b.title}</T>
                <T v="small" color={overdue ? t.danger : undefined}>
                  {FREQUENCIES.find((f) => f.key === b.frequency)?.label} · {overdue ? 'overdue since' : 'next'} {dayjs(b.next_date).format('D MMM YYYY')}
                  {!overdue && b.active ? ` (${days === 0 ? 'today' : `in ${days}d`})` : ''}
                  {b.auto_add ? ' · auto-add' : ''}
                </T>
              </View>
              <T v="h2" color={b.type === 'income' ? t.income : t.text}>
                {fmt(b.amount)}
              </T>
            </View>
            {b.active ? (
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Button
                  title="Mark paid"
                  icon="check"
                  small
                  style={{ flex: 1 }}
                  onPress={async () => {
                    await markRecurringPaid(db, b);
                    toast(`${b.title} paid · next ${dayjs(b.next_date).add(1, b.frequency === 'daily' ? 'day' : b.frequency === 'weekly' ? 'week' : b.frequency === 'yearly' ? 'year' : 'month').format('D MMM')}`);
                  }}
                />
                <Button title="Skip" small variant="secondary" style={{ flex: 1 }} onPress={() => skipRecurring(db, b)} />
              </View>
            ) : null}
          </Card>
        );
      })}

      <Button title="Add bill / subscription" icon="plus" variant="gradient" onPress={() => open()} />

      <Sheet visible={!!draft} onClose={() => setDraft(null)} title={draft?.id ? 'Edit bill' : 'New bill'}>
        {draft && data ? (
          <>
            <Segmented
              value={draft.type}
              onChange={(v) => setDraft({ ...draft, type: v, category_id: null })}
              options={[
                { key: 'expense', label: 'Bill / expense', color: t.expense },
                { key: 'income', label: 'Income (salary…)', color: t.income },
              ]}
            />
            <Input label="Title" value={draft.title} onChangeText={(v) => setDraft({ ...draft, title: v })} placeholder="Rent, EB bill, Netflix" />
            <Input label="Amount" value={draft.amount} onChangeText={(v) => setDraft({ ...draft, amount: v })} keyboardType="decimal-pad" />
            <T v="small">Repeats</T>
            <ChipRow>
              {FREQUENCIES.map((f) => (
                <Chip key={f.key} label={f.label} selected={draft.frequency === f.key} onPress={() => setDraft({ ...draft, frequency: f.key })} />
              ))}
            </ChipRow>
            <T v="small">Next due</T>
            <DateTimeField value={draft.next_date} onChange={(v) => setDraft({ ...draft, next_date: v })} />
            <T v="small">Remind me</T>
            <ChipRow>
              {[0, 1, 2, 3, 5, 7].map((d) => (
                <Chip key={d} label={d === 0 ? 'On the day' : `${d} day${d > 1 ? 's' : ''} before`} selected={draft.remind_days_before === d} onPress={() => setDraft({ ...draft, remind_days_before: d })} />
              ))}
            </ChipRow>
            <T v="small">Category</T>
            <CategoryGrid categories={data.cats.filter((c) => c.type === draft.type)} value={draft.category_id} onChange={(id) => setDraft({ ...draft, category_id: id })} />
            <T v="small">Account</T>
            <ChipRow>
              {data.accs.map((a) => (
                <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={draft.account_id === a.id} onPress={() => setDraft({ ...draft, account_id: a.id })} />
              ))}
            </ChipRow>
            <SwitchRow icon="robot-outline" title="Add transaction automatically on due date" subtitle="Turn off if bank SMS already records it" value={draft.auto_add} onChange={(v) => setDraft({ ...draft, auto_add: v })} />
            <SwitchRow icon="power" title="Active" value={draft.active} onChange={(v) => setDraft({ ...draft, active: v })} />
            <Button title="Save" variant="gradient" onPress={save} />
            {draft.id ? (
              <Button
                title="Delete"
                variant="danger"
                onPress={() =>
                  Alert.alert('Delete bill?', '', [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete',
                      style: 'destructive',
                      onPress: async () => {
                        await cancelNotification(draft.notification_id);
                        await deleteRecurring(db, draft.id!);
                        setDraft(null);
                      },
                    },
                  ])
                }
              />
            ) : null}
          </>
        ) : null}
      </Sheet>
    </Screen>
  );
}
