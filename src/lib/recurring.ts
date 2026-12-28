import dayjs from 'dayjs';
import type { SQLiteDatabase } from 'expo-sqlite';
import { claimTxnForBill, findBillTwins, isTombstoned, listRecurring, saveRecurring, saveTxn, txnExists } from '@/db/repo';
import type { Frequency, Recurring } from '@/db/types';
import { write } from '@/db/write';
import { bumpData } from '@/store/dataVersion';
import { randomUUID } from 'expo-crypto';
import { emiDueDate, installmentAmount, installmentNumber, MAX_EMI_MONTHS } from './emi';
import { cancelNotification, scheduleBillReminder, scheduledReminderIds, syncLendReminder } from './notify';

export { installmentAmount };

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

export function billNameMatches(title: string, text: string) {
  const words = title.toLowerCase().split(/[^a-z0-9]+/);
  return words.some(w => w.length >= 3 && !['loan','emi','bill','bills','monthly','payment','the','for','and','new','home','card'].includes(w)
    && text.toLowerCase().split(/[^a-z0-9]+/).includes(w));
}

type Payment = { fromTxnId?: string; auto?: boolean; skip?: boolean };

/** Compare against the latest committed occurrence, then post and advance together. */
async function post(db: SQLiteDatabase, snapshot: Recurring, paidAt: number, opts: Payment) {
  return write(db, async () => {
    const r = await db.getFirstAsync<Recurring>('SELECT * FROM recurring WHERE id=?', [snapshot.id]);
    if (!r?.active || r.next_date !== snapshot.next_date || r.amount !== snapshot.amount || r.account_id !== snapshot.account_id || (opts.auto && !r.auto_add)) return null;
    const key = `rec-${r.id}-${r.next_date}`;
    const deleted = await isTombstoned(db, key);
    if (opts.auto && deleted && isEmi(r)) return null;
    const existing = await db.getFirstAsync('SELECT 1 FROM transactions WHERE recurring_id=? AND recurring_due=?', [r.id, r.next_date]);
    const record = !opts.skip && !existing && !(opts.auto && (deleted || await txnExists(db, key)));
    const amount = installmentAmount(r);
    let added = false;
    if (record) {
      const from = opts.fromTxnId;
      if (from) await claimTxnForBill(db, from, { ...r, amount });
      else {
        const number = installmentNumber(r);
        await saveTxn(db, {
          id: opts.auto ? key : undefined, type: r.type, amount, category_id: r.category_id, account_id: r.account_id,
          date: paidAt, note: isEmi(r) ? `${r.title} · EMI ${number} of ${r.tenure_months}` : r.title,
          merchant: r.title, source: 'recurring', recurring_id: r.id, recurring_due: r.next_date,
        }, { silent: true });
        added = true;
      }
      if (deleted) await db.runAsync('DELETE FROM sync_tombstones WHERE id=?', [key]);
    }
    const paid = (r.paid_count ?? 0) + Number(isEmi(r) && record);
    const closed = isEmi(r) && paid >= r.tenure_months!;
    let next = advanceDate(r.next_date, r.frequency, r.due_day);
    // A historical payment was removed. Jump over later installments that are still paid.
    while (isEmi(r) && !closed && await db.getFirstAsync('SELECT 1 FROM transactions WHERE recurring_id=? AND recurring_due=?', [r.id, next])) {
      next = advanceDate(next, r.frequency, r.due_day);
    }
    const bill = { ...r, next_date: next, paid_count: paid, active: closed ? 0 : r.active };
    await saveRecurring(db, bill, true);
    return { closed, paid, added, bill };
  });
}

export async function markRecurringPaid(db: SQLiteDatabase, r: Recurring, paidAt = Date.now(), opts: Payment = {}) {
  const result = await post(db, r, paidAt, opts);
  if (result) await syncBillReminder(db, r.id);
  const current = result?.bill ?? (await listRecurring(db)).find(b => b.id === r.id);
  return { closed: result?.closed ?? !current?.active, paid: current?.paid_count ?? 0, next: current?.next_date, changed: !!result };
}

export async function skipRecurring(db: SQLiteDatabase, r: Recurring) {
  await markRecurringPaid(db, r, Date.now(), { skip: true });
}


