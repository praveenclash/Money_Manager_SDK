import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import dayjs from 'dayjs';
import type { SQLiteDatabase } from 'expo-sqlite';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listTxns, type CategoryTotal, type Summary } from '@/db/repo';
import type { TxnView } from '@/db/types';
import { pct, trendPeriods, type Period } from '@/lib/format';
import { managedTxnRoute, TxnRow, useMoney } from './finance';
import { Button, Card, Chip, Icon, Segmented, Sheet, T } from './ui';
import { CategoryWheel, share, wheelColors } from './CategoryWheel';
import { TrendChart } from './charts';
import { PeriodPicker } from './PeriodPicker';

type CategoryType = 'income' | 'expense';
type CategoryData = { cats: CategoryTotal[]; incomeCats: CategoryTotal[]; sum: Summary; prevSum: Summary };
type Mode = 'pie' | 'donut' | 'bars';

export function CategoryStats({ data, period, startDay }: {
  data: CategoryData | null; period: Period; startDay: number;
}) {
  const t = useTheme();
  const { fmt } = useMoney();
  const [type, setType] = useState<CategoryType>('expense');
  const [mode, setMode] = useState<Mode>('pie');
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<CategoryTotal | null>(null);
  const categories = (type === 'expense' ? data?.cats : data?.incomeCats) ?? [];
  const total = data?.sum[type] ?? 0;
  const pick = (item?: CategoryTotal) => item ? setDetail(item) : setExpanded(true);
  return (
    <Card style={{ gap: 12 }}>
      <View style={{ flexDirection: 'row' }}>
        {(['income', 'expense'] as const).map(k => {
          const active = type === k;
          const accent = k === 'expense' ? t.expense : t.dark ? '#74B8FF' : '#1763BA';
          return <Pressable key={k} accessibilityRole="tab" accessibilityState={{ selected: active }}
            onPress={() => { setType(k); setExpanded(false); }}
            style={{ flex: 1, minWidth: 0, gap: 3, paddingHorizontal: 5, paddingBottom: 12,
              borderBottomWidth: 3, borderBottomColor: active ? accent : t.border }}>
            <T v="small" color={active ? accent : t.textMuted} style={{ fontWeight: '700' }}>
              {k === 'expense' ? 'Expenses' : 'Income'}
            </T>
            <T v="title" fit color={active ? t.text : t.textMuted} style={{ fontVariant: ['tabular-nums'] }}>
              {data ? fmt(data.sum[k]) : '—'}
            </T>
            <T v="tiny" fit>{data ? `vs ${fmt(data.prevSum[k])} before` : ' '}</T>
          </Pressable>;
        })}
      </View>
      <Segmented value={mode} onChange={setMode} options={[
        { key: 'pie', label: 'Pie' }, { key: 'donut', label: 'Donut' }, { key: 'bars', label: 'Bars' },
      ]} />
      {!data ? <ActivityIndicator color={t.primary} /> : !categories.length || !total ? (
        <T v="small" style={{ textAlign: 'center', paddingVertical: 20 }}>
          {type === 'expense' ? 'No expenses this period' : 'No income this period'}
        </T>
      ) : <>
        {mode !== 'bars' && <CategoryWheel categories={categories} total={total} donut={mode === 'donut'} onPick={pick} />}
        <View>
          {categories.slice(0, expanded ? categories.length : 7).map((c, i) => {
            const color = i < 7 ? wheelColors[i] : mode === 'bars' ? c.color : '#9AA8BA';
            return <Pressable key={c.category_id ?? 'none'} accessibilityRole="button" onPress={() => pick(c)}
              style={({ pressed }) => ({ borderTopColor: t.border, borderTopWidth: i ? 1 : 0, paddingVertical: 11,
                opacity: pressed ? 0.65 : 1, gap: 8 })}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <View style={{ minWidth: 47, paddingVertical: 4, paddingHorizontal: 4, borderRadius: 6, alignItems: 'center',
                  backgroundColor: i < 7 ? color : '#B3BECE' }}>
                  <T v="tiny" color="#151926" style={{ fontWeight: '800' }}>{share(c.total, total)}</T>
                </View>
                <T v="label" style={{ flex: 1, minWidth: 0 }} numberOfLines={2}>{c.name}</T>
                <T v="label" fit style={{ maxWidth: '42%', fontVariant: ['tabular-nums'] }}>{fmt(c.total)}</T>
                <Icon name="chevron-right" size={16} color={t.textMuted} />
              </View>
              {mode === 'bars' && <View style={{ height: 7, borderRadius: 4, backgroundColor: t.cardAlt }}>
                <View style={{ backgroundColor: color, height: 7, borderRadius: 4, width: `${pct(c.total, total)}%` }} />
              </View>}
            </Pressable>;
          })}
        </View>
        {categories.length > 7 && <Button title={expanded ? 'Show fewer' : `Show all ${categories.length} categories`}
          small variant="secondary" onPress={() => setExpanded(!expanded)} />}
      </>}
      <Sheet visible={!!detail} onClose={() => setDetail(null)} title="Category details">
        {detail && <Detail category={detail} type={type} initial={period} startDay={startDay} close={() => setDetail(null)} />}
      </Sheet>
    </Card>
  );
}

