import dayjs from 'dayjs';
import type { SQLiteDatabase } from 'expo-sqlite';
import { claimTxnForBill, findBillTwins, isTombstoned, listRecurring, saveRecurring, saveTxn, txnExists } from '@/db/repo';
import type { Frequency, Recurring } from '@/db/types';
import { write } from '@/db/write';
import { bumpData } from '@/store/dataVersion';
import { randomUUID } from 'expo-crypto';
import { emiDueDate, finalAdjustment, installmentAmount, installmentNumber, MAX_EMI_MONTHS } from './emi';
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
  if (title.trim() && title.trim().toLowerCase() === text.trim().toLowerCase()) return true;
  const words = title.toLowerCase().split(/[^a-z0-9]+/);
  return words.some(w => w.length >= 3 && !['loan','emi','bill','bills','monthly','payment','the','for','and','new','home','card','bank','autopay','mandate','nach'].includes(w)
    && text.toLowerCase().split(/[^a-z0-9]+/).includes(w));
}

type Payment = { fromTxnId?: string; auto?: boolean; skip?: boolean };

/** Compare against the latest committed occurrence, then post and advance together. */
async function post(db: SQLiteDatabase, snapshot: Recurring, paidAt: number, opts: Payment) {
  return write(db, () => postInTransaction(db, snapshot, paidAt, opts));
}

/** Caller owns the write transaction and refreshes reminders after commit. */
export async function postInTransaction(db: SQLiteDatabase, snapshot: Recurring, paidAt: number, opts: Payment) {
  const r = await db.getFirstAsync<Recurring>('SELECT * FROM recurring WHERE id=?', [snapshot.id]);
  if (!r?.active || r.next_date !== snapshot.next_date || r.amount !== snapshot.amount || r.account_id !== snapshot.account_id || (opts.auto && !r.auto_add)) return null;
  if (isEmi(r) && (opts.skip || (r.paid_count ?? 0) >= r.tenure_months! || installmentAmount(r) !== installmentAmount(snapshot))) return null;
  const key = `rec-${r.id}-${r.next_date}`;
  const skipKey = (due: number) => `skip-${r.id}-${due}`;
  if (opts.skip) {
    // A skipped occurrence is distinct from a deleted payment and survives backup/restore.
    await db.runAsync('INSERT OR REPLACE INTO sync_tombstones(id,at) VALUES(?,?)', [skipKey(r.next_date), paidAt]);
  } else if (!isEmi(r)) {
    await db.runAsync('DELETE FROM sync_tombstones WHERE id=?', [skipKey(r.next_date)]);
  }
  const deleted = await isTombstoned(db, key);
  if (opts.auto && deleted && isEmi(r)) return null;
  const existing = await db.getFirstAsync('SELECT 1 FROM transactions WHERE recurring_id=? AND recurring_due=?', [r.id, r.next_date]);
  const record = !opts.skip && !existing && !(opts.auto && (deleted || await txnExists(db, key)));
  const amount = installmentAmount(r);
  if (isEmi(r) && (!Number.isFinite(amount) || amount <= 0)) throw new Error('Check the loan amount, EMI and tenure.');
  let added = false;
  if (record) {
    const from = opts.fromTxnId;
    if (from) await claimTxnForBill(db, from, { ...r, amount });
    else {
      const number = installmentNumber(r);
      const source = r.account_id
        ? await db.getFirstAsync<{ type: string }>('SELECT type FROM accounts WHERE id=?', [r.account_id])
        : null;
      await saveTxn(db, {
        payment_mode: source?.type === 'cash' || source?.type === 'card' ? source.type : 'other',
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
  const advance = (due: number) => isEmi(r) && r.first_due
    ? emiDueDate(r.first_due, installmentNumber({ ...r, next_date: due }))
    : advanceDate(due, r.frequency, r.due_day);
  let next = closed && r.first_due ? emiDueDate(r.first_due, r.tenure_months!) : advance(r.next_date);
  // Replaying an earlier payment must preserve later paid EMIs and skipped bills.
  while (!closed && (isEmi(r)
    ? await db.getFirstAsync('SELECT 1 FROM transactions WHERE recurring_id=? AND recurring_due=?', [r.id, next])
    : await isTombstoned(db, skipKey(next)))) {
    next = advance(next);
  }
  const bill = { ...r, next_date: next, paid_count: paid, active: closed ? 0 : r.active };
  await saveRecurring(db, bill, true);
  return { closed, paid, added, bill };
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
export async function saveBill(db: SQLiteDatabase, r: Partial<Recurring> & { title: string; amount: number; next_date: number }, originalDue?: number) {
  if (r.kind === 'emi') {
    r = { ...r, amount: Math.round(r.amount * 100) / 100 };
    const months = r.tenure_months ?? 0;
    const paid = r.paid_count ?? 0;
    if (!Number.isSafeInteger(months) || months < 1 || months > MAX_EMI_MONTHS) throw new Error('Invalid loan tenure');
    if (!Number.isSafeInteger(paid) || paid < 0 || paid > months) throw new Error('Check the number of paid EMIs');
    if (![r.loan_amount ?? 0, r.interest_rate ?? 0, r.down_payment ?? 0].every(n => Number.isFinite(n) && n >= 0)) throw new Error('Check the loan amount, down payment and interest rate');
    const adjustment = finalAdjustment(r.loan_amount, r.amount, months);
    if (!Number.isSafeInteger(Math.round(r.amount * months * 100)) || r.amount < 0.01 || r.amount + adjustment < 0.005 ||
        Math.round((r.amount * months + adjustment) * 100) < Math.round((r.loan_amount ?? 0) * 100)) {
      throw new Error('Check the EMI and tenure. Each payment must be positive and together cover the loan.');
    }
    r = { ...r, frequency: 'monthly', type: 'expense', active: paid === months ? 0 : r.active };
  }
  const id = await write(db, async () => {
    const old = r.id ? await db.getFirstAsync<Recurring>('SELECT * FROM recurring WHERE id=?', [r.id]) : null;
    if (originalDue !== undefined && old?.next_date !== originalDue) {
      throw new Error('The bill changed while editing. Reopen it to review the latest due date.');
    }
    if (old?.kind === 'emi' && await db.getFirstAsync('SELECT 1 FROM transactions WHERE recurring_id=? LIMIT 1', [old.id])) {
      if (r.kind !== 'emi' || r.amount !== old.amount || r.first_due !== old.first_due || r.next_date !== old.next_date ||
          r.tenure_months !== old.tenure_months || r.paid_count !== old.paid_count ||
          finalAdjustment(r.loan_amount, r.amount, r.tenure_months!) !== finalAdjustment(old.loan_amount, old.amount, old.tenure_months!)) {
        throw new Error('This loan has linked payments. Check its schedule before changing the amount or dates.');
      }
    }
    const due = r.kind === 'emi' && r.first_due ? r.first_due : r.next_date;
    const dueDay = old?.next_date === r.next_date && r.kind !== 'emi' ? old.due_day : dayjs(due).date();
    return saveRecurring(db, { ...r, id: r.id ?? randomUUID(), due_day: dueDay, notification_id: old?.notification_id ?? null }, true);
  });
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
        // An unrelated named debit for the same amount must not block the schedule.
        if (named.length > 1 || (!named.length && twins.some(t => !t.merchant?.trim()))) break;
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
