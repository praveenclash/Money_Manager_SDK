import React, { useState } from 'react';
import { Alert, Pressable, StyleSheet, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle } from 'react-native-svg';
import dayjs from 'dayjs';
import { Text } from '@/components/AppText';
import { useTheme, withAlpha } from '@/theme';
import { billRemindAt, findBillTwins, type BillPayment } from '@/db/repo';
import { markRecurringPaid } from '@/lib/recurring';
import type { Recurring } from '@/db/types';
import { installmentAmount, installmentNumber, emiFor, emiSchedule, loanInfo, loanStatus, tenureText, type LoanState } from '@/lib/emi';
import { Button, Card, Icon, ProgressBar, T, toast } from '@/components/ui';
import { useMoney } from '@/components/finance';

type LoanBill = Recurring & { category_icon?: string | null };

const STATE_LABEL: Record<LoanState, string> = { active: 'Active', overdue: 'Overdue', closed: 'Closed', paused: 'Paused' };

const daysText = (days: number) => (days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`);

/** Info + loan figures of one EMI, worked out once for the card and the schedule (they always agree). */
function loanFigures(bill: Recurring, now: number) {
  const s = loanStatus(bill, now);
  const info = loanInfo({ emi: bill.amount, months: s.months, paid: s.paid, paidIndices: s.paidIndices, principal: bill.loan_amount, yearlyRate: bill.interest_rate, down: bill.down_payment });
  const overdueAmount = s.overdue === info.left ? info.remaining : s.overdue * bill.amount;
  return { s, info, overdueAmount };
}

/**
 * A loan EMI as a bank app shows it: a coloured loan card (status, EMI, next EMI, paid / total ring), the three
 * numbers that matter (principal left, paid so far, ends), the actions, and one "Loan details" section with the rest.
 * Tapping the card opens / closes the details (or opens the loan's own page: `onOpen`); the pencil edits it.
 * `detailsOpen`: the loan page, details always shown.
 */
export function EmiCard({
  bill,
  now,
  reminder,
  onEdit,
  onPay,
  onSchedule,
  onOpen,
  detailsOpen,
}: {
  bill: LoanBill;
  now: number;
  /** reminder line, e.g. "1 day before at 9:00 AM · next Wed, 27 Jan" (null when off) */
  reminder: string | null;
  onEdit: () => void;
  onPay: () => void;
  onSchedule?: () => void;
  /** card tap opens the loan page (instead of showing the details here) */
  onOpen?: () => void;
  detailsOpen?: boolean;
}) {
  const t = useTheme();
  const { fmt } = useMoney();
  const [toggled, setDetails] = useState(false);
  const details = detailsOpen || (!onOpen && toggled);
  const { s, info, overdueAmount } = loanFigures(bill, now);
  const colors: readonly [string, string, ...string[]] =
    s.state === 'closed' ? ['#065F46', '#059669', '#34D399'] : s.state === 'overdue' ? ['#7F1D1D', '#DC2626', '#F87171'] : s.state === 'paused' ? ['#334155', '#475569', '#94A3B8'] : t.gradient;
  const days = s.next ? dayjs(s.next).startOf('day').diff(dayjs(now).startOf('day'), 'day') : 0;
  const headline =
    s.state === 'closed'
      ? `All ${s.months} EMIs paid · loan closed 🎉`
      : s.state === 'overdue'
        ? s.overdue > 1
          ? `${s.overdue} EMIs overdue · since ${dayjs(s.next).format('D MMM')}`
          : `EMI ${s.nextN} overdue · ${-days} day${days === -1 ? '' : 's'} late`
        : s.state === 'paused'
          ? 'Paused · no reminders'
          : `Next EMI ${dayjs(s.next).format('D MMM YYYY')} · ${daysText(days)}`;
  const sub = [bill.loan_amount ? `Loan ${fmt(bill.loan_amount)}` : null, info.rate != null ? `${info.rate}%` : null, tenureText(s.months)].filter(Boolean).join(' · ');
  const statedEmi = bill.loan_amount && bill.interest_rate != null ? emiFor(bill.loan_amount, bill.interest_rate, s.months) : 0;

  return (
    <Card padded={false} onPress={detailsOpen ? undefined : onOpen ?? (() => setDetails(!toggled))}>
      <LinearGradient colors={colors} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={{ padding: 16, gap: 14, borderTopLeftRadius: 24, borderTopRightRadius: 24, overflow: 'hidden' }}>
        <LinearGradient pointerEvents="none" colors={['rgba(255,255,255,0.22)', 'rgba(255,255,255,0)']} start={{ x: 0, y: 0 }} end={{ x: 0, y: 0.8 }} style={StyleSheet.absoluteFill} />
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View style={{ width: 38, height: 38, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.2)', alignItems: 'center', justifyContent: 'center' }}>
            <Icon name={bill.category_icon ?? 'bank'} size={20} color="#fff" />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: '#fff', fontWeight: '800', fontSize: 16 }} numberOfLines={1}>
              {bill.title}
            </Text>
            {sub ? (
              <Text style={{ color: 'rgba(255,255,255,0.82)', fontSize: 12 }} numberOfLines={1}>
                {sub}
              </Text>
            ) : null}
          </View>
          <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.22)' }}>
            <Text style={{ color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 0.6 }}>{STATE_LABEL[s.state].toUpperCase()}</Text>
          </View>
          <Pressable
            accessibilityLabel="Edit loan"
            onPress={onEdit}
            hitSlop={8}
            style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, backgroundColor: 'rgba(255,255,255,0.22)', alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.6 : 1 })}
          >
            <Icon name="pencil-outline" size={16} color="#fff" />
          </Pressable>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color: 'rgba(255,255,255,0.82)', fontSize: 12 }}>EMI per month</Text>
            <Text style={{ color: '#fff', fontSize: 28, fontWeight: '800', letterSpacing: -0.5 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
              {fmt(installmentAmount(bill))}
            </Text>
            <Text style={{ color: 'rgba(255,255,255,0.92)', fontSize: 12.5, fontWeight: '600' }} numberOfLines={2}>
              {headline}
            </Text>
          </View>
          <Ring value={info.progress} size={78}>
            <Text style={{ color: '#fff', fontWeight: '800', fontSize: 16 }}>
              {s.paid}/{s.months}
            </Text>
            <Text style={{ color: 'rgba(255,255,255,0.82)', fontSize: 10.5 }}>EMIs paid</Text>
          </Ring>
        </View>
      </LinearGradient>

      <View style={{ padding: 16, gap: 12 }}>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Figure label={info.outstanding != null ? 'Principal left' : 'Still to pay'} value={fmt(info.outstanding ?? info.remaining)} />
          <Figure label="Paid so far" value={fmt(info.paidSoFar)} color={t.income} />
          <Figure label={s.state === 'closed' ? 'Closed' : 'Ends'} value={s.end ? dayjs(s.end).format('MMM YYYY') : '—'} />
        </View>
        <View style={{ gap: 4 }}>
          <ProgressBar value={info.progress} color={s.state === 'closed' ? t.income : s.state === 'overdue' ? t.danger : t.primary} />
          <T v="tiny">
            {Math.round(info.progress * 100)}% paid · {info.left} EMI{info.left === 1 ? '' : 's'} left · {fmt(info.remaining)} to go
          </T>
        </View>

        {s.state === 'overdue' ? (
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start', backgroundColor: withAlpha(t.danger, 0.1), borderRadius: 14, padding: 10 }}>
            <Icon name="alert-circle-outline" size={18} color={t.danger} />
            <T v="small" color={t.danger} style={{ flex: 1 }}>
              {s.overdue} EMI{s.overdue > 1 ? 's' : ''} not marked paid · {fmt(overdueAmount)}. Paid already? Mark it paid (its bank SMS entry is offered, not added twice).
            </T>
          </View>
        ) : null}

        {reminder && s.state !== 'closed' && s.state !== 'paused' ? <T v="tiny">🔔 Reminder {reminder}</T> : null}

        <View style={{ flexDirection: 'row', gap: 8 }}>
          {bill.active && s.nextN ? <Button title={`Mark EMI ${s.nextN} paid`} icon="check" small style={{ flex: 1 }} onPress={onPay} /> : null}
          {onSchedule ? <Button title="Schedule" icon="format-list-numbered" small variant="secondary" style={{ flex: 1 }} onPress={onSchedule} /> : null}
        </View>

        {/* the whole card toggles this (or opens the loan page) */}
        {detailsOpen ? null : <View
          accessibilityLabel={details ? 'Hide loan details' : 'Loan details'}
          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth * 2, borderTopColor: t.border }}
        >
          <T v="label">{onOpen ? 'Loan details, schedule & edit' : 'Loan details'}</T>
          <Icon name={onOpen ? 'chevron-right' : details ? 'chevron-up' : 'chevron-down'} color={t.textMuted} />
        </View>}

        {details ? (
          <View style={{ gap: 12 }}>
            <Group
              title="Purchase"
              items={[
                bill.bought_on ? ['Bought on', dayjs(bill.bought_on).format('D MMM YYYY')] : null,
                info.price != null ? ['Price', fmt(info.price)] : null,
                info.down ? ['Down payment', fmt(info.down)] : null,
              ]}
            />
            <Group
              title="Loan"
              items={[
                bill.loan_amount ? ['Loan amount', fmt(bill.loan_amount)] : null,
                info.rate != null ? ['Interest rate', info.rateDiffers ? `${info.rate}% a year (EMI)` : `${info.rate}% a year`] : null,
                ['EMI', `${fmt(bill.amount)} × ${s.months}`],
                ['Tenure', `${tenureText(s.months)}${s.months >= 12 ? ` (${s.months} months)` : ''}`],
                bill.first_due ? ['First EMI', dayjs(bill.first_due).format('D MMM YYYY')] : null,
              ]}
            />
            <Group
              title="Cost"
              items={[
                ['All EMIs', fmt(info.totalCost)],
                bill.loan_amount ? ['Total interest', fmt(info.totalInterest), t.expense] : null,
                info.down ? ['Total cost (down + EMIs)', fmt(info.totalPay)] : null,
                info.interestPaid != null && s.paid ? ['Interest paid so far', fmt(info.interestPaid)] : null,
                ['Still to pay', fmt(info.remaining)],
              ]}
            />
            {info.rateDiffers ? (
              <T v="tiny">
                At the {bill.interest_rate}% you entered the EMI would be {fmt(statedEmi)}. Your EMI {fmt(bill.amount)} works out to {info.rate}% a year (insurance or fees in it), so the numbers follow the EMI you pay.
              </T>
            ) : null}
            {detailsOpen ? null : <Button title="Edit loan" icon="pencil-outline" small variant="ghost" onPress={onEdit} />}
          </View>
        ) : null}
      </View>
    </Card>
  );
}

export const timeText = (minute: number) => dayjs().startOf('day').add(minute, 'minute').format('h:mm A');
export const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
export const remindText = (daysBefore: number, minute: number) => `${daysBefore === 0 ? 'On the due date' : `${daysBefore} day${daysBefore > 1 ? 's' : ''} before`} at ${timeText(minute)}`;

/** EMI card reminder line. After the due date a reminder comes every day at that time until it is marked paid. */
export function emiReminderLine(b: Recurring, now: number) {
  const at = billRemindAt(b.next_date, b.remind_days_before, b.remind_minute);
  const when = lowerFirst(remindText(b.remind_days_before, b.remind_minute ?? 540));
  const daily = timeText(b.remind_minute ?? 540);
  if (at > now) return `${when} · next ${dayjs(at).format('ddd, D MMM · h:mm A')}`;
  if (b.auto_add) return 'Auto-add on the due date · check Activity for the payment';
  return dayjs(b.next_date).isBefore(now, 'day')
    ? `EMI ${installmentNumber(b)} overdue · every day at ${daily} until it is marked paid`
    : `${when} · not paid by the due date: every day at ${daily} from ${dayjs(b.next_date).add(1, 'day').format('D MMM')}`;
}

/** Mark a bill / EMI paid; when its bank SMS entry is already in Activity, offer that instead of adding the money twice. */
export function useBillPay() {
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const pay = async (b: Recurring, checked = false, fromTxnId?: string): Promise<void> => {
    if (!checked) {
      const twin = (await findBillTwins(db, { ...b, amount: installmentAmount(b) }))[0];
      if (twin) {
        Alert.alert(
          'Already added from SMS?',
          `A bank SMS already added ${fmt(twin.amount)}${twin.merchant ? ` · ${twin.merchant}` : ''} on ${dayjs(twin.date).format('D MMM, h:mm A')}. Is that this ${b.kind === 'emi' ? 'EMI' : 'bill'}?`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Add new', onPress: () => pay(b, true) },
            { text: 'Use that entry', onPress: () => pay(b, true, twin.id) },
          ],
        );
        return;
      }
    }
    try {
      const r = await markRecurringPaid(db, b, undefined, { fromTxnId });
      if (!r.changed) return toast('This bill has already changed. Check its schedule.', 'info');
      if (r.closed) return toast(`${b.title}: last EMI paid · loan closed 🎉`);
      toast(`${b.title} paid · next ${dayjs(r.next).format('D MMM')}`);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  return pay;
}

/** Summary line under "Loans & EMIs": EMIs a month and what is still to pay on all open loans. */
export function loansSummary(bills: Recurring[]) {
  const open = bills.filter((b) => b.active && (b.paid_count ?? 0) < (b.tenure_months ?? 0));
  const perMonth = open.reduce((n, b) => n + installmentAmount(b), 0);
  const left = open.reduce((n, b) => n + loanFigures(b, 0).info.remaining, 0);
  return { count: open.length, perMonth, left };
}

function Figure({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <T v="tiny" numberOfLines={1}>
        {label}
      </T>
      <T v="label" fit color={color}>
        {value}
      </T>
    </View>
  );
}

type Item = [string, string] | [string, string, string] | null;

function Group({ title, items }: { title: string; items: Item[] }) {
  const t = useTheme();
  const list = items.filter((x): x is NonNullable<Item> => !!x);
  if (!list.length) return null;
  return (
    <View style={{ gap: 6 }}>
      <T v="tiny" style={{ fontWeight: '700', letterSpacing: 0.6 }}>
        {title.toUpperCase()}
      </T>
      <View style={{ borderRadius: 14, backgroundColor: t.cardAlt, paddingHorizontal: 12 }}>
        {list.map(([label, value, color], i) => (
          <View key={label} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingVertical: 9, borderTopWidth: i ? StyleSheet.hairlineWidth * 2 : 0, borderTopColor: t.border }}>
            <T v="small">{label}</T>
            <T v="label" color={color} style={{ fontSize: 14, flexShrink: 1, textAlign: 'right' }}>
              {value}
            </T>
          </View>
        ))}
      </View>
    </View>
  );
}

/** Paid / total ring on the loan card. */
function Ring({ value, size, children }: { value: number; size: number; children: React.ReactNode }) {
  const stroke = 7;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(1, value));
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} style={StyleSheet.absoluteFill}>
        <Circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.25)" strokeWidth={stroke} fill="none" />
        {v > 0 ? (
          <Circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            stroke="#fff"
            strokeWidth={stroke}
            fill="none"
            strokeDasharray={`${c} ${c}`}
            strokeDashoffset={c * (1 - v)}
            strokeLinecap="round"
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
          />
        ) : null}
      </Svg>
      {children}
    </View>
  );
}

/**
 * Month-by-month EMIs: paid (when, from which account: tap to open the entry), overdue, next, upcoming; with the
 * principal / interest inside each EMI and the principal left after it, when the loan amount is known.
 */
export function EmiSchedule({ bill, payments, now, onPay, onOpen }: { bill: Recurring; payments: BillPayment[]; now: number; onPay: () => void; onOpen: (txnId: string) => void }) {
  const t = useTheme();
  const { fmt } = useMoney();
  const { s, info, overdueAmount } = loanFigures(bill, now);
  const { paid, months } = s;
  const rows = emiSchedule({ emi: bill.amount, months, firstDue: bill.first_due ?? bill.next_date, principal: bill.loan_amount, yearlyRate: bill.interest_rate });
  const linked = new Map(payments.map(p => [p.recurring_due, p]));
  const known = bill.loan_amount != null && bill.loan_amount > 0;

  return (
    <>
      <View style={{ gap: 6 }}>
        <ProgressBar value={info.progress} color={info.done ? t.income : t.primary} />
        <T v="small">
          {paid} of {months} EMIs paid · {info.left} left{s.end ? ` · ends ${dayjs(s.end).format('MMM YYYY')}` : ''}
        </T>
        {known ? (
          <T v="small">
            Interest paid so far {fmt(info.interestPaid ?? 0)} of {fmt(info.totalInterest)} · principal left {fmt(info.outstanding ?? 0)}
          </T>
        ) : (
          <T v="tiny">Add the loan amount to see the principal and interest inside each EMI.</T>
        )}
      </View>

      {s.overdue && s.next ? (
        <Card style={{ gap: 8, backgroundColor: withAlpha(t.danger, 0.1) }}>
          <T v="label" color={t.danger}>
            {s.overdue} EMI{s.overdue > 1 ? 's' : ''} overdue · {fmt(overdueAmount)}
          </T>
          <T v="small">
            EMI {s.nextN} was due on {dayjs(s.next).format('D MMM YYYY')}. Paid already? Mark it paid (its bank SMS entry is offered, not added twice).
          </T>
          <Button title={`Mark EMI ${s.nextN} paid`} icon="check" small onPress={onPay} />
        </Card>
      ) : null}

      {rows.map((x, i) => {
        const p = linked.get(x.due);
        const isPaid = s.paidIndices.has(i);
        const late = !isPaid && bill.active && dayjs(x.due).isBefore(now, 'day');
        const isNext = !isPaid && !late && bill.active && x.due === bill.next_date;
        const color = isPaid ? t.income : late ? t.danger : isNext ? t.primary : t.textMuted;
        const days = dayjs(x.due).startOf('day').diff(dayjs(now).startOf('day'), 'day');
        const status = isPaid
          ? p
            ? `Paid ${dayjs(p.date).format('D MMM YYYY')}${p.account_name ? ` · ${p.account_name}` : ''}${p.sms_hash ? ' · bank SMS' : ''}`
            : 'Paid'
          : late
            ? `Overdue · ${-days} day${days === -1 ? '' : 's'}`
            : isNext
              ? `Next · ${daysText(days)}`
              : bill.active
                ? 'Upcoming'
                : 'Not paid';
        const year = dayjs(x.due).year();
        const newYear = i === 0 || dayjs(rows[i - 1].due).year() !== year;
        return (
          <React.Fragment key={x.n}>
            {newYear ? (
              <T v="label" style={{ marginTop: i ? 6 : 0 }}>
                {year}
              </T>
            ) : null}
            <Pressable
              disabled={!p}
              onPress={() => p && onOpen(p.id)}
              style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, opacity: pressed ? 0.6 : 1 })}
              accessibilityLabel={`EMI ${x.n} ${status}`}
            >
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: isPaid ? t.income : 'transparent',
                  borderWidth: isPaid ? 0 : 1.5,
                  borderColor: color,
                }}
              >
                {isPaid ? (
                  <Icon name="check" size={18} color="#fff" />
                ) : (
                  <T v="tiny" color={color} style={{ fontWeight: '700' }}>
                    {x.n}
                  </T>
                )}
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="label" numberOfLines={1} style={{ fontSize: 14 }}>
                  EMI {x.n} · {dayjs(x.due).format('D MMM')}
                </T>
                <T v="tiny" color={isPaid || late || isNext ? color : undefined} numberOfLines={1}>
                  {status}
                </T>
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <T v="label" style={{ fontSize: 14 }}>
                  {fmt(x.emi)}
                </T>
                {x.interest != null ? (
                  <T v="tiny" numberOfLines={1}>
                    P {fmt(x.principal ?? 0)} · I {fmt(x.interest)}
                  </T>
                ) : null}
                {x.balance != null ? <T v="tiny">Left {fmt(x.balance)}</T> : null}
              </View>
              {p ? <Icon name="chevron-right" size={16} color={t.textMuted} /> : null}
            </Pressable>
          </React.Fragment>
        );
      })}
    </>
  );
}
