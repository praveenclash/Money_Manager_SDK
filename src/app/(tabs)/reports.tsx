import React, { useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useSettings } from '@/store/settings';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { biggestExpenses, categoryTotals, dailyTotals, paymentModeTotals, summary, topMerchants, weekdayTotals } from '@/db/repo';
import { trendPeriods, change, monthPeriod, paymentModeLabel, pct, periodSlug, shiftPeriod, PAYMENT_MODES } from '@/lib/format';
import { exportMonthlyReportCsv, exportTransactionsCsv } from '@/lib/csv';
import { Button, Card, Chip, ChipRow, GradientHeader, HeaderIconButton, Icon, Screen, SectionTitle, Segmented, T, toast } from '@/components/ui';
import { DeltaPill, StatTile, TxnRow, useMoney } from '@/components/finance';
import { PeriodPicker } from '@/components/PeriodPicker';
import { ActivityReport } from '@/components/ActivityReport';
import { DonutChart, IncomeExpenseBars, RankBars, SpendBars, SpendHeatmap, TrendChart } from '@/components/charts';

const MODE_COLORS: Record<string, string> = { upi: '#7C3AED', card: '#2563EB', netbanking: '#0891B2', cash: '#16A34A', other: '#94A3B8' };
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export default function Reports() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt } = useMoney();
  const startDay = useSettings((s) => s.monthStartDay);
  const [period, setPeriod] = useState(() => monthPeriod(dayjs(), startDay));
  const [trendMonths, setTrendMonths] = useState<6 | 12>(6);
  const [donutType, setDonutType] = useState<'expense' | 'income'>('expense');
  const [dailyView, setDailyView] = useState<'bars' | 'calendar'>('bars');
  const compare = () => router.push({ pathname: '/compare', params: { b: String(period.from), end: String(period.to), kind: period.kind } });

  const { data } = useDbQuery(
    async (db) => {
      const prev = shiftPeriod(period, -1, startDay);
      const periods = trendPeriods(period, trendMonths, startDay);
      const [sum, prevSum, cats, prevCats, incomeCats, days, months, modes, merchants, weekdays, biggest] = await Promise.all([
        summary(db, period.from, period.to),
        summary(db, prev.from, prev.to),
        categoryTotals(db, period.from, period.to, 'expense'),
        categoryTotals(db, prev.from, prev.to, 'expense'),
        categoryTotals(db, period.from, period.to, 'income'),
        dailyTotals(db, period.from, period.to),
        Promise.all(periods.map(p => summary(db, p.from, p.to))),
        paymentModeTotals(db, period.from, period.to),
        topMerchants(db, period.from, period.to, 6),
        weekdayTotals(db, period.from, period.to),
        biggestExpenses(db, period.from, period.to, 5),
      ]);
      const trend = periods.map((p,i) => ({ label: p.start.format('MMM'), income: months[i].income, expense: months[i].expense }));
      return { sum, prevSum, cats, prevCats, incomeCats, days, trend, modes, merchants, weekdays, biggest, prev };
    },
    [period.from, period.to, period.kind, startDay, trendMonths],
    null,
  );

  const income = data?.sum.income ?? 0;
  const expense = data?.sum.expense ?? 0;
  const savingsRate = income > 0 ? ((income - expense) / income) * 100 : null;
  const prevRate = data && data.prevSum.income > 0 ? ((data.prevSum.income - data.prevSum.expense) / data.prevSum.income) * 100 : null;
  const isCurrent = now >= period.from && now < period.to;
  const daysInPeriod = dayjs(period.to).diff(dayjs(period.from), 'day');
  // Calendar heatmap draws one calendar month, so offer it only for month periods.
  const calendarOk = period.kind === 'month' && startDay === 1;
  const elapsed = isCurrent ? dayjs(now).diff(dayjs(period.from), 'day') + 1 : daysInPeriod;
  const avgDay = expense / Math.max(1, elapsed);
  const projected = isCurrent ? avgDay * daysInPeriod : expense;

  // daily
  const dayMap = new Map((data?.days ?? []).map((d) => [d.day, d.expense]));
  const dailyBars = Array.from({ length: daysInPeriod }, (_, i) => dayjs(period.from).add(i, 'day')).map((d) => ({
    label: d.date() % 5 === 1 ? String(d.date()) : '',
    value: dayMap.get(d.format('YYYY-MM-DD')) ?? 0,
  }));

  // category movers vs previous period
  const movers = [...(data?.cats ?? []), ...(data?.prevCats ?? [])
    .filter(c => !data?.cats.some(x => x.category_id === c.category_id))
    .map(c => ({ ...c, total: 0 }))]
    .map((c) => {
      const prev = data?.prevCats.find((p) => p.category_id === c.category_id)?.total ?? 0;
      return { ...c, prev, diff: c.total - prev, change: change(prev, c.total) };
    })
    .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))
    .slice(0, 5);

  const weekdayData = WEEKDAYS.map((w, i) => ({ label: w, value: data?.weekdays.find((x) => Number(x.wd) === i)?.total ?? 0 }));

  const insights = buildInsights({ data, income, expense, savingsRate, avgDay, projected, isCurrent, weekdayData, fmt, elapsed, firstDay: period.start.day() });

  const share = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast(`Export failed: ${(e as Error).message}`, 'error');
    }
  };

  return (
    <Screen padded={false} scrim>
      <GradientHeader
        title="Reports"
        subtitle="Insights & trends"
        right={<HeaderIconButton icon="compare-horizontal" onPress={compare} />}
      >
        <PeriodPicker period={period} onChange={setPeriod} light />
      </GradientHeader>

      <View style={{ padding: 16, gap: 14 }}>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <StatTile label="Income" value={fmt(income)} icon="arrow-down-circle" color={t.income} hint={`vs ${fmt(data?.prevSum.income ?? 0)}`} />
          <StatTile label="Expense" value={fmt(expense)} icon="arrow-up-circle" color={t.expense} hint={`vs ${fmt(data?.prevSum.expense ?? 0)}`} />
        </View>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <StatTile label="Savings rate" value={savingsRate == null ? '—' : `${savingsRate.toFixed(0)}%`} icon="piggy-bank" color={t.primary} hint={prevRate == null ? undefined : `last: ${prevRate.toFixed(0)}%`} />
          <StatTile label={isCurrent ? 'Projected spend' : 'Avg / day'} value={isCurrent ? fmt(projected) : fmt(avgDay)} icon="chart-timeline-variant" color={t.warning} hint={isCurrent ? `${fmt(avgDay)}/day so far` : undefined} />
        </View>

        <Button title="Compare periods" icon="compare-horizontal" variant="gradient" onPress={compare} />

        {insights.length ? (
          <Card style={{ gap: 10 }}>
            <SectionTitle title="Smart insights" />
            {insights.map((i, idx) => (
              <View key={idx} style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start' }}>
                <Icon name={i.icon} size={18} color={i.color ?? t.primary} />
                <T v="muted" style={{ flex: 1, color: t.text }}>
                  {i.text}
                </T>
              </View>
            ))}
          </Card>
        ) : null}

        <Card style={{ gap: 12 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <T v="h2">Trend</T>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <Chip label="6M" selected={trendMonths === 6} onPress={() => setTrendMonths(6)} />
              <Chip label="12M" selected={trendMonths === 12} onPress={() => setTrendMonths(12)} />
            </View>
          </View>
          <TrendChart points={data?.trend ?? []} />
          <T v="tiny" style={{ textAlign: 'center' }}>
            {startDay === 1 ? 'Calendar months' : `Cycles starting on day ${startDay}`} through {dayjs(period.to - 1).format('D MMM YYYY')} · hold to see values
          </T>
        </Card>

        <Card style={{ gap: 12 }}>
          <T v="h2">Income vs expense</T>
          <IncomeExpenseBars points={data?.trend ?? []} />
        </Card>

        <ActivityReport period={period} startDay={startDay} months={trendMonths} />

        <Card style={{ gap: 12 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <T v="h2">By category</T>
          </View>
          <Segmented
            value={donutType}
            onChange={setDonutType}
            options={[
              { key: 'expense', label: 'Expense', color: t.expense },
              { key: 'income', label: 'Income', color: t.income },
            ]}
          />
          <DonutChart
            key={donutType + period.from + ':' + period.to}
            title={donutType === 'expense' ? 'Spent' : 'Earned'}
            data={(donutType === 'expense' ? (data?.cats ?? []) : (data?.incomeCats ?? [])).map((c) => ({ label: c.name, value: c.total, color: c.color, icon: c.icon }))}
            maxLegend={7}
          />
        </Card>

        {movers.length ? (
          <Card style={{ gap: 10 }}>
            <SectionTitle title={`Change vs ${data?.prev.label ?? 'previous period'}`} action="Full compare" onAction={compare} />
            {movers.map((m) => (
              <View key={m.name} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <Icon name={m.icon} color={m.color} size={18} />
                <T v="label" style={{ flex: 1 }} numberOfLines={1}>
                  {m.name}
                </T>
                <T v="small">{fmt(m.prev)} →</T>
                <T v="label">{fmt(m.total)}</T>
                <DeltaPill value={m.change} />
              </View>
            ))}
          </Card>
        ) : null}

        <Card style={{ gap: 12 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <T v="h2">Daily spending</T>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <Chip label="Bars" icon="chart-bar" selected={dailyView === 'bars'} onPress={() => setDailyView('bars')} />
              {calendarOk ? <Chip label="Calendar" icon="calendar-month" selected={dailyView === 'calendar'} onPress={() => setDailyView('calendar')} /> : null}
            </View>
          </View>
          {dailyView === 'bars' || !calendarOk ? <SpendBars data={dailyBars} height={150} /> : <SpendHeatmap days={dayMap} startMs={period.from} />}
        </Card>

        <Card style={{ gap: 12 }}>
          <T v="h2">Spending by weekday</T>
          <SpendBars data={weekdayData} height={130} color={t.transfer} />
        </Card>

        <Card style={{ gap: 12 }}>
          <T v="h2">Payment modes</T>
          <DonutChart
            key={period.from + ':' + period.to}
            title="Paid via"
            data={(data?.modes ?? []).map((m) => ({ label: paymentModeLabel(m.payment_mode), value: m.total, color: MODE_COLORS[m.payment_mode] ?? '#94A3B8', icon: PAYMENT_MODES.find((p) => p.key === m.payment_mode)?.icon }))}
          />
        </Card>

        {data?.merchants.length ? (
          <Card style={{ gap: 12 }}>
            <T v="h2">Top merchants</T>
            <RankBars items={data.merchants.map((m, i) => ({ label: m.merchant, value: m.total, sub: `${m.count}×`, color: ['#F97316', '#7C3AED', '#0EA5E9', '#16A34A', '#DB2777', '#CA8A04'][i % 6] }))} />
          </Card>
        ) : null}

        {data?.biggest.length ? (
          <Card style={{ gap: 2 }}>
            <T v="h2">Biggest expenses</T>
            {data.biggest.map((x) => (
              <TxnRow key={x.id} t={x} onPress={() => router.push({ pathname: '/transaction/[id]', params: { id: x.id } })} />
            ))}
          </Card>
        ) : null}

        <Card style={{ gap: 10 }}>
          <T v="h2">Export</T>
          <ChipRow>
            <Chip label="This period CSV" icon="file-delimited-outline" onPress={() => share(() => exportTransactionsCsv(db, { from: period.from, to: period.to }, periodSlug(period)))} />
            <Chip label="12-month summary CSV" icon="table-large" onPress={() => share(() => exportMonthlyReportCsv(db, 12, period, startDay))} />
            <Chip label="More options" icon="database-export-outline" onPress={() => router.push('/data')} />
          </ChipRow>
        </Card>
      </View>
    </Screen>
  );
}

type Insight = { icon: string; text: string; color?: string };

function buildInsights(p: {
  data: { cats: { name: string; total: number }[]; prevSum: { expense: number }; merchants: { merchant: string; count: number; total: number }[] } | null;
  income: number;
  expense: number;
  savingsRate: number | null;
  avgDay: number;
  projected: number;
  isCurrent: boolean;
  weekdayData: { label: string; value: number }[];
  elapsed: number;
  firstDay: number;
  fmt: (n: number) => string;
}): Insight[] {
  const out: Insight[] = [];
  if (!p.data || p.expense === 0) return out;
  const top = p.data.cats[0];
  if (top) out.push({ icon: 'trophy-outline', text: `${top.name} is your biggest spend: ${p.fmt(top.total)} (${pct(top.total, p.expense).toFixed(0)}% of expenses).` });
  const ch = change(p.data.prevSum.expense, p.expense);
  if (ch != null && Math.abs(ch) >= 5)
    out.push({
      icon: ch > 0 ? 'trending-up' : 'trending-down',
      color: ch > 0 ? '#E11D48' : '#16A34A',
      text: `Spending is ${Math.abs(ch).toFixed(0)}% ${ch > 0 ? 'higher' : 'lower'} than the previous period${p.isCurrent ? ' so far' : ''}.`,
    });
  if (p.isCurrent && p.income > 0 && p.projected > p.income)
    out.push({ icon: 'alert-outline', color: '#D97706', text: `At ${p.fmt(p.avgDay)}/day you may spend ${p.fmt(p.projected)} — more than this month's income.` });
  if (p.savingsRate != null) out.push({ icon: 'piggy-bank-outline', text: p.savingsRate < 0
    ? `Expenses exceeded income by ${p.fmt(p.expense - p.income)}.`
    : `You saved ${p.savingsRate.toFixed(0)}% of income.` });
  const wk = p.weekdayData;
  let weekendDays = Math.floor(p.elapsed / 7) * 2;
  for (let i = 0; i < p.elapsed % 7; i++) if ([0, 6].includes((p.firstDay + i) % 7)) weekendDays++;
  const weekend = weekendDays ? (wk[0].value + wk[6].value) / weekendDays : 0;
  const weekday = p.elapsed > weekendDays ? wk.slice(1, 6).reduce((s, d) => s + d.value, 0) / (p.elapsed - weekendDays) : 0;
  if (weekday > 0 && weekend > weekday * 1.5) out.push({ icon: 'party-popper', text: `Weekend days cost ${(weekend / weekday).toFixed(1)}× a normal weekday.` });
  const freq = p.data.merchants.slice().sort((a, b) => b.count - a.count)[0];
  if (freq && freq.count >= 4) out.push({ icon: 'repeat', text: `${freq.count} payments to ${freq.merchant} this period, ${p.fmt(freq.total)} total.` });
  return out;
}
