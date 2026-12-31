import React, { useState } from 'react';
import { Alert, Linking, Platform, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { billRemindAt, deleteRecurring, listAccounts, listBillPayments, listCategories, listRecurring, type BillPayment } from '@/db/repo';
import type { Frequency, Recurring } from '@/db/types';
import { installmentAmount, emiNextDate, FREQUENCIES, saveBill, skipRecurring } from '@/lib/recurring';
import { finalAdjustment, MAX_EMI_MONTHS, emiFor, emisDueBy, loanInfo, rateForEmi } from '@/lib/emi';
import { evalAmount } from '@/lib/calc';
import { cancelNotification } from '@/lib/notify';
import { senderKey } from '@/lib/senders';
import { Button, Card, Chip, ChipRow, EmptyState, IconCircle, Input, Screen, SectionTitle, Segmented, Sheet, SwitchRow, T, toast } from '@/components/ui';
import { CategoryGrid, DateTimeField, useMoney } from '@/components/finance';
import { EmiCard, EmiSchedule, emiReminderLine, loansSummary, lowerFirst, remindText, useBillPay } from '@/components/Loan';

type Draft = {
  id?: string;
  originalDue?: number;
  kind: 'bill' | 'emi';
  title: string;
  amount: string;
  type: 'expense' | 'income';
  category_id: string | null;
  account_id: string | null;
  frequency: Frequency;
  next_date: number;
  remind_days_before: number;
  /** minutes after midnight */
  remind_minute: number;
  auto_add: boolean;
  active: boolean;
  notification_id: string | null;
  // EMI
  loan_amount: string;
  interest_rate: string;
  years: string;
  months: string;
  first_due: number;
  paid_count: string;
  /** the day it was bought / the loan was taken */
  bought_on: number;
  down_payment: string;
  /** the lender's SMS sender ID and loan number digits */
  sms_sender: string;
  sms_ref: string;
};

const num = (s: string) => {
  const v = evalAmount(s);
  return v && v > 0 ? v : 0;
};
const whole = (s: string) => /^\d*$/.test(s.trim()) && Number.isSafeInteger(Number(s));
const int = (s: string) => whole(s) ? Number(s) : 0;
const minuteOf = (ms: number) => dayjs(ms).hour() * 60 + dayjs(ms).minute();

/** The EMI the form will save: typed, else worked out from loan amount, rate and tenure. */
function draftEmi(d: Draft) {
  const raw = int(d.years) * 12 + int(d.months);
  const months = whole(d.years) && whole(d.months) && raw <= MAX_EMI_MONTHS ? raw : 0;
  const typed = num(d.amount);
  const calc = emiFor(num(d.loan_amount), Number(d.interest_rate) || 0, months);
  return { months, typed, calc, emi: typed || calc };
}

export default function Bills() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt } = useMoney();
  const [draft, setDraft] = useState<Draft | null>(null);
  // EMI whose month-by-month schedule is open
  const [scheduleId, setScheduleId] = useState<string | null>(null);
  const { data: payments } = useDbQuery((db) => (scheduleId ? listBillPayments(db, scheduleId) : Promise.resolve([])), [scheduleId], [] as BillPayment[]);
  const { data } = useDbQuery(
    async (db) => {
      const [bills, cats, accs] = await Promise.all([listRecurring(db), listCategories(db), listAccounts(db)]);
      // senders whose SMS talk about a loan / EMI (L&T, Bajaj…): offered as the lender's sender ID
      const loanSenders = await db.getAllAsync<{ address: string }>(
        "SELECT address, MAX(date) d FROM sms_messages WHERE body <> '' AND (body LIKE '%loan%' OR body LIKE '%EMI%') GROUP BY address ORDER BY d DESC LIMIT 12",
      );
      return { bills, cats, accs, loanSenders: [...new Set(loanSenders.map((x) => senderKey(x.address)).filter(Boolean))] };
    },
    [],
    null,
  );

  // edit: opened from a loan's own page (Edit) — saving / deleting goes back there
  const { section, emiCard, edit } = useLocalSearchParams<{ section?: string; emiCard?: string; edit?: string }>();
  const pay = useBillPay();
  const loansOnly = section === 'loans' || !!emiCard;
  const billsOnly = !loansOnly && section === 'bills';
  const all = (data?.bills ?? []).filter(b => loansOnly ? b.kind === 'emi' : !billsOnly || b.kind !== 'emi');
  const emis = all.filter((b) => b.kind === 'emi');
  const bills = all.filter((b) => b.kind !== 'emi');
  const perMonth = (b: Recurring) => installmentAmount(b) * ({ daily: 30, weekly: 4.33, monthly: 1, yearly: 1 / 12 } as const)[b.frequency];
  const monthlyTotal = all.filter((b) => b.active && b.type === 'expense').reduce((s, b) => s + perMonth(b), 0);
  const emiTotal = emis.filter((b) => b.active).reduce((s, b) => s + perMonth(b), 0);
  const loans = loansSummary(emis);

  const open = (b?: Recurring, kind: 'bill' | 'emi' = 'bill', cardId?: string) => {
    const k = b?.kind ?? kind;
    const tenure = b?.tenure_months ?? 0;
    const first = b?.first_due ?? dayjs().add(1, 'month').startOf('day').hour(9).valueOf();
    const emiCat = data?.cats.find((c) => c.name === 'EMI & Loans')?.id ?? null;
    setDraft(
      b
        ? {
            ...b,
            originalDue: b.next_date,
            kind: k,
            amount: String(b.amount),
            auto_add: !!b.auto_add,
            active: !!b.active,
            remind_minute: b.remind_minute ?? 540,
            loan_amount: b.loan_amount ? String(b.loan_amount) : '',
            interest_rate: b.interest_rate != null ? String(b.interest_rate) : '',
            years: tenure ? String(Math.floor(tenure / 12)) : '',
            months: tenure ? String(tenure % 12) : '',
            first_due: first,
            paid_count: String(b.paid_count ?? 0),
            // not saved yet (EMI added before): about a month before the first EMI
            bought_on: b.bought_on ?? dayjs(first).subtract(1, 'month').valueOf(),
            down_payment: b.down_payment ? String(b.down_payment) : '',
            sms_sender: b.sms_sender ?? '',
            sms_ref: b.sms_ref ?? '',
          }
        : {
            kind: k,
            title: '',
            amount: '',
            type: 'expense',
            category_id: k === 'emi' ? emiCat : (data?.cats.find((c) => c.name === 'Bills & Utilities')?.id ?? null),
            account_id: cardId ?? data?.accs[0]?.id ?? null,
            frequency: 'monthly',
            next_date: dayjs().add(1, 'month').startOf('day').hour(9).valueOf(),
            remind_days_before: 1,
            remind_minute: 540,
            auto_add: false,
            active: true,
            notification_id: null,
            loan_amount: '',
            interest_rate: '',
            years: '',
            months: '',
            first_due: first,
            paid_count: '',
            bought_on: dayjs().startOf('day').hour(9).valueOf(),
            down_payment: '',
            sms_sender: '',
            sms_ref: '',
          },
    );
  };

  const [openedCard, setOpenedCard] = useState<string>();
  if (emiCard && emiCard !== openedCard && data?.accs.some(a => a.type === 'card' && a.id === emiCard)) {
    setOpenedCard(emiCard);
    open(undefined, 'emi', emiCard);
  }
  const [openedEdit, setOpenedEdit] = useState<string>();
  const toEdit = edit && edit !== openedEdit ? data?.bills.find((b) => b.id === edit) : undefined;
  if (edit && toEdit) {
    setOpenedEdit(edit);
    open(toEdit);
  }
  /** the editor closed: from a loan page, back to it */
  const closeEditor = () => {
    setDraft(null);
    if (edit && router.canGoBack()) router.back();
  };

  const showSaved = async (id: string, closed: boolean) => {
    const saved = (await listRecurring(db)).find(b => b.id === id);
    if (!saved) return;
    const label = saved.kind === 'emi' ? 'EMI' : 'Bill';
    if (closed) return toast('Loan saved · all EMIs paid');
    if (!saved.active) return toast(`${label} saved · paused`);
    if (!saved.notification_id) {
      if (!dayjs(billRemindAt(saved.next_date, saved.remind_days_before, saved.remind_minute)).isAfter(dayjs())) {
        return toast(`${label} saved. The reminder time has passed. Choose a future time for an alert.`, 'info');
      }
      if (Platform.OS === 'web') return toast(`${label} saved without a phone alert.`, 'info');
      return Alert.alert(`${label} saved without an alert`, 'Check notification permissions, then save again.', [
        { text: 'Close', style: 'cancel' },
        { text: 'Open settings', onPress: () => Linking.openSettings().catch(() => toast('Open your phone settings', 'info')) },
      ]);
    }
    toast(`${label} saved · reminder ${lowerFirst(remindText(saved.remind_days_before, saved.remind_minute ?? 540))}`);
  };

  const save = async () => {
    if (!draft) return;
    if (!draft.title.trim()) return toast(draft.kind === 'emi' ? 'Name the loan (e.g. Bike loan)' : 'Title needed', 'error');
    if (draft.kind === 'emi') {
      const { months, emi } = draftEmi(draft);
      if (!months) return toast('Enter a tenure of 1 to 1,200 months', 'error');
      if (!whole(draft.paid_count) || int(draft.paid_count) > months) return toast(`Enter 0 to ${months} paid EMIs`, 'error');
      if (draft.interest_rate.trim() && (!/^\d*\.?\d+$/.test(draft.interest_rate.trim()) || !Number.isFinite(Number(draft.interest_rate)))) return toast('Enter a valid annual interest rate', 'error');
      if (draft.amount.trim() && !num(draft.amount)) return toast('Enter a positive EMI or clear it to calculate', 'error');
      if (draft.loan_amount.trim() && !num(draft.loan_amount)) return toast('Check the loan amount', 'error');
      if (draft.down_payment.trim() && (evalAmount(draft.down_payment) ?? -1) < 0) return toast('Check the down payment', 'error');
      if (!emi) return toast('Enter the EMI, or the loan amount and interest rate', 'error');
      if (dayjs(draft.bought_on).startOf('day').valueOf() > draft.first_due) return toast('Bought on should be before the first EMI date', 'error');
      if (num(draft.loan_amount) && emi * months + finalAdjustment(num(draft.loan_amount), emi, months) + 0.001 < num(draft.loan_amount)) return toast(`${months} EMIs of ${fmt(emi)} do not cover the loan amount: check the EMI or tenure`, 'error');
      const paid = int(draft.paid_count);
      const principal = num(draft.loan_amount) || null;
      const rate = draft.interest_rate.trim() ? Number(draft.interest_rate) || 0 : principal ? rateForEmi(principal, emi, months) : null;
      const done = paid >= months;
      const old = all.find(b => b.id === draft.id);
      const history = old ? await listBillPayments(db, old.id) : [];
      if (old && history.length && (old.first_due !== draft.first_due || old.paid_count !== paid || old.tenure_months !== months)) {
        return toast('This loan has linked payments. Use its schedule to change payments.', 'error');
      }
      const id = await saveBill(db, {
        id: draft.id,
        kind: 'emi',
        title: draft.title,
        amount: emi,
        type: 'expense',
        category_id: draft.category_id,
        account_id: draft.account_id,
        frequency: 'monthly',
        next_date: old && history.length ? old.next_date : emiNextDate(draft.first_due, paid),
        first_due: draft.first_due,
        tenure_months: months,
        paid_count: paid,
        loan_amount: principal,
        interest_rate: rate,
        bought_on: draft.bought_on,
        down_payment: num(draft.down_payment) || null,
        sms_sender: draft.sms_sender,
        sms_ref: draft.sms_ref,
        remind_days_before: draft.remind_days_before,
        remind_minute: draft.remind_minute,
        auto_add: draft.auto_add ? 1 : 0,
        active: draft.active && !done ? 1 : 0,
        notification_id: draft.notification_id,
      });
      closeEditor();
      return showSaved(id, done);
    }
    const amount = num(draft.amount);
    if (!amount) return toast('Title and amount needed', 'error');
    const id = await saveBill(db, {
      id: draft.id,
      kind: 'bill',
      title: draft.title,
      amount,
      type: draft.type,
      category_id: draft.category_id,
      account_id: draft.account_id,
      frequency: draft.frequency,
      next_date: draft.next_date,
      remind_days_before: draft.remind_days_before,
      remind_minute: draft.remind_minute,
      auto_add: draft.auto_add ? 1 : 0,
      active: draft.active ? 1 : 0,
      notification_id: draft.notification_id,
    }, draft.originalDue);
    closeEditor();
    await showSaved(id, false);
  };

  const dueLine = (b: Recurring) => {
    const overdue = b.active && b.next_date < now;
    const days = dayjs(b.next_date).startOf('day').diff(dayjs(now).startOf('day'), 'day');
    return (
      <T v="small" color={overdue ? t.danger : undefined}>
        {[b.kind === 'emi' ? 'Next EMI' : FREQUENCIES.find((f) => f.key === b.frequency)?.label, `${overdue ? 'overdue since ' : b.kind === 'emi' ? '' : 'next '}${dayjs(b.next_date).format('D MMM YYYY')}`].join(' · ')}
        {!overdue && b.active ? ` (${days === 0 ? 'today' : `in ${days}d`})` : ''}
        {b.auto_add ? ' · auto-add' : ''}
      </T>
    );
  };

  const payButtons = (b: Recurring) =>
    b.active ? (
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Mark paid" icon="check" small style={{ flex: 1 }} onPress={() => pay(b)} />
        <Button title="Skip" small variant="secondary" style={{ flex: 1 }} onPress={() => skipRecurring(db, b)} />
      </View>
    ) : null;

  const stat = (label: string, value: string, color?: string) => (
    <View key={label} style={{ width: '50%', paddingVertical: 4, paddingRight: 8 }}>
      <T v="tiny">{label}</T>
      <T v="label" color={color}>
        {value}
      </T>
    </View>
  );

  const d = draft;
  const preview = d?.kind === 'emi' ? draftEmi(d) : null;
  const previewInfo = preview && preview.emi && preview.months ? loanInfo({ emi: preview.emi, months: preview.months, paid: Math.min(preview.months, int(d!.paid_count)), principal: num(d!.loan_amount) || null, yearlyRate: d!.interest_rate.trim() ? Number(d!.interest_rate) || 0 : null, down: num(d!.down_payment) }) : null;
  const dueByNow = d?.kind === 'emi' ? emisDueBy(d.first_due, dayjs(now).endOf('day').valueOf()) : 0;
  // the next reminder, from the due date + reminder day / time (bills: next due; EMI: next unpaid EMI)
  const original = d?.id ? all.find(b => b.id === d.id) : null;
  const unchanged = original && d && original.first_due === d.first_due && original.paid_count === int(d.paid_count);
  const draftDue = d?.kind === 'emi' && !unchanged
    ? emiNextDate(d.first_due, Math.min(preview?.months ?? 0, int(d.paid_count)))
    : d?.next_date ?? 0;
  const remindAt = d ? billRemindAt(draftDue, d.remind_days_before, d.remind_minute) : 0;

  return (
    <Screen>
      <Card style={{ gap: 4 }}>
        <T v="small">{loansOnly ? 'Monthly EMIs' : billsOnly ? 'Monthly recurring expenses' : 'Committed every month'}</T>
        <T v="title">{fmt(monthlyTotal)}</T>
        <T v="small">
          {all.filter((b) => b.active).length} active{loansOnly ? ` · ${fmt(loans.left)} still to pay` : billsOnly ? '' : ` · ${fmt(emiTotal)} in EMIs`}
        </T>
      </Card>

      {data && all.length === 0 ? (
        loansOnly ? <EmptyState icon="bank-outline" title="No loans yet" subtitle="Add your first loan to track EMIs, interest and payment reminders." />
          : <EmptyState icon="calendar-clock" title="No bills yet" subtitle="Track rent, utilities and subscriptions with recurring reminders." />
      ) : null}

      {emis.length && !loansOnly ? (
        <View style={{ gap: 2 }}>
          <SectionTitle title="Loans & EMIs" />
          {loans.count ? (
            <T v="small">
              {loans.count} open loan{loans.count > 1 ? 's' : ''} · {fmt(loans.perMonth)} a month · {fmt(loans.left)} still to pay
            </T>
          ) : null}
        </View>
      ) : null}
      {emis.map((b) => (
        <EmiCard
          key={b.id}
          bill={b}
          now={now}
          reminder={b.active ? emiReminderLine(b, now) : null}
          onEdit={() => open(b)}
          onPay={() => pay(b)}
          onSchedule={() => setScheduleId(b.id)}
          onOpen={() => router.push({ pathname: '/loan', params: { id: b.id } })}
        />
      ))}

      {bills.length && emis.length ? <SectionTitle title="Bills & subscriptions" /> : null}
      {bills.map((b) => (
        <Card key={b.id} style={{ gap: 10, opacity: b.active ? 1 : 0.55 }} onPress={() => open(b)}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <IconCircle icon={b.category_icon ?? 'calendar-clock'} color={b.category_color ?? t.primary} />
            <View style={{ flex: 1 }}>
              <T v="label">{b.title}</T>
              {dueLine(b)}
            </View>
            <T v="h2" color={b.type === 'income' ? t.income : t.text}>
              {fmt(b.amount)}
            </T>
          </View>
          {payButtons(b)}
        </Card>
      ))}

      <View style={{ flexDirection: 'row', gap: 8 }}>
        {!loansOnly ? <Button title="Add bill" icon="plus" variant="gradient" style={{ flex: 1 }} onPress={() => open(undefined, 'bill')} /> : null}
        {!billsOnly ? <Button title="Add loan EMI" icon="bank-plus" variant={loansOnly ? 'gradient' : 'secondary'} style={{ flex: 1 }} onPress={() => open(undefined, 'emi')} /> : null}
      </View>

      <Sheet visible={!!d} onClose={() => setDraft(null)} title={d?.id ? (d.kind === 'emi' ? 'Edit loan EMI' : 'Edit bill') : d?.kind === 'emi' ? 'New loan EMI' : 'New bill'}>
        {d && data ? (
          <>
            {d.kind === 'emi' ? (
              <>
                <Input label="Loan name" value={d.title} onChangeText={(v) => setDraft({ ...d, title: v })} placeholder="Bike loan, Home loan, Mobile EMI" />
                <DateTimeField label="Bought on (loan taken)" value={d.bought_on} onChange={(v) => setDraft({ ...d, bought_on: v })} showTime={false} />
                <Input
                  label="Down payment (optional)"
                  icon="cash-multiple"
                  value={d.down_payment}
                  onChangeText={(v) => setDraft({ ...d, down_payment: v })}
                  keyboardType="decimal-pad"
                  placeholder="Paid up front, e.g. 25000"
                />
                <Input label="Loan amount (optional)" icon="cash" value={d.loan_amount} onChangeText={(v) => setDraft({ ...d, loan_amount: v })} keyboardType="decimal-pad" placeholder="e.g. 100000" />
                <Input label="Interest rate % a year (optional)" icon="percent" value={d.interest_rate} onChangeText={(v) => setDraft({ ...d, interest_rate: v })} keyboardType="decimal-pad" placeholder="e.g. 10.5" />
                <T v="small">Tenure</T>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ flex: 1 }}>
                    <Input label="Years" value={d.years} onChangeText={(v) => setDraft({ ...d, years: v })} keyboardType="number-pad" placeholder="3" />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Input label="Months" value={d.months} onChangeText={(v) => setDraft({ ...d, months: v })} keyboardType="number-pad" placeholder="0" />
                  </View>
                </View>
                {!preview?.months && (d.years || d.months) ? <T v="small" color={t.danger}>Enter a total tenure of 1 to 1,200 months.</T> : null}
                <Input
                  label="EMI per month"
                  icon="calendar-month"
                  value={d.amount}
                  onChangeText={(v) => setDraft({ ...d, amount: v })}
                  keyboardType="decimal-pad"
                  placeholder={preview?.calc ? `${preview.calc} (worked out)` : 'e.g. 3450'}
                />
                {preview?.calc && Math.abs(preview.calc - preview.typed) > 0.005 ? (
                  <ChipRow>
                    <Chip label={`Use ${fmt(preview.calc)} (from loan, rate, tenure)`} icon="calculator-variant-outline" onPress={() => setDraft({ ...d, amount: String(preview.calc) })} />
                  </ChipRow>
                ) : null}
                {previewInfo?.rateDiffers ? (
                  <T v="tiny">
                    Your EMI {fmt(previewInfo.emi)} works out to {previewInfo.rate}% a year (the bank&apos;s EMI can have insurance or fees in it). Interest and the schedule follow the EMI you pay.
                  </T>
                ) : null}
                <DateTimeField label="First EMI date" value={d.first_due} onChange={(v) => setDraft({ ...d, first_due: v })} showTime={false} />
                <Input label="EMIs already paid" icon="check-all" value={d.paid_count} onChangeText={(v) => setDraft({ ...d, paid_count: v })} keyboardType="number-pad" placeholder="0" />
                {dueByNow > 0 && int(d.paid_count) !== Math.min(dueByNow, preview?.months || dueByNow) ? (
                  <ChipRow>
                    <Chip
                      label={`${Math.min(dueByNow, preview?.months || dueByNow)} paid till today (from the first EMI date)`}
                      icon="calendar-check"
                      onPress={() => setDraft({ ...d, paid_count: String(Math.min(dueByNow, preview?.months || dueByNow)) })}
                    />
                  </ChipRow>
                ) : null}
                {previewInfo ? (
                  <Card style={{ gap: 6 }}>
                    <T v="label">
                      {fmt(previewInfo.emi)} × {previewInfo.months} months
                    </T>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
                      {previewInfo.price != null ? stat('Price (loan + down payment)', fmt(previewInfo.price)) : null}
                      {previewInfo.down ? stat('All EMIs', fmt(previewInfo.totalCost)) : null}
                      {stat(previewInfo.down ? 'Total cost (down + EMIs)' : 'Total cost', fmt(previewInfo.totalPay))}
                      {num(d.loan_amount) ? stat('Total interest', fmt(previewInfo.totalInterest), t.expense) : null}
                      {stat('Months done', `${previewInfo.paid}`)}
                      {stat('Months left', `${previewInfo.left}`)}
                      {stat('Ends', dayjs(emiNextDate(d.first_due, Math.max(0, previewInfo.months - 1))).format('MMM YYYY'))}
                      {num(d.loan_amount) && !d.interest_rate.trim() && rateForEmi(num(d.loan_amount), previewInfo.emi, previewInfo.months)
                        ? stat('Interest rate (worked out)', `${rateForEmi(num(d.loan_amount), previewInfo.emi, previewInfo.months)}% a year`)
                        : null}
                    </View>
                  </Card>
                ) : null}
                <View style={{ gap: 6 }}>
                  <T v="label">Lender SMS (optional)</T>
                  <T v="tiny">L&T, Bajaj… send “EMI will be processed on…” and “EMI received”. Set their sender so the notice shows under this loan (not as a spend) and “received” marks the EMI paid. The bank debit SMS stays the payment.</T>
                  <Input label="SMS sender ID" icon="message-text-outline" value={d.sms_sender} onChangeText={(v) => setDraft({ ...d, sms_sender: v.toUpperCase() })} autoCapitalize="characters" placeholder="e.g. LNTFIN" />
                  {data.loanSenders?.length ? (
                    <ChipRow>
                      {data.loanSenders.map((k) => (
                        <Chip key={k} label={k} icon={d.sms_sender === k ? 'check' : 'message-outline'} selected={d.sms_sender === k} onPress={() => setDraft({ ...d, sms_sender: d.sms_sender === k ? '' : k })} />
                      ))}
                    </ChipRow>
                  ) : null}
                  <Input label="Loan number (last digits, if you have 2 loans there)" icon="pound" value={d.sms_ref} onChangeText={(v) => setDraft({ ...d, sms_ref: v })} autoCapitalize="characters" placeholder="e.g. 052556" />
                </View>
              </>
            ) : (
              <>
                <Segmented
                  value={d.type}
                  onChange={(v) => setDraft({ ...d, type: v, category_id: null })}
                  options={[
                    { key: 'expense', label: 'Bill / expense', color: t.expense },
                    { key: 'income', label: 'Income (salary…)', color: t.income },
                  ]}
                />
                <Input label="Title" value={d.title} onChangeText={(v) => setDraft({ ...d, title: v })} placeholder="Rent, EB bill, Netflix" />
                <Input label="Amount" value={d.amount} onChangeText={(v) => setDraft({ ...d, amount: v })} keyboardType="decimal-pad" />
                <T v="small">Repeats</T>
                <ChipRow>
                  {FREQUENCIES.map((f) => (
                    <Chip key={f.key} label={f.label} selected={d.frequency === f.key} onPress={() => setDraft({ ...d, frequency: f.key })} />
                  ))}
                </ChipRow>
                <T v="small">Next due</T>
                <DateTimeField value={d.next_date} onChange={(v) => setDraft({ ...d, next_date: v })} showTime={false} />
              </>
            )}

            <T v="small">Remind me</T>
            <ChipRow>
              {[0, 1, 2, 3, 5, 7].map((n) => (
                <Chip key={n} label={n === 0 ? 'On the due date' : `${n} day${n > 1 ? 's' : ''} before`} selected={d.remind_days_before === n} onPress={() => setDraft({ ...d, remind_days_before: n })} />
              ))}
            </ChipRow>
            {/* pick the exact date & time of the next reminder: the same day-offset and time repeat every month */}
            <DateTimeField
              label="Reminder date & time"
              value={remindAt}
              onChange={(v) => {
                const daysBefore = Math.max(0, dayjs(draftDue).startOf('day').diff(dayjs(v).startOf('day'), 'day'));
                setDraft({ ...d, remind_days_before: daysBefore, remind_minute: minuteOf(v) });
              }}
            />
            <T v="tiny">
              {remindText(d.remind_days_before, d.remind_minute)}, every {d.kind === 'emi' || d.frequency === 'monthly' ? 'month' : (FREQUENCIES.find((f) => f.key === d.frequency)?.label.toLowerCase() ?? 'time')}. Next: {dayjs(remindAt).format('ddd, D MMM YYYY · h:mm A')}
            </T>

            <T v="small">Category</T>
            <CategoryGrid key={d.type} categories={data.cats.filter((c) => c.type === (d.kind === 'emi' ? 'expense' : d.type))} value={d.category_id} onChange={(id) => setDraft({ ...d, category_id: id })} />
            <T v="small">{d.kind === 'emi' ? 'Paid from' : 'Account'}</T>
            <ChipRow>
              {data.accs.map((a) => (
                <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={d.account_id === a.id} onPress={() => setDraft({ ...d, account_id: a.id })} />
              ))}
            </ChipRow>
            <SwitchRow icon="robot-outline" title="Add transaction automatically on due date" subtitle="Turn off if bank SMS already records it" value={d.auto_add} onChange={(v) => setDraft({ ...d, auto_add: v })} />
            <SwitchRow icon="power" title="Active" value={d.active} onChange={(v) => setDraft({ ...d, active: v })} />
            <Button title="Save" variant="gradient" onPress={() => save().catch(e => toast(e.message, 'error'))} />
            {d.id ? (
              <Button
                title="Delete"
                variant="danger"
                onPress={() =>
                  Alert.alert(d.kind === 'emi' ? 'Delete this loan EMI?' : 'Delete bill?', 'Entries already in Activity stay.', [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete',
                      style: 'destructive',
                      onPress: async () => {
                        await cancelNotification(d.notification_id);
                        await deleteRecurring(db, d.id!);
                        setDraft(null);
                        // from a loan page: that loan is gone, so back to the list there
                        if (edit && router.canGoBack()) router.back();
                      },
                    },
                  ])
                }
              />
            ) : null}
          </>
        ) : null}
      </Sheet>

      {(() => {
        const sb = all.find((b) => b.id === scheduleId);
        return (
          <Sheet visible={!!sb} onClose={() => setScheduleId(null)} title={sb ? `${sb.title} · schedule` : undefined}>
            {sb ? (
              <EmiSchedule
                bill={sb}
                payments={payments}
                now={now}
                onPay={() => pay(sb)}
                onOpen={(id) => {
                  setScheduleId(null);
                  router.push({ pathname: '/transaction/[id]', params: { id } });
                }}
              />
            ) : null}
          </Sheet>
        );
      })()}
    </Screen>
  );
}
