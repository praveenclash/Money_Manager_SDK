import dayjs from 'dayjs';
import type { SQLiteDatabase } from 'expo-sqlite';
import { isTombstoned, listRecurring, saveRecurring, saveTxn, txnExists } from '@/db/repo';
import type { Frequency, Recurring } from '@/db/types';
import { cancelNotification, scheduleBillReminder } from './notify';

export const FREQUENCIES: { key: Frequency; label: string }[] = [
  { key: 'daily', label: 'Daily' },
  { key: 'weekly', label: 'Weekly' },
  { key: 'monthly', label: 'Monthly' },
  { key: 'yearly', label: 'Yearly' },
];

const UNIT: Record<Frequency, dayjs.ManipulateType> = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' };

export const advanceDate = (ms: number, f: Frequency) => dayjs(ms).add(1, UNIT[f]).valueOf();

async function reschedule(db: SQLiteDatabase, r: Recurring, nextDate: number) {
  await cancelNotification(r.notification_id);
  const notificationId = r.active ? await scheduleBillReminder({ ...r, next_date: nextDate }) : null;
  await saveRecurring(db, { ...r, next_date: nextDate, notification_id: notificationId });
}

/** "Mark as paid": records the transaction and moves the bill to its next date. */
export async function markRecurringPaid(db: SQLiteDatabase, r: Recurring, paidAt = Date.now()) {
  await saveTxn(db, {
    type: r.type,
    amount: r.amount,
    category_id: r.category_id,
    account_id: r.account_id,
    date: paidAt,
    note: r.title,
    merchant: r.title,
    source: 'recurring',
  });
  await reschedule(db, r, advanceDate(r.next_date, r.frequency));
}

export async function skipRecurring(db: SQLiteDatabase, r: Recurring) {
  await reschedule(db, r, advanceDate(r.next_date, r.frequency));
}

/** Saves a bill and (re)schedules its reminder. */
export async function saveBill(db: SQLiteDatabase, r: Partial<Recurring> & { title: string; amount: number; next_date: number }) {
  await cancelNotification(r.notification_id);
  const notificationId = (r.active ?? 1) ? await scheduleBillReminder({ id: r.id, title: r.title, amount: r.amount, next_date: r.next_date, remind_days_before: r.remind_days_before ?? 1 }) : null;
  return saveRecurring(db, { ...r, notification_id: notificationId });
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
    while (next <= now && guard++ < 60) {
      const id = `rec-${r.id}-${next}`;
      if (!(await txnExists(db, id)) && !(await isTombstoned(db, id))) {
        await saveTxn(db, { id, type: r.type, amount: r.amount, category_id: r.category_id, account_id: r.account_id, date: next, note: r.title, merchant: r.title, source: 'recurring' }, { silent: true });
        added++;
      }
      next = advanceDate(next, r.frequency);
    }
    await reschedule(db, r, next);
  }
  return added;
}