type Breakdown = 'merchant' | 'subcategory';

/** Fetch the selected period with row metadata, and aggregate only this category's trend in SQLite. */
async function categoryHistory(db: SQLiteDatabase, id: string | null, type: CategoryType, period: Period, startDay: number) {
  const periods = trendPeriods(period, 12, startDay);
  const [rows, trend] = await Promise.all([
    listTxns(db, { type, from: period.from, to: period.to, categoryId: id ?? undefined }),
    db.getAllAsync<{ idx: number; amount: number }>(
      `WITH cycles(idx,lo,hi) AS (VALUES ${periods.map(() => '(?,?,?)').join(',')})
       SELECT cycles.idx, SUM(t.amount) amount FROM cycles
       JOIN transactions t ON t.date >= cycles.lo AND t.date < cycles.hi
       LEFT JOIN categories c ON t.category_id=c.id
       LEFT JOIN categories p ON c.parent_id=p.id
       WHERE t.type=? AND COALESCE(p.id,c.id) IS ?
       GROUP BY cycles.idx`,
      [...periods.flatMap((p, i) => [i, p.from, p.to]), type, id],
    ),
  ]);
  return {
    rows: id == null ? rows.filter(r => r.category_name == null) : rows,
    trend: periods.map((p, i) => ({ label: p.start.format('MMM'), expense: trend.find(v => v.idx === i)?.amount ?? 0, income: 0 })),
  };
}

function groupRows(rows: TxnView[], mode: Breakdown, id: string | null) {
  const groups = new Map<string, { label: string; total: number }>();
  const days = new Map<string, { total: number; rows: TxnView[] }>();
  let total = 0;
  for (const row of rows) {
    const name = mode === 'merchant' ? row.merchant?.trim() || 'No name'
      : row.category_id === id ? 'Direct entries' : row.category_name || 'Uncategorised';
    const key = name.toLowerCase();
    const group = groups.get(key) ?? { label: name, total: 0 };
    group.total += row.amount;
    groups.set(key, group);
    const date = dayjs(row.date).format('YYYY-MM-DD');
    const day = days.get(date) ?? { total: 0, rows: [] };
    day.total += row.amount;
    day.rows.push(row);
    days.set(date, day);
    total += row.amount;
  }
  return { total, groups: [...groups.values()].sort((a, b) => b.total - a.total), days: [...days.entries()] };
}

