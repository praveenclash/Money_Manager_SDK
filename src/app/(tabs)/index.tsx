import React, { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme, withAlpha } from '@/theme';
import { useSettings } from '@/store/settings';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { categoryTotals, dailyTotals, lendingSummary, listAccounts, unreadNotificationCount, listBudgets, listRecurring, listSms, listTxns, pocketSummary, summary } from '@/db/repo';
import { spendingDaysLeft, monthPeriod, shiftPeriod, change, type Period } from '@/lib/format';
import { installmentAmount } from '@/lib/emi';
import { smsSupported } from '@/lib/smsImport';
import { usePullRefresh } from '@/components/PullRefresh';
import { Button, Card, GradientHeader, HeaderIconButton, Icon, IconCircle, ProgressBar, Screen, SectionTitle, T, EmptyState } from '@/components/ui';
import { TxnRow, useMoney } from '@/components/finance';
import { PeriodPicker } from '@/components/PeriodPicker';
import { MoneySplit } from '@/components/MoneySplit';
import { CardSummary } from '@/components/CardSummary';
import { Avatar } from '@/components/Avatar';
import { DonutChart, SpendBars } from '@/components/charts';
import type { UpcomingInfo } from '@/lib/smsImport';

// tap time, so the same account tile opens Activity filtered again
const nowMs = () => Date.now();

