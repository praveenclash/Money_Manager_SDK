/**
 * A card purchase converted to EMI (as the bank does it). The purchase stays one expense on its date (spending counted
 * once). On the card bill its principal is billed month by month instead of all at once; what is not billed yet is
 * "locked" (it still uses the limit). Interest (+ GST) each month and the processing fee are real card charges, added
 * as entries when they fall due (ids "cemi-<plan>-<n>" / "cemi-<plan>-fee"). No-cost EMI = rate 0: no interest.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import { bumpData } from '@/store/dataVersion';
import { isTombstoned, saveTxn, txnExists } from '@/db/repo';
import type { Transaction } from '@/db/types';
import { emiFor, emiSchedule } from './emi';

export type CardEmiPlan = {
  id: string;
  account_id: string;
  txn_id: string;
  principal: number;
  /** yearly interest %, 0 = no-cost EMI */
  rate: number;
  months: number;
  /** when the first instalment is billed (normally the next statement day) */
  first_due: number;
  /** processing fee (before GST) */
  fee: number;
  /** 1 = 18% GST on interest and fee */
  gst: number;
  /** foreclosed (the rest billed at once), else null */
  closed_at: number | null;
  created_at: number;
};

export const GST_RATE = 0.18;
const round2 = (n: number) => Math.round(n * 100) / 100;

export type PlanRow = { n: number; due: number; principal: number; interest: number; gst: number; emi: number };

/** Month-by-month instalments: principal, interest, GST on the interest. */
export function planRows(p: Pick<CardEmiPlan, 'principal' | 'rate' | 'months' | 'first_due' | 'gst'>): PlanRow[] {
  const emi = emiFor(p.principal, p.rate, p.months);
  return emiSchedule({ emi, months: p.months, firstDue: p.first_due, principal: p.principal, yearlyRate: p.rate }).map((r) => {
    const interest = r.interest ?? 0;
    const tax = p.gst ? round2(interest * GST_RATE) : 0;
    return { n: r.n, due: r.due, principal: r.principal ?? 0, interest, gst: tax, emi: round2((r.principal ?? 0) + interest) };
  });
}

/**
 * The plan's principal as card charges by `now`: each instalment on its date; if foreclosed, what was left on the
 * foreclosure date. The rest is locked (not on a bill yet).
 */
export function billedPrincipal(p: CardEmiPlan, now: number): { id: string; date: number; amount: number }[] {
  const rows = planRows(p);
  const stop = p.closed_at != null && p.closed_at <= now ? p.closed_at : null;
  const out = rows.filter((r) => r.due <= now && (stop == null || r.due <= stop)).map((r) => ({ id: `cemi-p-${p.id}-${r.n}`, date: r.due, amount: r.principal }));
  if (stop != null) {
    const left = round2(p.principal - out.reduce((n, r) => n + r.amount, 0));
    if (left > 0) out.push({ id: `cemi-p-${p.id}-close`, date: stop, amount: left });
  }
  return out;
}

export function lockedPrincipal(p: CardEmiPlan, now: number) {
  return round2(Math.max(0, p.principal - billedPrincipal(p, now).reduce((n, r) => n + r.amount, 0)));
}

export function listCardEmis(db: SQLiteDatabase, accountId?: string) {
  return accountId
    ? db.getAllAsync<CardEmiPlan>('SELECT * FROM card_emis WHERE account_id = ? ORDER BY created_at DESC', [accountId])
    : db.getAllAsync<CardEmiPlan>('SELECT * FROM card_emis ORDER BY created_at DESC');
}

export type ConvertInput = { txnId: string; months: number; rate: number; fee: number; gst: boolean; firstDue: number };

