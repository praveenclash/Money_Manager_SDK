import React, { useState } from 'react';
import { View } from 'react-native';
import { Text } from '@/components/AppText';
import { useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { LineChart } from 'react-native-gifted-charts';
import dayjs from 'dayjs';
import { useTheme, withAlpha } from '@/theme';
import { useSettings } from '@/store/settings';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { categoryTotals, dailyTotals, summary } from '@/db/repo';
import { change, lastYearPeriod, monthPeriod, periodDays, rangePeriod, shiftPeriod, type Period } from '@/lib/format';
import { exportCompareCsv } from '@/lib/csv';
import { activityFields, activityTotals } from '@/lib/activityReport';
import { Button, Card, Chip, ChipRow, Icon, Screen, SectionTitle, T, toast, useLayoutWidth } from '@/components/ui';
import { DeltaPill, useMoney } from '@/components/finance';
import { PeriodPicker } from '@/components/PeriodPicker';
import { Legend } from '@/components/charts';

export default function Compare() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt, compact } = useMoney();
  const [width, onChartLayout] = useLayoutWidth();
  const startDay = useSettings((s) => s.monthStartDay);
  const params = useLocalSearchParams<{ b?: string; end?: string; kind?: string }>();
  const [b, setB] = useState<Period>(() => params.kind === 'range' && Number(params.end) > Number(params.b)
    ? rangePeriod(Number(params.b), Number(params.end) - 1)
    : monthPeriod(params.b ? dayjs(Number(params.b)) : dayjs(), startDay));
  const [a, setA] = useState<Period>(() => shiftPeriod(b, -1, startDay));

  const colorA = t.dark ? '#94A3B8' : '#64748B';
  const colorB = t.primary;

  const { data } = useDbQuery(
    async (db) => {
      const [sa, sb, ca, cb, da, dbb, activity] = await Promise.all([
        summary(db, a.from, a.to),
        summary(db, b.from, b.to),
        categoryTotals(db, a.from, a.to),
        categoryTotals(db, b.from, b.to),
        dailyTotals(db, a.from, a.to),
        dailyTotals(db, b.from, b.to),
        activityTotals(db, [a, b]),
      ]);
      return { sa, sb, ca, cb, da, db: dbb, activity };
    },
    [a.from, a.to, b.from, b.to],
    null,
  );

  // cumulative spend by day-of-period → "pace" lines
  const cumulative = (p: Period, rows: { day: string; expense: number }[]) => {
    const m = new Map(rows.map((r) => [r.day, r.expense]));
    const n = periodDays(p);
    const lastDay = now < p.to ? dayjs(now).diff(dayjs(p.from), 'day') + 1 : n;
    let run = 0;
    return Array.from({ length: n }, (_, i) => {
      run += m.get(dayjs(p.from).add(i, 'day').format('YYYY-MM-DD')) ?? 0;
      return i < lastDay ? run : null;
    });
  };
  const paceA = data ? cumulative(a, data.da) : [];
  const paceB = data ? cumulative(b, data.db) : [];
  const len = Math.max(paceA.length, paceB.length, 1);
  const chartW = Math.max(0, width - 44 - 4);
  const maxPace = Math.max(1, ...paceA.map((v) => v ?? 0), ...paceB.map((v) => v ?? 0));
  const labelEvery = Math.max(1, Math.ceil(len / 7));
  const toPts = (arr: (number | null)[]) =>
    Array.from({ length: len }, (_, i) => ({ value: arr[i] ?? 0, label: i % labelEvery === 0 ? String(i + 1) : '', hideDataPoint: true })).filter((_, i) => arr[i] != null);

  const names = Array.from(new Set([...(data?.cb ?? []).map((c) => c.name), ...(data?.ca ?? []).map((c) => c.name)]));
  const rows = names
    .map((n) => {
      const x = data?.ca.find((c) => c.name === n);
      const y = data?.cb.find((c) => c.name === n);
      return { name: n, icon: (y ?? x)!.icon, color: (y ?? x)!.color, a: x?.total ?? 0, b: y?.total ?? 0 };
    })
    .sort((p, q) => Math.max(q.a, q.b) - Math.max(p.a, p.b));
  const maxCat = Math.max(1, ...rows.flatMap((r) => [r.a, r.b]));

  // Days that have actually passed (a running month counts only up to today).
  const elapsed = (p: Period) => Math.max(1, Math.min(periodDays(p), Math.floor((now - p.from) / 86_400_000) + 1));
  const daysA = periodDays(a);
  const daysB = periodDays(b);
  const movements = data ? activityFields.map(([key, label]) => ({ label, a: data.activity[0][key], b: data.activity[1][key] }))
    .filter(row => row.a || row.b) : [];

  const kpis = data
    ? [
        { label: 'Income', a: data.sa.income, b: data.sb.income, good: true },
        { label: 'Expense', a: data.sa.expense, b: data.sb.expense, good: false },
        { label: 'Savings', a: data.sa.income - data.sa.expense, b: data.sb.income - data.sb.expense, good: true },
        { label: 'Avg spend / day', a: data.sa.expense / elapsed(a), b: data.sb.expense / elapsed(b), good: false },
        { label: 'Transactions', a: data.sa.count, b: data.sb.count, good: false, count: true },
      ]
    : [];

  return (
    <Screen>
      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <View style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: colorA }} />
          <T v="label">Period A</T>
          <T v="tiny">
            {daysA} day{daysA > 1 ? 's' : ''}
          </T>
        </View>
        <PeriodPicker period={a} onChange={setA} title="Period A" />
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <View style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: colorB }} />
          <T v="label">Period B</T>
          <T v="tiny">
            {daysB} day{daysB > 1 ? 's' : ''}
          </T>
        </View>
        <PeriodPicker period={b} onChange={setB} title="Period B" />
        <T v="tiny">Tap a period to pick any month or a custom date range.</T>
        <ChipRow>
          <Chip label="A = period before B" icon="arrow-left" onPress={() => setA(shiftPeriod(b, -1, startDay))} />
          <Chip label="A = same time last year" icon="calendar-refresh" onPress={() => setA(lastYearPeriod(b, startDay))} />
          <Chip
            label="Swap"
            icon="swap-vertical"
            onPress={() => {
              setA(b);
              setB(a);
            }}
          />
        </ChipRow>
        {daysA !== daysB ? (
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', backgroundColor: withAlpha(t.warning, 0.12), borderRadius: 10, padding: 10 }}>
            <Icon name="information-outline" size={16} color={t.warning} />
            <T v="small" style={{ flex: 1 }}>
              Periods have different lengths ({daysA} vs {daysB} days). Check “Avg spend / day” for a fair comparison.
            </T>
          </View>
        ) : null}
      </Card>

      <Card style={{ gap: 4 }}>
        <View style={{ flexDirection: 'row', paddingBottom: 6 }}>
          <T v="small" style={{ flex: 1.2 }}>
            {' '}
          </T>
          <T v="small" style={{ flex: 1, textAlign: 'right', color: colorA, fontWeight: '700' }}>
            {a.short}
          </T>
          <T v="small" style={{ flex: 1, textAlign: 'right', color: colorB, fontWeight: '700' }}>
            {b.short}
          </T>
          <View style={{ width: 62 }} />
        </View>
        {kpis.map((k) => (
          <View key={k.label} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 8, borderTopWidth: 1, borderTopColor: t.border }}>
            <T v="label" style={{ flex: 1.2, fontSize: 14 }} numberOfLines={2}>
              {k.label}
            </T>
            <T v="muted" fit style={{ flex: 1, textAlign: 'right' }}>
              {k.count ? k.a : compact(k.a)}
            </T>
            <T v="label" fit style={{ flex: 1, textAlign: 'right' }}>
              {k.count ? k.b : compact(k.b)}
            </T>
            <View style={{ width: 62, alignItems: 'flex-end' }}>
              <DeltaPill value={change(Math.abs(k.a), Math.abs(k.b))} goodWhenUp={k.good} />
            </View>
          </View>
        ))}
        {movements.length ? <T v="tiny">Activity details · last column shows B − A. Amounts can overlap.</T> : null}
        {movements.map(row => (
          <View key={row.label} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 6 }}>
            <T v="small" style={{ flex: 1.2 }}>{row.label}</T>
            <T v="muted" fit style={{ flex: 1, textAlign: 'right' }}>{compact(row.a)}</T>
            <T v="label" fit style={{ flex: 1, textAlign: 'right' }}>{compact(row.b)}</T>
            <T v="tiny" fit style={{ width: 62, textAlign: 'right' }}>{compact(row.b - row.a)}</T>
          </View>
        ))}
      </Card>

      <Card style={{ gap: 12 }}>
        <SectionTitle title="Spending pace" />
        <T v="small">Cumulative spend by day of the period (x-axis = day 1, 2, 3…) — see which period ran faster.</T>
        <View onLayout={onChartLayout} style={{ minHeight: 210 }}>
        {width > 0 ? (
        <LineChart
          data={toPts(paceA)}
          data2={toPts(paceB)}
          areaChart
          curved
          isAnimated
          height={180}
          width={chartW}
          spacing={len > 1 ? (chartW - 8) / (len - 1) : 20}
          initialSpacing={4}
          endSpacing={4}
          maxValue={maxPace * 1.1}
          noOfSections={4}
          color1={colorA}
          color2={colorB}
          thickness1={2}
          thickness2={3}
          startFillColor1={colorA}
          endFillColor1={colorA}
          startFillColor2={colorB}
          endFillColor2={colorB}
          startOpacity={0.25}
          endOpacity={0.01}
          hideDataPoints
          rulesColor={t.chartGrid}
          rulesType="dashed"
          xAxisColor={t.chartGrid}
          yAxisThickness={0}
          yAxisLabelWidth={44}
          yAxisTextStyle={{ color: t.textFaint, fontSize: 10 }}
          xAxisLabelTextStyle={{ color: t.textFaint, fontSize: 10 }}
          formatYLabel={(v: string) => compact(Number(v))}
        />
        ) : null}
        </View>
        <View style={{ flexDirection: 'row', gap: 16, justifyContent: 'center' }}>
          <Legend color={colorA} label={a.short} />
          <Legend color={colorB} label={b.short} />
        </View>
      </Card>

      <Card style={{ gap: 14 }}>
        <SectionTitle title="Category comparison" />
        {rows.length === 0 ? <T v="muted">No expenses in these months.</T> : null}
        {rows.map((r) => (
          <View key={r.name} style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Icon name={r.icon} size={16} color={r.color} />
              <T v="label" style={{ flex: 1 }} numberOfLines={1}>
                {r.name}
              </T>
              <DeltaPill value={change(r.a, r.b)} />
            </View>
            <Bar value={r.a} max={maxCat} color={withAlpha(colorA, 0.7)} text={fmt(r.a)} />
            <Bar value={r.b} max={maxCat} color={colorB} text={fmt(r.b)} />
          </View>
        ))}
      </Card>

      <Button
        title="Export comparison CSV"
        icon="file-delimited-outline"
        variant="secondary"
        onPress={async () => {
          try {
            await exportCompareCsv(db, a, b);
          } catch (e) {
            toast(`Export failed: ${(e as Error).message}`, 'error');
          }
        }}
      />
    </Screen>
  );
}

function Bar({ value, max, color, text }: { value: number; max: number; color: string; text: string }) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <View style={{ flex: 1, height: 10, borderRadius: 5, backgroundColor: t.cardAlt, overflow: 'hidden' }}>
        <View style={{ width: `${(value / max) * 100}%`, height: '100%', backgroundColor: color, borderRadius: 5 }} />
      </View>
      <Text style={{ width: 84, textAlign: 'right', fontSize: 12, color: t.textMuted }}>{text}</Text>
    </View>
  );
}
