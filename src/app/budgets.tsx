import React, { useState } from 'react';
import { Alert, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useSettings } from '@/store/settings';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { categoryTotals, deleteBudget, listBudgets, listCategories, saveBudget } from '@/db/repo';
import type { BudgetView } from '@/db/types';
import { spendingDaysLeft, monthPeriod, shiftPeriod } from '@/lib/format';
import { Button, Card, EmptyState, IconCircle, Input, ProgressBar, Screen, SectionTitle, Sheet, T, toast } from '@/components/ui';
import { CategoryGrid, MonthSwitcher, useMoney } from '@/components/finance';

export default function Budgets() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt } = useMoney();
  const startDay = useSettings((s) => s.monthStartDay);
  const [period, setPeriod] = useState(() => monthPeriod(dayjs(), startDay));
  const [editing, setEditing] = useState<{ categoryId: string | null; amount: string } | null>(null);

  const { data } = useDbQuery(
    async (db) => {
      const prev = shiftPeriod(period, -1, startDay);
      const [budgets, cats, prevCats] = await Promise.all([listBudgets(db, period.from, period.to), listCategories(db, 'expense'), categoryTotals(db, prev.from, prev.to)]);
      return { budgets, cats, prevCats };
    },
    [period.from],
    null,
  );

  const overall = data?.budgets.find((b) => b.category_id == null);
  const catBudgets = data?.budgets.filter((b) => b.category_id != null) ?? [];
  const isCurrent = now >= period.from && now < period.to;
  const daysLeft = spendingDaysLeft(period.to, now);
  const totalCat = catBudgets.reduce((s, b) => s + b.amount, 0);

  const suggestion = editing?.categoryId ? data?.prevCats.find((c) => c.category_id === editing.categoryId)?.total : data?.prevCats.reduce((s, c) => s + c.total, 0);

  const save = async () => {
    if (!editing) return;
    const v = parseFloat(editing.amount.replace(/,/g, ''));
    if (!v || v <= 0) return toast('Enter an amount', 'error');
    await saveBudget(db, editing.categoryId, v);
    setEditing(null);
    toast('Budget saved');
  };

  const renderBudget = (b: BudgetView) => {
    const ratio = b.spent / Math.max(1, b.amount);
    const left = b.amount - b.spent;
    return (
      <Card
        key={b.id}
        style={{ gap: 8 }}
        onPress={() => setEditing({ categoryId: b.category_id, amount: String(b.amount) })}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <IconCircle icon={b.category_icon ?? 'target'} color={b.category_color ?? t.primary} size={38} />
          <View style={{ flex: 1 }}>
            <T v="label">{b.category_name ?? 'Overall monthly budget'}</T>
            <T v="small">
              {fmt(b.spent)} of {fmt(b.amount)}
            </T>
          </View>
          <View style={{ alignItems: 'flex-end' }}>
            <T v="label" color={left < 0 ? t.danger : t.income}>
              {left < 0 ? `${fmt(-left)} over` : `${fmt(left)} left`}
            </T>
            {isCurrent && left > 0 ? <T v="tiny">{fmt(left / daysLeft)}/day including today</T> : null}
          </View>
        </View>
        <ProgressBar value={ratio} height={9} />
      </Card>
    );
  };

  return (
    <Screen>
      <MonthSwitcher period={period} onPrev={() => setPeriod(shiftPeriod(period, -1, startDay))} onNext={() => setPeriod(shiftPeriod(period, 1, startDay))} />

      {overall ? (
        renderBudget(overall)
      ) : (
        <Card onPress={() => setEditing({ categoryId: null, amount: '' })} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <IconCircle icon="target" color={t.primary} />
          <View style={{ flex: 1 }}>
            <T v="label">Set overall monthly budget</T>
            <T v="small">One limit for all expenses</T>
          </View>
        </Card>
      )}

      <SectionTitle title="Category budgets" action="+ Add" onAction={() => setEditing({ categoryId: data?.cats[0]?.id ?? null, amount: '' })} />
      {catBudgets.length ? (
        <T v="small">
          Category budgets total {fmt(totalCat)}
          {overall ? ` · ${fmt(Math.max(0, overall.amount - totalCat))} unallocated` : ''}
        </T>
      ) : null}
      {catBudgets.map((b) => (
        renderBudget(b)
      ))}
      {data && catBudgets.length === 0 ? (
        <EmptyState icon="chart-donut" title="No category budgets" subtitle="Limit Food, Shopping or anything that leaks money. Alerts come at 80% and 100%." />
      ) : null}

      <Sheet visible={!!editing} onClose={() => setEditing(null)} title={editing?.categoryId === null ? 'Overall budget' : 'Category budget'}>
        {editing && editing.categoryId !== null ? (
          <CategoryGrid categories={data?.cats ?? []} value={editing.categoryId} onChange={(id) => setEditing({ ...editing, categoryId: id })} />
        ) : null}
        <Input label="Monthly limit" keyboardType="decimal-pad" value={editing?.amount ?? ''} onChangeText={(v) => editing && setEditing({ ...editing, amount: v })} placeholder="e.g. 5000" autoFocus />
        {suggestion ? (
          <Button title={`Use last month: ${fmt(Math.ceil(suggestion / 100) * 100)}`} variant="ghost" small onPress={() => editing && setEditing({ ...editing, amount: String(Math.ceil(suggestion / 100) * 100) })} />
        ) : null}
        <Button title="Save budget" variant="gradient" onPress={save} />
        {editing && data?.budgets.some((b) => b.category_id === editing.categoryId) ? (
          <Button
            title="Remove budget"
            variant="danger"
            onPress={() =>
              Alert.alert('Remove budget?', '', [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Remove',
                  style: 'destructive',
                  onPress: async () => {
                    const b = data.budgets.find((x) => x.category_id === editing.categoryId);
                    if (b) await deleteBudget(db, b.id);
                    setEditing(null);
                  },
                },
              ])
            }
          />
        ) : null}
      </Sheet>
    </Screen>
  );
}
