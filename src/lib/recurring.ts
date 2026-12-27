import dayjs from 'dayjs';
import type { SQLiteDatabase } from 'expo-sqlite';
import { claimTxnForBill, findBillTwins, isTombstoned, listRecurring, saveRecurring, saveTxn, txnExists } from '@/db/repo';
import type { Frequency, Recurring } from '@/db/types';
import { cancelNotification, scheduleBillReminder } from './notify';

export const FREQUENCIES: { key: Frequency; label: string }[] = [
  { key: 'daily', label: 'Daily' },
  { key: 'weekly', label: 'Weekly' },
  { key: 'monthly', label: 'Monthly' },
  { key: 'yearly', label: 'Yearly' },
];

const UNIT: Record<Frequency, dayjs.ManipulateType> = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' };

/** One period later. Monthly / yearly bills keep their due day: 31 Jan → 28 Feb → 31 Mar (not 28 Mar). */
export function advanceDate(ms: number, f: Frequency, dueDay?: number | null) {
  const next = dayjs(ms).add(1, UNIT[f]);
  if (!dueDay || (f !== 'monthly' && f !== 'yearly')) return next.valueOf();
  return next.date(Math.min(dueDay, next.daysInMonth())).valueOf();
}

const isEmi = (r: Pick<Recurring, 'kind' | 'tenure_months'>) => r.kind === 'emi' && !!r.tenure_months;

/** Moves to `nextDate`; `paidOne` = one more EMI paid (the loan closes after its last EMI: no more reminders). */
async function reschedule(db: SQLiteDatabase, r: Recurring, nextDate: number, paidOne = false) {
  await cancelNotification(r.notification_id);
  const paid = (r.paid_count ?? 0) + (paidOne && isEmi(r) ? 1 : 0);
  const closed = isEmi(r) && paid >= (r.tenure_months ?? 0);
  const next = { ...r, next_date: nextDate, paid_count: paid, active: closed ? 0 : r.active };
  const notificationId = next.active ? await scheduleBillReminder(next) : null;
  await saveRecurring(db, { ...next, notification_id: notificationId });
  return { closed, paid };
}

/**
 * "Mark as paid": records the transaction and moves the bill to its next date. `fromTxnId` = the bank-SMS entry of
 * this payment already in Activity (see findBillTwins): it is used instead of adding the money again.
 */
export async function markRecurringPaid(db: SQLiteDatabase, r: Recurring, paidAt = Date.now(), opts: { fromTxnId?: string } = {}) {
  if (opts.fromTxnId) await claimTxnForBill(db, opts.fromTxnId, r);
  else
    await saveTxn(db, {
      type: r.type,
      amount: r.amount,
      category_id: r.category_id,
      account_id: r.account_id,
      date: paidAt,
      note: isEmi(r) ? `${r.title} · EMI ${(r.paid_count ?? 0) + 1} of ${r.tenure_months}` : r.title,
      merchant: r.title,
      source: 'recurring',
    });
  return reschedule(db, r, advanceDate(r.next_date, r.frequency, r.due_day), true);
}

export async function skipRecurring(db: SQLiteDatabase, r: Recurring) {
  await reschedule(db, r, advanceDate(r.next_date, r.frequency, r.due_day));
}

/** The date of the next unpaid EMI: the first EMI date moved on `paid` months (keeps the due day). */
export function emiNextDate(firstDue: number, paid: number) {
  const day = dayjs(firstDue).date();
  let d = firstDue;
  for (let i = 0; i < paid; i++) d = advanceDate(d, 'monthly', day);
  return d;
}

/** Saves a bill and (re)schedules its reminder. */
export async function saveBill(db: SQLiteDatabase, r: Partial<Recurring> & { title: string; amount: number; next_date: number }) {
  await cancelNotification(r.notification_id);
  const notificationId = (r.active ?? 1)
    ? await scheduleBillReminder({
        id: r.id,
        title: r.title,
        amount: r.amount,
        next_date: r.next_date,
        remind_days_before: r.remind_days_before ?? 1,
        kind: r.kind,
        paid_count: r.paid_count,
        tenure_months: r.tenure_months,
        remind_minute: r.remind_minute,
      })
    : null;
  // the date the user picked sets the day it is due every month / year (an EMI: its first EMI date)
  return saveRecurring(db, { ...r, due_day: dayjs(r.kind === 'emi' && r.first_due ? r.first_due : r.next_date).date(), notification_id: notificationId });
}

/** On app open: auto-add due bills that have auto_add on (catches up missed periods). */
let running: Promise<number> | null = null;

/**
 * Adds due auto-add bills. Safe to call from several places at once (app open + pull-to-refresh):
 * concurrent calls share one run, and each bill date has a fixed id, so a run cut short
 * (app closed before the bill moved to its next date) never adds it twice.
 */
export function processDueRecurring(db: SQLiteDatabase): Promise<number> {
  running ??= runDue(db).finally(() => {
    running = null;
  });
  return running;
}

async function runDue(db: SQLiteDatabase) {
  const now = Date.now();
  const list = await listRecurring(db);
  let added = 0;
  for (const r of list) {
    if (!r.active || !r.auto_add || r.next_date > now) continue;
    let next = r.next_date;
    let guard = 0;
    let paid = r.paid_count ?? 0;
    while (next <= now && guard++ < 60) {
      if (isEmi(r) && paid >= (r.tenure_months ?? 0)) break;
      const id = `rec-${r.id}-${next}`;
      // the bank SMS of this payment is already in Activity: it is the payment, do not add it again
      const fromSms = (await findBillTwins(db, { ...r, next_date: next }, next)).length > 0;
      if (!fromSms && !(await txnExists(db, id)) && !(await isTombstoned(db, id))) {
        const note = isEmi(r) ? `${r.title} · EMI ${paid + 1} of ${r.tenure_months}` : r.title;
        await saveTxn(db, { id, type: r.type, amount: r.amount, category_id: r.category_id, account_id: r.account_id, date: next, note, merchant: r.title, source: 'recurring' }, { silent: true });
        added++;
      }
      paid++;
      next = advanceDate(next, r.frequency, r.due_day);
    }
    // paid_count first, then reschedule closes the loan after its last EMI
    await reschedule(db, { ...r, paid_count: isEmi(r) ? paid - 1 : r.paid_count }, next, isEmi(r));
  }
  return added;
}