/** The date of the next unpaid EMI: the first EMI date moved on `paid` months (keeps the due day). */
export function emiNextDate(firstDue: number, paid: number) {
  return emiDueDate(firstDue, paid);
}

/** Sets the phone reminder of one bill again (its payment was deleted, so it is due again). */
export async function syncBillReminder(db: SQLiteDatabase, id: string | null) {
  if (!id) return null;
  const r = await db.getFirstAsync<Recurring>('SELECT * FROM recurring WHERE id=?', [id]);
  if (!r) return null;
  await cancelNotification(r.notification_id);
  const notificationId = r.active ? await scheduleBillReminder({ ...r, amount: installmentAmount(r) }).catch(() => null) : null;
  const saved = await db.runAsync('UPDATE recurring SET notification_id=? WHERE id=? AND next_date=? AND notification_id IS ?',
    [notificationId, id, r.next_date, r.notification_id]);
  if (!saved.changes) await cancelNotification(notificationId);
  bumpData();
  return saved.changes ? notificationId : null;
}

/** Only refresh changed reminders after a bulk delete commits. */
export async function syncAffectedReminders(db: SQLiteDatabase, affected: { bills: Set<string>; lendings: Set<string> }) {
  for (const id of affected.bills) await syncBillReminder(db, id);
  for (const id of affected.lendings) await syncLendReminder(db, id);
}

/** Saves a bill and (re)schedules its reminder. */
export async function saveBill(db: SQLiteDatabase, r: Partial<Recurring> & { title: string; amount: number; next_date: number }) {
  if (r.kind === 'emi' && (!Number.isSafeInteger(r.tenure_months) || r.tenure_months! < 1 || r.tenure_months! > MAX_EMI_MONTHS)) {
    throw new Error('Invalid loan tenure');
  }
  const old = r.id ? await db.getFirstAsync<Recurring>('SELECT * FROM recurring WHERE id=?', [r.id]) : null;
  const due = r.kind === 'emi' && r.first_due ? r.first_due : r.next_date;
  const dueDay = old?.next_date === r.next_date && r.kind !== 'emi' ? old.due_day : dayjs(due).date();
  const id = await saveRecurring(db, { ...r, id: r.id ?? randomUUID(), due_day: dueDay, notification_id: old?.notification_id ?? null });
  await syncBillReminder(db, id);
  return id;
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
  let added = 0;
  for (const initial of await listRecurring(db)) {
    let r: Recurring = initial;
    let changed = false;
    try {
      for (let i = 0; i < 60 && r.active && r.auto_add && r.next_date <= now; i++) {
        if (isEmi(r) && (r.paid_count ?? 0) >= r.tenure_months!) break;
        const twins = await findBillTwins(db, { ...r, amount: installmentAmount(r) }, r.next_date);
        const named = twins.filter(t => billNameMatches(r.title, t.merchant ?? ''));
        // Ambiguous bank rows need explicit confirmation on the bill screen.
        if (twins.length && named.length !== 1) break;
        const result = await post(db, r, r.next_date, { auto: true, fromTxnId: named[0]?.id });
        if (!result) break;
        changed = true;
        if (result.added) added++;
        r = result.bill;
      }
    } finally {
      if (changed) await syncBillReminder(db, initial.id);
    }
  }
  return added;
}

/**
 * App open: a bill / EMI still not marked paid after its due date whose overdue reminders have all fired gets the
 * next ones (a reminder every day until it is marked paid). Returns how many were set again.
 */
export async function refreshOverdueReminders(db: SQLiteDatabase, now = Date.now()) {
  const waiting = await scheduledReminderIds();
  if (!waiting) return 0;
  const late = await db.getAllAsync<Recurring>("SELECT * FROM recurring WHERE active = 1 AND type = 'expense' AND auto_add = 0 AND frequency IN ('monthly', 'yearly') AND next_date < ?", [now]);
  let n = 0;
  for (const r of late) {
    if ((r.notification_id ?? '').split(',').some((id) => waiting.has(id))) continue;
    if (await syncBillReminder(db, r.id)) n++;
  }
  return n;
}