/** Converts a card purchase to EMI. Its interest / fee due by now are added at once. */
export async function convertToEmi(db: SQLiteDatabase, c: ConvertInput, now = Date.now()) {
  const t = await db.getFirstAsync<Transaction & { account_type: string | null }>(
    'SELECT t.*, a.type account_type FROM transactions t LEFT JOIN accounts a ON a.id = t.account_id WHERE t.id = ?', [c.txnId]);
  const lent = t?.type === 'transfer' && t.lending_id && t.id === 'lend-' + t.lending_id && !t.to_account_id;
  if (!t || (t.type !== 'expense' && !lent) || t.account_type !== 'card' || !t.account_id) throw new Error('Choose a purchase made on a credit card.');
  if (t.split_id) throw new Error('A purchase split with friends cannot be converted.');
  if (t.recurring_id || t.id.startsWith('cemi-')) throw new Error('This entry is already an EMI.');
  if (await db.getFirstAsync('SELECT 1 FROM card_emis WHERE txn_id = ?', [t.id])) throw new Error('This purchase is already on EMI.');
  if (!Number.isInteger(c.months) || c.months < 2 || c.months > 60) throw new Error('Choose 2 to 60 months.');
  if (!(c.rate >= 0 && c.rate <= 60)) throw new Error('Enter an interest rate from 0 to 60%.');
  if (!(c.fee >= 0) || c.fee >= t.amount) throw new Error('Check the processing fee.');
  if (!(c.firstDue >= t.date)) throw new Error('The first EMI comes after the purchase.');
  const id = randomUUID();
  await db.runAsync(
    'INSERT INTO card_emis (id, account_id, txn_id, principal, rate, months, first_due, fee, gst, closed_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,NULL,?)',
    [id, t.account_id, t.id, t.amount, c.rate, c.months, c.firstDue, round2(c.fee), c.gst ? 1 : 0, now],
  );
  await syncCardEmis(db, now);
  bumpData();
  return id;
}

/**
 * Adds the interest (+ GST) of every instalment due by now, and the processing fee on the day it was converted, as
 * card expenses. Runs on app open; an entry you deleted is not added again.
 */
export async function syncCardEmis(db: SQLiteDatabase, now = Date.now()) {
  const plans = await listCardEmis(db);
  if (!plans.length) return 0;
  const cat = (await db.getFirstAsync<{ id: string }>("SELECT id FROM categories WHERE lower(name) = 'credit card emi' AND type = 'expense' ORDER BY archived LIMIT 1"))?.id ?? null;
  let added = 0;
  for (const p of plans) {
    const buy = await db.getFirstAsync<{ merchant: string | null }>('SELECT merchant FROM transactions WHERE id = ?', [p.txn_id]);
    const name = buy?.merchant || 'Card purchase';
    const add = async (id: string, amount: number, date: number, note: string) => {
      if (amount <= 0 || date > now || (await txnExists(db, id)) || (await isTombstoned(db, id))) return;
      await saveTxn(db, { id, type: 'expense', amount: round2(amount), account_id: p.account_id, category_id: cat, date, merchant: name, note, payment_mode: 'card', source: 'recurring' }, { silent: true });
      added++;
    };
    if (p.fee > 0) await add(`cemi-${p.id}-fee`, p.fee * (p.gst ? 1 + GST_RATE : 1), p.created_at, `EMI processing fee${p.gst ? ' + GST' : ''}`);
    for (const r of planRows(p)) {
      if (p.closed_at != null && r.due > p.closed_at) break;
      await add(`cemi-${p.id}-${r.n}`, r.interest + r.gst, r.due, `EMI ${r.n} of ${p.months} interest${r.gst ? ' + GST' : ''}`);
    }
  }
  if (added) bumpData();
  return added;
}

/** Foreclose: the principal still locked is billed on this day; no more interest after it. */
export async function forecloseCardEmi(db: SQLiteDatabase, id: string, at = Date.now()) {
  await db.runAsync('UPDATE card_emis SET closed_at = ? WHERE id = ? AND closed_at IS NULL', [at, id]);
  bumpData();
}

/** Undo the conversion: the purchase is billed in full again; the EMI interest / fee entries go. */
export async function deleteCardEmi(db: SQLiteDatabase, id: string) {
  await db.runAsync("DELETE FROM transactions WHERE id LIKE 'cemi-' || ? || '-%'", [id]);
  await db.runAsync('DELETE FROM card_emis WHERE id = ?', [id]);
  bumpData();
}