export default function Home() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt } = useMoney();
  const startDay = useSettings((s) => s.monthStartDay);
  const name = useSettings((s) => s.userName);
  const hide = useSettings((s) => s.hideAmounts);
  const setSetting = useSettings((s) => s.set);
  const [period, setPeriod] = useState<Period>(() => monthPeriod(dayjs(), startDay));
  const budgetPeriod = monthPeriod(dayjs(now), startDay);
  const insets = useSafeAreaInsets();
  const pull = usePullRefresh(insets.top + 8);

  const { data } = useDbQuery(
    async (db) => {
      const prev = shiftPeriod(period, -1, startDay);
      const [sum, prevSum, cats, days, recent, accounts, budgets, bills, pending, upcoming, lent, unreadNotifs, pocket] = await Promise.all([
        summary(db, period.from, period.to),
        summary(db, prev.from, prev.to),
        categoryTotals(db, period.from, period.to),
        dailyTotals(db, period.from, period.to),
        listTxns(db, { limit: 6 }),
        listAccounts(db),
        listBudgets(db, budgetPeriod.from, budgetPeriod.to),
        listRecurring(db),
        listSms(db, ['pending'], 500),
        listSms(db, ['upcoming'], 5),
        lendingSummary(db),
        unreadNotificationCount(db),
        pocketSummary(db),
      ]);
      return { sum, prevSum, cats, days, recent, accounts, budgets, bills, pending: pending.length, upcoming, lent, unreadNotifs, pocket };
    },
    [period.from, period.to, budgetPeriod.from, budgetPeriod.to],
    null,
  );

  const netWorth = data?.accounts.reduce((s, a) => s + a.balance, 0) ?? 0;
  const income = data?.sum.income ?? 0;
  const expense = data?.sum.expense ?? 0;
  const overall = data?.budgets.find((b) => b.category_id == null);
  const isCurrent = now >= period.from && now < period.to;
  const daysLeft = spendingDaysLeft(budgetPeriod.to, now);
  const elapsedDays = Math.max(1, Math.min(dayjs(period.to).diff(dayjs(period.from), 'day'), dayjs().diff(dayjs(period.from), 'day') + 1));
  const dueSoon = (data?.bills ?? []).filter((b) => b.active && b.next_date < dayjs().add(10, 'day').valueOf()).slice(0, 3);

  // daily bars: last 7 days of the period (or whole month if past)
  const dayMap = new Map((data?.days ?? []).map((d) => [d.day, d.expense]));
  const endDay = isCurrent ? dayjs() : dayjs(period.to).subtract(1, 'day');
  const last7 = Array.from({ length: 7 }, (_, i) => endDay.subtract(6 - i, 'day')).map((d) => ({ label: d.format('dd'), value: dayMap.get(d.format('YYYY-MM-DD')) ?? 0 }));

  return (
    <View style={{ flex: 1, backgroundColor: t.bg }}>
      <Screen padded={false} scrim pull={pull}>
        <GradientHeader
          subtitle={`${greeting()}${name ? `, ${name}` : ''} 👋`}
          title="Money Manager"
          right={
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <HeaderIconButton icon="bell-outline" badge={data?.unreadNotifs} onPress={() => router.push('/notifications')} />
              <HeaderIconButton icon="message-text-outline" badge={data?.pending} onPress={() => router.push('/sms')} />
              <Pressable accessibilityLabel="Profile" onPress={() => router.push('/settings')} style={({ pressed }) => ({ transform: [{ scale: pressed ? 0.9 : 1 }] })}>
                <Avatar size={40} ring="rgba(255,255,255,0.7)" />
              </Pressable>
            </View>
          }
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <T v="small" color="rgba(255,255,255,0.8)">
              Total balance
            </T>
            <Pressable
              accessibilityLabel={hide ? 'Show amounts' : 'Hide amounts'}
              hitSlop={10}
              onPress={() => setSetting(db, 'hideAmounts', !hide)}
              style={({ pressed }) => ({
                width: 36,
                height: 36,
                borderRadius: 18,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: 'rgba(255,255,255,0.18)',
                borderWidth: StyleSheet.hairlineWidth * 2,
                borderColor: 'rgba(255,255,255,0.3)',
                transform: [{ scale: pressed ? 0.9 : 1 }],
              })}
            >
              <Icon name={hide ? 'eye-off-outline' : 'eye-outline'} size={19} color="#fff" />
            </Pressable>
          </View>
          <Text style={{ color: '#fff', fontSize: 34, fontWeight: '800', letterSpacing: -0.5 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
            {fmt(netWorth)}
          </Text>
          <View style={{ marginTop: 12 }}>
            <PeriodPicker period={period} light onChange={setPeriod} title="Show period" />
          </View>
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
            <HeroStat label="Income" value={fmt(income)} icon="arrow-down-circle" delta={change(data?.prevSum.income ?? 0, income)} goodWhenUp />
            <HeroStat label="Expense" value={fmt(expense)} icon="arrow-up-circle" delta={change(data?.prevSum.expense ?? 0, expense)} />
            <HeroStat label="Saved" value={fmt(income - expense)} icon="piggy-bank-outline" />
          </View>
        </GradientHeader>

        <View style={{ padding: 16, gap: 14 }}>
          {/* Quick actions */}
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Quick icon="minus-circle" label="Expense" color={t.expense} onPress={() => router.push({ pathname: '/transaction/new', params: { type: 'expense' } })} />
            <Quick icon="plus-circle" label="Income" color={t.income} onPress={() => router.push({ pathname: '/transaction/new', params: { type: 'income' } })} />
            <Quick icon="swap-horizontal-circle" label="Transfer" color={t.transfer} onPress={() => router.push({ pathname: '/transaction/new', params: { type: 'transfer' } })} />
            <Quick icon="message-processing" label="SMS" color={t.primary} onPress={() => router.push('/sms')} />
          </View>

          {data && data.pending > 0 ? (
            <Card onPress={() => router.push('/sms')} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: withAlpha(t.warning, 0.12) }}>
              <IconCircle icon="message-alert" color={t.warning} />
              <View style={{ flex: 1 }}>
                <T v="label">{data.pending} bank SMS to review</T>
                <T v="small">Tap to confirm, edit or ignore</T>
              </View>
              <Icon name="chevron-right" color={t.textMuted} />
            </Card>
          ) : null}

          {data && data.lent.due > 0 ? (
            <Card onPress={() => router.push('/lent')} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <IconCircle icon="hand-coin" color={data.lent.overdue ? t.danger : t.primary} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="label" numberOfLines={1}>
                  {fmt(data.lent.due)} to collect
                </T>
                <T v="small" numberOfLines={1}>
                  {data.lent.people} {data.lent.people === 1 ? 'person owes' : 'people owe'} you{data.lent.overdue ? ` · ${data.lent.overdue} reminder${data.lent.overdue === 1 ? '' : 's'} due` : ''}
                </T>
              </View>
              <Icon name="chevron-right" color={t.textMuted} />
            </Card>
          ) : null}

          {/* where the money is: bank / card / cash / pocket wise */}
          {data ? (
            <MoneySplit
              accounts={data.accounts}
              pocket={data.pocket.total}
              onAccount={(id) => data.accounts.some(a => a.id === id && a.type === 'card')
                ? router.push({ pathname: '/credit-cards', params: { id } })
                : router.push({ pathname: '/transactions', params: { account: id, at: String(nowMs()) } })}
              onPocket={() => router.push('/pocket')}
              onManage={() => router.push('/accounts')}
            />
          ) : null}

          {data?.accounts.some(a => a.type === 'card') ? <CardSummary /> : null}
          {smsSupported() ? null : (
            <Card style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }} onPress={() => router.push('/sms')}>
              <IconCircle icon="information-outline" color={t.transfer} />
              <View style={{ flex: 1 }}>
                <T v="label">SMS auto-read needs the Android build</T>
                <T v="small">In Expo Go you can still paste a bank SMS to import it.</T>
              </View>
            </Card>
          )}

          {(data?.upcoming ?? []).slice(0, 2).map((u) => {
            const info = JSON.parse(u.parsed ?? '{}') as UpcomingInfo;
            return (
              <Card key={u.id} style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }} onPress={() => router.push({ pathname: '/sms', params: { tab: 'upcoming' } })}>
                <IconCircle icon="calendar-alert" color={t.warning} />
                <View style={{ flex: 1 }}>
                  <T v="label">Upcoming auto-debit {fmt(info.amount)}</T>
                  <T v="small" numberOfLines={1}>
                    {[info.merchant, info.bank, info.dueDate ? dayjs(info.dueDate).format('D MMM') : null].filter(Boolean).join(' · ')}
                  </T>
                  <T v="tiny" color={t.primary}>
                    Already paid? Tap to mark it paid
                  </T>
                </View>
              </Card>
            );
          })}

          {/* Budget */}
          {overall ? (
            <Card onPress={() => router.push('/budgets')} style={{ gap: 10 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <T v="h2">Current budget</T>
                <T v="label" color={overall.spent > overall.amount ? t.danger : t.textMuted}>
                  {Math.round((overall.spent / Math.max(1, overall.amount)) * 100)}%
                </T>
              </View>
              <T v="tiny">{budgetPeriod.label} · {daysLeft} days including today</T>
              <ProgressBar value={overall.spent / Math.max(1, overall.amount)} height={10} />
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <T v="small">
                  {fmt(overall.spent)} of {fmt(overall.amount)}
                </T>
                  <T v="small" color={overall.amount - overall.spent < 0 ? t.danger : t.income}>
                    {overall.amount - overall.spent >= 0 ? `${fmt((overall.amount - overall.spent) / daysLeft)}/day left` : `${fmt(overall.spent - overall.amount)} over`}
                  </T>
              </View>
            </Card>
          ) : (
            <Card onPress={() => router.push('/budgets')} style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
              <IconCircle icon="target" color={t.primary} />
              <View style={{ flex: 1 }}>
                <T v="label">Set a monthly budget</T>
                <T v="small">Get alerts at 80% and 100%</T>
              </View>
              <Icon name="chevron-right" color={t.textMuted} />
            </Card>
          )}

          {/* Spending donut */}
          <Card style={{ gap: 12 }}>
            <SectionTitle title="Where money went" action="Reports" onAction={() => router.push('/reports')} />
            <DonutChart title="Spent" data={(data?.cats ?? []).map((c) => ({ label: c.name, value: c.total, color: c.color, icon: c.icon }))} maxLegend={5} />
          </Card>

          {/* Daily bars */}
          <Card style={{ gap: 12 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <T v="h2">Last 7 days</T>
              <T v="small">avg {fmt(expense / elapsedDays)}/day</T>
            </View>
            <SpendBars data={last7} height={130} />
          </Card>

          {/* Bills */}
          {dueSoon.length ? (
            <Card style={{ gap: 6 }}>
              <SectionTitle title="Bills due soon" action="All bills" onAction={() => router.push('/bills')} />
              {dueSoon.map((b) => {
                const overdue = b.kind === 'emi' ? dayjs(b.next_date).isBefore(now, 'day') : b.next_date < now;
                return (
                  <View key={b.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6 }}>
                    <IconCircle icon={b.category_icon ?? 'calendar-clock'} color={b.category_color ?? t.primary} size={38} />
                    <View style={{ flex: 1 }}>
                      <T v="label">{b.title}</T>
                      <T v="small" color={overdue ? t.danger : undefined}>
                        {overdue ? 'Overdue · ' : 'Due '}
                        {dayjs(b.next_date).format('D MMM')}
                      </T>
                    </View>
                    <T v="label">{fmt(installmentAmount(b))}</T>
                  </View>
                );
              })}
            </Card>
          ) : null}

          {/* Recent */}
          <Card style={{ gap: 2 }}>
            <SectionTitle title="Recent" action="See all" onAction={() => router.push('/transactions')} />
            {data && data.recent.length === 0 ? (
              <EmptyState icon="wallet-outline" title="No transactions yet" subtitle="Add one manually or let bank SMS fill this in." action="Add first expense" onAction={() => router.push('/transaction/new')} />
            ) : (
              data?.recent.map((x) => <TxnRow key={x.id} t={x} onPress={() => router.push({ pathname: '/transaction/[id]', params: { id: x.id } })} />)
            )}
          </Card>

          <Button title="Pull down to sync bank SMS" variant="ghost" icon="gesture-swipe-down" small onPress={pull.refresh} />
        </View>
      </Screen>
    </View>
  );
}

function greeting() {
  const h = dayjs().hour();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

function HeroStat({ label, value, icon, delta, goodWhenUp }: { label: string; value: string; icon: string; delta?: number | null; goodWhenUp?: boolean }) {
  return (
    <View style={{ flex: 1, minWidth: 0, backgroundColor: 'rgba(255,255,255,0.16)', borderRadius: 16, padding: 10, gap: 3 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Icon name={icon} size={14} color="#fff" />
        <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 11.5, flexShrink: 1 }} numberOfLines={1}>
          {label}
        </Text>
      </View>
      <Text style={{ color: '#fff', fontWeight: '800', fontSize: 15 }} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      {delta != null && isFinite(delta) && Math.abs(delta) >= 0.5 ? (
        <View style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 2, backgroundColor: 'rgba(255,255,255,0.22)', borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1 }}>
          <Icon name={delta > 0 ? 'arrow-up' : 'arrow-down'} size={11} color={delta > 0 === !!goodWhenUp ? '#BBF7D0' : '#FECDD3'} />
          <Text style={{ color: '#fff', fontSize: 10.5, fontWeight: '700' }}>{Math.abs(delta).toFixed(0)}%</Text>
        </View>
      ) : null}
    </View>
  );
}

function Quick({ icon, label, color, onPress }: { icon: string; label: string; color: string; onPress: () => void }) {
  return (
    <Card onPress={onPress} style={{ flex: 1, alignItems: 'center', gap: 6, paddingVertical: 12, paddingHorizontal: 4 }} padded={false}>
      <IconCircle icon={icon} color={color} size={40} />
      <T v="small" numberOfLines={1} style={{ textAlign: 'center' }}>
        {label}
      </T>
    </Card>
  );
}
