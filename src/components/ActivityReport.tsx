import React, { useState } from 'react';
import dayjs from 'dayjs';
import { router } from 'expo-router';
import { useDbQuery } from '@/hooks/useDbQuery';
import { useTheme } from '@/theme';
import { activityTotals, currentBalances } from '@/lib/activityReport';
import { trendPeriods, type Period } from '@/lib/format';
import { useMoney } from './finance';
import { Card, Chip, ChipRow, SectionTitle, T } from './ui';
import { RankBars, TrendChart } from './charts';

const views = {
  Cards: { keys: ['purchases', 'repayments'], labels: ['Charges', 'Payments'], route: '/credit-cards' },
  Loans: { keys: ['emi', 'interest'], labels: ['EMIs paid', 'Interest'], route: { pathname: '/bills', params: { section: 'loans' } } },
  Pocket: { keys: ['pocketOut', 'pocketIn'], labels: ['Taken out', 'Added'], route: '/pocket' },
  Lending: { keys: ['lent', 'returned'], labels: ['Lent', 'Returned'], route: '/lent' },
} as const;

export function ActivityReport({ period, startDay, months }: { period: Period; startDay: number; months: number }) {
  const [tab, setTab] = useState<keyof typeof views>('Cards');
  const { fmt } = useMoney();
  const t = useTheme();
  const { data } = useDbQuery(async db => {
    const cycles = trendPeriods(period, months, startDay);
    const [selected, ...series] = await activityTotals(db, [period, ...cycles]);
    return { selected, series, cycles, period };
  }, [period.from, period.to, months, startDay], null);
  const { data: live } = useDbQuery(db => currentBalances(db), [], null);
  if (!data || data.period.from !== period.from || data.period.to !== period.to) return null;
  const { selected: totals, series, cycles } = data;
  const { keys: [out, incoming], labels, route } = views[tab];
  const points = series.map((s, i) => ({ label: cycles[i].start.format('MMM'), expense: s[out], income: s[incoming] }));
  return <Card style={{ gap: 12 }}>
    <SectionTitle title="Cards, loans & Pocket" action="Open" onAction={() => router.push(route)} />
    <ChipRow>{(Object.keys(views) as (keyof typeof views)[]).map(k =>
      <Chip key={k} label={k === 'Lending' ? 'Pocket loans' : k} selected={tab === k} onPress={() => setTab(k)} />
    )}</ChipRow>
    <T v="tiny">{period.label}</T>
    <RankBars items={[
      { label: labels[0], value: totals[out], color: t.expense },
      { label: labels[1], value: totals[incoming], color: t.income },
    ]} />
    {tab === 'Cards' ? <T v="tiny">Charges include card EMIs. Card payments are transfers and do not increase expenses.</T> : null}
    {tab === 'Cards' && totals.credits > 0 ? <T v="small">Card credits recorded as income · {fmt(totals.credits)}</T> : null}
    {tab === 'Loans' ? <>
      <T v="small">Principal {fmt(totals.principal)} · Interest {fmt(totals.interest)}</T>
      {totals.unsplit > 0 ? <T v="tiny">Payment split unavailable for {fmt(totals.unsplit)}.</T> : null}
      <T v="tiny">Interest is part of EMIs paid. Only payments recorded in Activity appear here.</T>
    </> : null}
    {tab === 'Pocket' ? <T v="tiny">Includes Pocket loans and returns. Entries posted to main accounts appear in income or expenses instead.</T> : null}
    {tab === 'Lending' ? <T v="tiny">Only loans from Pocket and repayments into Pocket. Repayments to bank accounts also reduce the amount to collect.</T> : null}
    <T v="label">{cycles.length}-month trend · through {dayjs(period.to - 1).format('D MMM YYYY')}</T>
    <TrendChart key={tab} labels={labels} points={points} height={145} />
    {live ? <>
      <T v="label">Current balances</T>
      {tab === 'Cards' ? <RankBars items={[
        { label: 'Overdue', value: live.overdue, color: t.danger },
        { label: 'Bills payable', value: live.payable, color: t.primary },
        { label: 'Unbilled', value: live.unbilled, color: t.warning },
      ]} /> : tab === 'Loans' ?
        <T v="small">Active EMIs remaining {fmt(live.remaining)} · Overdue {fmt(live.late)}</T> :
        <T v="small">Pocket {fmt(live.pocket)} · To collect {fmt(live.collect)}</T>}
    </> : null}
  </Card>;
}