function Detail({ category, type, initial, startDay, close }: {
  category: CategoryTotal; type: CategoryType; initial: Period; startDay: number; close: () => void;
}) {
  const t = useTheme();
  const { fmt } = useMoney();
  const [period, setPeriod] = useState(initial);
  const [breakdown, setBreakdown] = useState<Breakdown>('merchant');
  const [all, setAll] = useState(false);
  const [months, setMonths] = useState(8);
  const [showDays, setShowDays] = useState(7);
  const id = category.category_id;
  const accent = type === 'expense' ? t.expense : t.dark ? '#74B8FF' : '#1763BA';
  const key = [period.from, period.to, type, id, startDay].join('/');
  const query = useDbQuery(async db => {
    try {
      return { key, history: await categoryHistory(db, id, type, period, startDay) };
    } catch {
      return { key, history: null };
    }
  }, [key], null);
  const history = query.data?.key === key ? query.data.history : undefined;
  const { total, groups, days } = useMemo(() => groupRows(history?.rows ?? [], breakdown, id), [history, breakdown, id]);
  const hasSubcategories = !!history?.rows.some(x => x.category_id !== id && x.category_name);
  function open(row: TxnView) {
    close();
    router.push(managedTxnRoute(row) ?? { pathname: '/transaction/[id]', params: { id: row.id } });
  }

  return <>
    <PeriodPicker period={period} onChange={next => { setPeriod(next); setAll(false); setShowDays(7); }} />
    <View style={{ gap: 3 }}>
      <T v="small">{category.name} · {type === 'expense' ? 'Expenses' : 'Income'}</T>
      <T v="largeTitle" fit style={{ fontVariant: ['tabular-nums'] }}>{history ? fmt(total) : '—'}</T>
    </View>
    {history === undefined ? <ActivityIndicator color={t.primary} /> : history === null ? <>
      <T v="small">Could not load this category.</T>
      <Button title="Retry" variant="secondary" onPress={query.reload} />
    </> : <>
      {!!groups.length && <>
        {hasSubcategories && <Segmented value={breakdown} onChange={value => { setBreakdown(value); setAll(false); }}
          options={[{ key: 'merchant', label: 'People & shops' }, { key: 'subcategory', label: 'Subcategories' }]} />}
        <View style={{ gap: 2 }}>
          {groups.slice(0, all ? groups.length : 5).map(g => (
            <View key={g.label} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 9, borderBottomColor: t.border, borderBottomWidth: 1, gap: 10 }}>
              <T style={{ flex: 1 }} numberOfLines={2}>{g.label}</T>
              <T v="small">{share(g.total, total)}</T>
              <T v="label" fit style={{ width: '36%', textAlign: 'right' }}>{fmt(g.total)}</T>
            </View>
          ))}
          {groups.length > 5 && <Button title={all ? 'Show fewer' : 'Show all'} small variant="ghost" onPress={() => setAll(!all)} />}
        </View>
      </>}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <T v="label" style={{ flex: 1 }}>Trend</T>
        {[3, 8, 12].map(n => <Chip key={n} label={`${n}M`} selected={n === months} onPress={() => setMonths(n)} />)}
      </View>
      <TrendChart points={history.trend.slice(-months)} labels={[type === 'expense' ? 'Expenses' : 'Income', '']}
        showIncome={false} lineColor={accent} height={138} />
      <T v="tiny">Monthly totals through {dayjs(period.to - 1).format('D MMM YYYY')}</T>
      <T v="h2">Transactions</T>
      {!days.length && <T v="small">No entries in this period.</T>}
      {days.slice(0, showDays).map(([date, day]) => (
        <View key={date}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: t.border }}>
            <T v="small">{dayjs(date).format('ddd, D MMM YYYY')}</T>
            <T v="label" color={accent} fit style={{ maxWidth: '48%' }}>{fmt(day.total)}</T>
          </View>
          {day.rows.map(row => <TxnRow key={row.id} t={row} onPress={() => open(row)} />)}
        </View>
      ))}
      {days.length > showDays && <Button title="Show more days" variant="secondary" onPress={() => setShowDays(n => n + 7)} />}
    </>}
  </>;
}
