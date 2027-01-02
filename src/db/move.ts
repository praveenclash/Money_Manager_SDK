/**
 * Move an Activity entry into another feature (Money reminders, Split with friends, Pocket savings, a loan you
 * borrowed, PF, a bill / EMI, card EMI). Each entry belongs to one place only: the entry becomes that feature's
 * movement (its bank SMS link and bills go with it), so the money is never counted twice and the account balance
 * stays the same. A move can be undone: the entry comes back as it was (category, tags, note), the feature's
 * record goes.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import { bumpData } from '@/store/dataVersion';
import { getTxn, receiveLendingTxn, saveLending, savePocket, saveTxn, unpayBill } from './repo';
import { checkPF, saveBorrow, saveFriendSplit, savePF, repayBorrow, syncBorrow } from './extra';
import type { AccountType, Recurring, Transaction } from './types';
import { paymentForAccount, transferMode } from '@/lib/format';
import { installmentAmount } from '@/lib/emi';
import { cancelNotification, syncLendReminder } from '@/lib/notify';
import { markRecurringPaid, syncBillReminder } from '@/lib/recurring';
import { deleteCardEmi } from '@/lib/cardEmi';
import { personIn } from '@/lib/lendMatch';
import { write } from './write';

export type MoveTarget = 'lent' | 'split' | 'pocket' | 'borrow' | 'repay' | 'moneyBack' | 'pf' | 'bill' | 'cardPay' | 'emi';

/** Owned by a feature already (a reminder, split, bill, loan, PF, pocket, card EMI interest): not a plain entry. */
export const owned = (t: Transaction) =>
  !!(t.lending_id || t.recurring_id || t.split_id) || /^(pocket|borrow|repay|pf|cemi|lend|rec)-/.test(t.id);

export type MoveOption = { target: MoveTarget; ok: boolean; why?: string };
/** What there is to move to: open loans / reminders that fit, bills of this amount, cards, people whose reminders together fit. */
export type MoveCounts = { onEmi?: boolean; openLoans?: number; openReminders?: number; bills?: number; cards?: number; people?: number };

/**
 * Every feature this kind of entry can go to (`accountType` = its account's type), each with whether it can go now
 * and, if not, why (no open loan, a card swipe…), so the screen shows all of them. Empty = the entry already
 * belongs to a feature (undo that first).
 */
export function moveOptions(
  t: Transaction,
  accountType: string | null,
  opts: MoveCounts = {},
): MoveOption[] {
  if (owned(t) || opts.onEmi || !t.account_id || (t.type !== 'income' && t.type !== 'expense')) return [];
  const card = accountType === 'card';
  const o = (target: MoveTarget, why: string | false): MoveOption => (why ? { target, ok: false, why } : { target, ok: true });
  const notCard = card && 'Not for a credit card entry.';
  const bill = !opts.bills && `No bill / EMI of this amount is due${t.type === 'income' ? ' (as income)' : ''}. Add it in Bills & EMIs first.`;
  if (t.type === 'expense') {
    return [
      o('lent', false),
      o('split', false),
      o('pocket', false),
      o('bill', bill),
      o('cardPay', notCard || (!opts.cards && 'No credit card added yet.')),
      o('emi', !card && 'Only a credit card swipe can be turned into card EMIs.'),
      o('repay', notCard || (!opts.openLoans && 'No loan you borrowed has this much left to repay. Add it in Borrowed first.')),
      o('pf', notCard),
    ];
  }
  return [
    o('pocket', false),
    o('moneyBack', !opts.openReminders && !opts.people && 'No money reminder has this much due. Add it in Money reminders first.'),
    o('borrow', notCard),
    o('bill', bill),
    o('pf', notCard),
  ];
}

/** The features this entry can go to now. */
export function moveTargets(t: Transaction, accountType: string | null, opts: MoveCounts = {}): MoveTarget[] {
  return moveOptions(t, accountType, opts).filter((x) => x.ok).map((x) => x.target);
}

/** Bills / EMIs this entry can be the payment of: same kind, the installment amount, the same (or no) account. */
export async function billsFor(db: SQLiteDatabase, t: Transaction) {
  const rows = await db.getAllAsync<Recurring>('SELECT * FROM recurring WHERE active = 1 AND type = ? AND (account_id IS NULL OR account_id = ?) ORDER BY next_date', [t.type, t.account_id]);
  return rows.filter((r) => Math.abs(installmentAmount(r) - t.amount) < 0.005);
}

async function load(db: SQLiteDatabase, id: string) {
  const t = await getTxn(db, id);
  if (!t || owned(t) || (t.type !== 'income' && t.type !== 'expense') || !t.account_id) throw new Error('This entry cannot be moved.');
  return t;
}

/** Keeps the entry as it was, under the feature's entry id, for "Undo move". */
async function remember(db: SQLiteDatabase, featureTxnId: string | null, target: MoveTarget, t: Transaction) {
  if (!featureTxnId) return;
  await db.runAsync('INSERT OR REPLACE INTO txn_moves (id, target, original, moved_at) VALUES (?,?,?,?)', [featureTxnId, target, JSON.stringify(t), Date.now()]);
}

/** Expense → money lent to someone (Money reminders). */
export async function moveToLent(db: SQLiteDatabase, id: string, v: { person: string; remind_at?: number | null; note?: string | null }) {
  const t = await load(db, id);
  if (t.type !== 'expense') throw new Error('Only money paid out can be money lent.');
  if (!v.person.trim()) throw new Error('Who did you give it to?');
  const lid = await saveLending(db, { person: v.person, amount: t.amount, account_id: t.account_id, lent_on: t.date, note: v.note ?? t.note, remind_at: v.remind_at ?? null, from_txn_id: t.id });
  await remember(db, 'lend-' + lid, 'lent', t);
  return lid;
}

/** Expense → a purchase split with friends (only your share stays spending). */
export async function moveToSplit(db: SQLiteDatabase, id: string, friends: { person: string; amount?: number }[]) {
  const t = await load(db, id);
  if (t.type !== 'expense') throw new Error('Only a purchase can be split.');
  const sid = await saveFriendSplit(db, { type: 'expense', amount: t.amount, account_id: t.account_id, date: t.date, merchant: t.merchant, note: t.note, category_id: t.category_id, tags: t.tags, payment_mode: t.payment_mode }, friends, { fromTxnId: t.id });
  await remember(db, sid, 'split', t);
  return sid;
}

/** Income (got pocket money) / expense (took out of pocket) → Pocket savings, still in this account's balance. */
export async function moveToPocket(db: SQLiteDatabase, id: string, v: { person?: string | null; note?: string | null }) {
  const t = await load(db, id);
  const pid = randomUUID();
  await savePocket(db, { id: pid, kind: t.type === 'income' ? 'in' : 'out', amount: t.amount, person: v.person?.trim() || t.merchant, date: t.date, account_id: t.account_id, note: v.note ?? t.note });
  const next = 'pocket-' + pid;
  await write(db, async () => {
    // the bank SMS and bills of the entry now belong to the pocket entry
    await db.runAsync('DELETE FROM transactions WHERE id = ?', [t.id]);
    await db.runAsync('UPDATE transactions SET sms_hash = ?, source = ? WHERE id = ?', [t.sms_hash, t.source, next]);
    await db.runAsync('UPDATE sms_messages SET txn_id = ? WHERE txn_id = ?', [next, t.id]);
    await db.runAsync('UPDATE attachments SET txn_id = ? WHERE txn_id = ?', [next, t.id]);
    await remember(db, next, 'pocket', t);
  });
  bumpData();
  return pid;
}

/** Income → money you borrowed (Borrowed: left to repay). */
export async function moveToBorrow(db: SQLiteDatabase, id: string, v: { person: string; remind_at?: number | null; note?: string | null }) {
  const t = await load(db, id);
  if (t.type !== 'income') throw new Error('Only money received can be a loan you took.');
  const bid = await saveBorrow(db, { person: v.person, amount: t.amount, account_id: t.account_id, date: t.date, note: v.note ?? t.note, remind_at: v.remind_at ?? null }, { fromTxnId: t.id });
  await remember(db, bid, 'borrow', t);
  return bid;
}

/** Expense → a repayment of a loan you borrowed. */
export async function moveToRepay(db: SQLiteDatabase, id: string, borrowId: string) {
  const t = await load(db, id);
  if (t.type !== 'expense') throw new Error('Only money paid out can be a repayment.');
  const pid = await repayBorrow(db, borrowId, t.amount, t.account_id, t.date, { fromTxnId: t.id });
  await remember(db, pid, 'repay', t);
  return pid;
}

/** Income → money back for a money reminder (someone paid you back). */
export async function moveToMoneyBack(db: SQLiteDatabase, id: string, lendingId: string) {
  const t = await load(db, id);
  if (t.type !== 'income') throw new Error('Only money received can be money back.');
  const r = await receiveLendingTxn(db, lendingId, t.amount, t.account_id, t.date, { fromTxnId: t.id });
  if (!r.txnId) throw new Error('Check the reminder: the amount may be more than is due.');
  await remember(db, r.txnId, 'moneyBack', t);
  return r.txnId;
}

/** Expense → PF contribution (VPF) / income → PF withdrawal. */
export async function moveToPF(db: SQLiteDatabase, id: string, note?: string | null) {
  const t = await load(db, id);
  const pid = await savePF(db, { kind: t.type === 'income' ? 'withdrawal' : 'employee', amount: t.amount, date: t.date, account_id: t.account_id, note: note ?? t.note }, { fromTxnId: t.id });
  await remember(db, pid, 'pf', t);
  return pid;
}

/** Expense / income → the payment of a bill or EMI that is due (the bill moves on to its next due date). */
export async function moveToBill(db: SQLiteDatabase, id: string, billId: string) {
  const t = await load(db, id);
  const r = (await billsFor(db, t)).find((b) => b.id === billId);
  if (!r) throw new Error('That bill / EMI no longer matches this amount and account.');
  const res = await markRecurringPaid(db, r, t.date, { fromTxnId: t.id });
  if (!res.changed) throw new Error('The bill changed. Open it again and retry.');
  await remember(db, t.id, 'bill', t);
  bumpData();
  return t.id;
}

/** Expense from a bank / wallet / cash → the bill payment of a credit card (money moves to the card, not spending). */
export async function moveToCardPayment(db: SQLiteDatabase, id: string, cardId: string) {
  const t = await load(db, id);
  if (t.type !== 'expense') throw new Error('Only money paid out can pay a card bill.');
  const from = await db.getFirstAsync<{ type: AccountType }>('SELECT type FROM accounts WHERE id = ?', [t.account_id]);
  const card = await db.getFirstAsync<{ id: string }>("SELECT id FROM accounts WHERE id = ? AND type = 'card' AND archived = 0", [cardId]);
  if (!from || from.type === 'card') throw new Error('A card bill is paid from a bank, wallet or cash.');
  if (!card) throw new Error('Choose an active credit card.');
  await write(db, async () => {
    await db.runAsync("UPDATE transactions SET type = 'transfer', to_account_id = ?, category_id = NULL, card_user_id = NULL, payment_mode = ?, merchant = COALESCE(NULLIF(merchant, ''), 'Credit card bill'), updated_at = ? WHERE id = ?",
      [cardId, transferMode(from.type), Date.now(), t.id]);
    await remember(db, t.id, 'cardPay', t);
  });
  bumpData();
  return t.id;
}

/** Open money reminders of one person (their name as written in the reminder), oldest first, given by `date`. */
async function openOf(db: SQLiteDatabase, person: string, date: number) {
  return db.getAllAsync<{ id: string; person: string; amount: number; returned: number; lent_on: number }>(
    'SELECT id, person, amount, returned, lent_on FROM lendings WHERE settled_at IS NULL AND lower(trim(person)) = lower(trim(?)) AND lent_on <= ? ORDER BY lent_on, created_at',
    [person, date + 864e5],
  );
}
const dueOf = (rows: { amount: number; returned: number }[]) => rows.reduce((n, l) => n + Math.round((l.amount - l.returned) * 100), 0) / 100;

/** People whose open reminders together cover this income (a lump sum for many spends), with what they owe. */
export async function lumpPeople(db: SQLiteDatabase, t: Pick<Transaction, 'amount' | 'date'>) {
  const rows = await db.getAllAsync<{ person: string }>('SELECT DISTINCT person FROM lendings WHERE settled_at IS NULL AND lent_on <= ?', [t.date + 864e5]);
  const out: { person: string; due: number; count: number }[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const key = r.person.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const open = await openOf(db, r.person, t.date);
    const due = dueOf(open);
    if (open.length > 1 && due >= t.amount - 0.005) out.push({ person: r.person.trim(), due, count: open.length });
  }
  return out;
}

/**
 * Income → money back from one person for several reminders at once (Anna pays ₹5,000 for many card spends): it
 * clears their reminders oldest first (the bank SMS stays on the first part). Never more than they owe in all.
 * Returns the money-back entries' ids.
 */
export async function moneyBackFromPerson(db: SQLiteDatabase, id: string, person: string): Promise<string[]> {
  const t = await load(db, id);
  if (t.type !== 'income') throw new Error('Only money received can be money back.');
  const open = await openOf(db, person, t.date);
  const due = dueOf(open);
  if (!open.length) throw new Error(`${person} has no money reminder due.`);
  if (t.amount > due + 0.005) throw new Error(`${person} owes ${due} in all, less than this.`);
  const ids: string[] = [];
  const touched: string[] = [];
  const now = Date.now();
  await write(db, async () => {
    await db.runAsync('DELETE FROM transactions WHERE id = ?', [t.id]);
    if (t.id.startsWith('sheet-') || t.id.startsWith('rec-')) await db.runAsync('INSERT OR REPLACE INTO sync_tombstones (id, at) VALUES (?, ?)', [t.id, now]);
    let left = Math.round(t.amount * 100);
    for (const l of open) {
      if (left <= 0) break;
      const take = Math.min(left, Math.round((l.amount - l.returned) * 100));
      if (take <= 0) continue;
      left -= take;
      const returned = (Math.round(l.returned * 100) + take) / 100;
      const settled = returned >= l.amount - 0.005;
      const rid = randomUUID();
      await db.runAsync('UPDATE lendings SET returned = ?, settled_at = ? WHERE id = ?', [returned, settled ? now : null, l.id]);
      await db.runAsync(
        `INSERT INTO transactions (id, type, amount, category_id, account_id, to_account_id, date, note, merchant, payment_mode, source, sms_hash, lending_id, created_at, updated_at)
         VALUES (?, 'transfer', ?, NULL, NULL, ?, ?, ?, ?, 'other', ?, ?, ?, ?, ?)`,
        [rid, take / 100, t.account_id, t.date, settled ? 'Paid back in full' : 'Part payment', l.person, t.source, ids.length ? null : t.sms_hash, l.id, now, now],
      );
      ids.push(rid);
      touched.push(l.id);
    }
    await db.runAsync('UPDATE sms_messages SET txn_id = ? WHERE txn_id = ?', [ids[0], t.id]);
    await db.runAsync('UPDATE attachments SET txn_id = ? WHERE txn_id = ?', [ids[0], t.id]);
    // one move: undo on any part gives back the whole income
    for (const rid of ids) await remember(db, rid, 'moneyBack', { ...t, _group: ids } as Transaction);
  });
  bumpData();
  for (const lid of touched) await syncLendReminder(db, lid).catch(() => null);
  return ids;
}

/**
 * Who the spends of this entry belong to when not you: an add-on cardholder who pays you back, else the person the
 * card is given to (Accounts → card → Used by). Null = your own money.
 */
export async function cardSpender(db: SQLiteDatabase, t: Pick<Transaction, 'account_id' | 'card_user_id' | 'card_self'>) {
  if (!t.account_id || t.card_self) return null;
  if (t.card_user_id) {
    const u = await db.getFirstAsync<{ person: string; pays_back: number }>('SELECT person, pays_back FROM card_users WHERE id = ?', [t.card_user_id]);
    if (u?.pays_back && u.person.trim()) return u.person.trim();
  }
  const a = await db.getFirstAsync<{ type: string; used_by: string | null }>('SELECT type, used_by FROM accounts WHERE id = ?', [t.account_id]);
  return a?.type === 'card' && a.used_by?.trim() ? a.used_by.trim() : null;
}

export type AfterAdd = { id: string; kind: 'lent' | 'moneyBack' | null; person?: string; lendingId?: string; left?: number };

/**
 * After a new entry is added (bank SMS, Review, typed): a spend on a card someone else uses becomes money they owe
 * you (not your spending); money into that card from outside (they paid the bill, a refund) or a credit naming a
 * person whose reminders together fit (`text` = payee + SMS) is their money back. An entry you took out of a
 * feature with Undo move stays as it is.
 */
export async function afterAdd(db: SQLiteDatabase, id: string, text = ''): Promise<AfterAdd> {
  const t = await getTxn(db, id);
  if (!t || owned(t) || !t.account_id || (t.type !== 'income' && t.type !== 'expense')) return { id, kind: null };
  if (await db.getFirstAsync('SELECT 1 FROM sync_tombstones WHERE id = ?', ['keep-' + id])) return { id, kind: null };
  if (await db.getFirstAsync('SELECT 1 FROM card_emis WHERE txn_id=?', [id])) return { id, kind: null };
  const person = await cardSpender(db, t);
  if (person && t.type === 'expense') {
    const lid = await moveToLent(db, id, { person, note: t.note?.trim() || t.merchant?.trim() });
    return { id: 'lend-' + lid, kind: 'lent', person };
  }
  if (t.type === 'income') {
    const who = person ?? (text ? (await lumpPeople(db, t)).filter((p) => personIn(p.person, text)) : []).map((p) => p.person).find((_, i, all) => all.length === 1);
    if (who && dueOf(await openOf(db, who, t.date)) >= t.amount - 0.005) {
      const [first] = await moneyBackFromPerson(db, id, who);
      const lendingId = (await getTxn(db, first))?.lending_id ?? undefined;
      return { id: first, kind: 'moneyBack', person: who, lendingId, left: dueOf(await openOf(db, who, t.date)) };
    }
  }
  return { id, kind: null };
}

/** Earlier plain spends / credits on a card given to someone (or of a cardholder who pays back): moved now. */
export async function routeCardHistory(db: SQLiteDatabase, cardId: string) {
  const rows = await db.getAllAsync<{ id: string }>(
    "SELECT id FROM transactions WHERE account_id = ? AND type IN ('expense', 'income') AND lending_id IS NULL AND recurring_id IS NULL AND split_id IS NULL ORDER BY date, created_at",
    [cardId],
  );
  let moved = 0;
  for (const r of rows) if ((await afterAdd(db, r.id)).kind) moved++;
  return moved;
}

/* ------------------------------------------------------------------ */
/* Undo a move                                                          */
/* ------------------------------------------------------------------ */

export type UndoKind = Exclude<MoveTarget, 'emi'> | 'cardEmi';
/** What "Undo move" would do for this entry: which feature it belongs to, and why it cannot be undone (if so). */
export type UndoInfo = { kind: UndoKind; key: string; back: 'income' | 'expense'; amount: number; blocked?: string; moved: boolean };

const UNDO_TITLE: Record<UndoKind, string> = {
  lent: 'Money reminders',
  split: 'Split with friends',
  pocket: 'Pocket savings',
  borrow: 'Borrowed',
  repay: 'a loan repayment',
  moneyBack: 'Money reminders (money back)',
  pf: 'Provident fund',
  bill: 'Bills & EMIs',
  cardPay: 'a credit card bill payment',
  cardEmi: 'card EMI',
};
export const undoTitle = (k: UndoKind) => UNDO_TITLE[k];

/**
 * The feature entry `id` belongs to, for "Undo move" (null = a plain entry, or one that cannot go back: a bill
 * added by itself, a loan without an account). `key` = the feature's entry id the move was saved under.
 */
/** The money-back parts made from one income (moneyBackFromPerson), from its saved move. */
function groupOf(original?: string | null): string[] {
  try {
    const g = original ? (JSON.parse(original) as { _group?: unknown })._group : null;
    return Array.isArray(g) ? g.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function undoInfo(db: SQLiteDatabase, id: string): Promise<UndoInfo | null> {
  const t = await getTxn(db, id);
  if (!t) return null;
  const moved = async (key: string) => !!(await db.getFirstAsync('SELECT 1 FROM txn_moves WHERE id = ?', [key]));
  const back = (x: Transaction): 'income' | 'expense' => (x.type === 'income' || (x.type === 'transfer' && !x.account_id && x.to_account_id) ? 'income' : 'expense');
  const plan = await db.getFirstAsync<{ id: string }>('SELECT id FROM card_emis WHERE txn_id = ?', [t.id]);
  if (plan) return { kind: 'cardEmi', key: plan.id, back: 'expense', amount: t.amount, moved: true };
  if (t.split_id) {
    const own = await getTxn(db, t.split_id);
    if (!own) return null;
    const total = await db.getFirstAsync<{ total: number }>('SELECT SUM(amount) total FROM transactions WHERE split_id = ?', [own.id]);
    const paid = await db.getFirstAsync('SELECT 1 FROM lendings WHERE split_id = ? AND returned > 0', [own.id]);
    return { kind: 'split', key: own.id, back: 'expense', amount: Math.round((total?.total ?? own.amount) * 100) / 100, moved: await moved(own.id), blocked: paid ? 'A friend already paid back. Undo that in Money reminders first.' : undefined };
  }
  const saved = await db.getFirstAsync<{ target: string; original: string }>('SELECT target, original FROM txn_moves WHERE id = ?', [t.id]);
  if (t.type === 'transfer' && saved?.target === 'cardPay') return { kind: 'cardPay', key: t.id, back: 'expense', amount: t.amount, moved: true };
  if (t.lending_id) {
    if (!(t.account_id || t.to_account_id)) return null;
    if (t.id === 'lend-' + t.lending_id) {
      const l = await db.getFirstAsync<{ returned: number }>('SELECT returned FROM lendings WHERE id = ?', [t.lending_id ?? null]);
      return { kind: 'lent', key: t.id, back: 'expense', amount: t.amount, moved: await moved(t.id), blocked: (l?.returned ?? 0) > 0 ? 'Money was already paid back on this reminder. Undo that first.' : undefined };
    }
    const group = groupOf(saved?.original);
    if (group.length > 1) {
      const rows = await db.getAllAsync<{ amount: number }>(`SELECT amount FROM transactions WHERE id IN (${group.map(() => '?').join(',')})`, group);
      return { kind: 'moneyBack', key: t.id, back: 'income', amount: rows.reduce((n, r) => n + Math.round(r.amount * 100), 0) / 100, moved: true };
    }
    return { kind: 'moneyBack', key: t.id, back: 'income', amount: t.amount, moved: await moved(t.id) };
  }
  if (t.recurring_id) return { kind: 'bill', key: t.id, back: t.type === 'income' ? 'income' : 'expense', amount: t.amount, moved: await moved(t.id) };
  if (t.id.startsWith('pocket-')) return { kind: 'pocket', key: t.id, back: back(t), amount: t.amount, moved: await moved(t.id) };
  if (t.id.startsWith('borrow-')) {
    const paid = await db.getFirstAsync('SELECT 1 FROM borrow_payments WHERE borrow_id = ?', [t.id]);
    return { kind: 'borrow', key: t.id, back: 'income', amount: t.amount, moved: await moved(t.id), blocked: paid ? 'This loan has repayments. Undo them in Borrowed first.' : undefined };
  }
  if (t.id.startsWith('repay-')) return { kind: 'repay', key: t.id, back: 'expense', amount: t.amount, moved: await moved(t.id) };
  if (t.id.startsWith('pf-')) return { kind: 'pf', key: t.id, back: back(t), amount: t.amount, moved: await moved(t.id) };
  return null;
}

/**
 * Undo a move: the feature's record goes and the money is a plain income / expense again on the same account
 * (the entry as it was before the move, when the move was saved; else a plain one with its bank SMS). Returns the
 * plain entry's id (the card EMI's purchase id for a card EMI).
 */
export async function undoMove(db: SQLiteDatabase, id: string): Promise<string> {
  const info = await undoInfo(db, id);
  if (!info) throw new Error('This entry is not in another feature.');
  if (info.blocked) throw new Error(info.blocked);
  if (info.kind === 'cardEmi') {
    const p = await db.getFirstAsync<{ txn_id: string }>('SELECT txn_id FROM card_emis WHERE id = ?', [info.key]);
    await deleteCardEmi(db, info.key);
    return p?.txn_id ?? id;
  }
  const t = (await getTxn(db, info.key))!;
  let alarm: string | null = null;
  let borrowId: string | null = null;
  let billId: string | null = null;
  const lendings: string[] = info.kind === 'moneyBack' && t.lending_id ? [t.lending_id] : [];
  let oldIds = [t.id];
  let smsHash = t.sms_hash;
  let source = t.source;
  const plainId = await write(db, async () => {
    const saved = await db.getFirstAsync<{ original: string }>('SELECT original FROM txn_moves WHERE id = ?', [info.key]);

    let before: Partial<Transaction> | null = null;
    try {
      before = saved ? (JSON.parse(saved.original) as Transaction) : null;
    } catch {
      before = null;
    }
    // the feature's record goes first (its rows hold the bank SMS link, which is unique)
    switch (info.kind) {
      case 'lent': {
        const l = await db.getFirstAsync<{ notification_id: string | null }>('SELECT notification_id FROM lendings WHERE id = ?', [t.lending_id ?? null]);
        alarm = l?.notification_id ?? null;
        await db.runAsync('DELETE FROM lendings WHERE id = ?', [t.lending_id ?? null]);
        await db.runAsync('DELETE FROM transactions WHERE id = ?', [t.id]);
        break;
      }
      case 'moneyBack': {
        const group = groupOf(saved?.original);
        const parts = group.length > 1 ? await db.getAllAsync<Transaction>(`SELECT * FROM transactions WHERE id IN (${group.map(() => '?').join(',')})`, group) : [t];
        for (const p of parts) {
          await db.runAsync('UPDATE lendings SET returned = MAX(0, ROUND(returned - ?, 2)), settled_at = NULL WHERE id = ?', [p.amount, p.lending_id ?? null]);
          await db.runAsync('DELETE FROM transactions WHERE id = ?', [p.id]);
          if (p.lending_id && !lendings.includes(p.lending_id)) lendings.push(p.lending_id);
        }
        oldIds = parts.map((p) => p.id);
        const withSms = parts.find((p) => p.sms_hash) ?? t;
        smsHash = withSms.sms_hash;
        source = withSms.source;
        break;
      }
      case 'cardPay':
        break;
      case 'split':
        await db.runAsync('DELETE FROM attachments WHERE txn_id IN (SELECT id FROM transactions WHERE split_id = ? AND id <> ?)', [t.id, t.id]);
        await db.runAsync('DELETE FROM transactions WHERE split_id = ?', [t.id]);
        await db.runAsync('DELETE FROM lendings WHERE split_id = ?', [t.id]);
        break;
      case 'pocket':
        await db.runAsync('DELETE FROM pocket WHERE id = ?', [t.id.slice('pocket-'.length)]);
        await db.runAsync('DELETE FROM transactions WHERE id = ?', [t.id]);
        break;
      case 'borrow': {
        const b = await db.getFirstAsync<{ notification_id: string | null }>('SELECT notification_id FROM borrows WHERE id = ?', [t.id]);
        alarm = b?.notification_id ?? null;
        await db.runAsync('DELETE FROM borrows WHERE id = ?', [t.id]);
        await db.runAsync('DELETE FROM transactions WHERE id = ?', [t.id]);
        break;
      }
      case 'repay': {
        borrowId = (await db.getFirstAsync<{ borrow_id: string }>('SELECT borrow_id FROM borrow_payments WHERE id = ?', [t.id]))?.borrow_id ?? null;
        await db.runAsync('DELETE FROM borrow_payments WHERE id = ?', [t.id]);
        await db.runAsync('DELETE FROM transactions WHERE id = ?', [t.id]);
        break;
      }
      case 'pf':
        await db.runAsync('DELETE FROM pf_entries WHERE id = ?', [t.id]);
        await db.runAsync('DELETE FROM transactions WHERE id = ?', [t.id]);
        await checkPF(db);
        break;
      case 'bill':
        // the same row stays; only the bill link goes and the bill is due again (as when its payment is deleted)
        billId = t.recurring_id ?? null;
        await db.runAsync('UPDATE transactions SET recurring_id = NULL, recurring_due = NULL WHERE id = ?', [t.id]);
        if (t.recurring_due != null) await db.runAsync('INSERT OR REPLACE INTO sync_tombstones (id, at) VALUES (?, ?)', [`rec-${t.recurring_id}-${t.recurring_due}`, Date.now()]);
        if (billId) await unpayBill(db, billId, t.date, t.recurring_due ?? null);
        break;
    }
    const accountId = t.account_id ?? t.to_account_id;
    const acc = await db.getFirstAsync<{ type: AccountType }>('SELECT type FROM accounts WHERE id = ?', [accountId]);
    // the saved entry is used only while it is still the same money (kind, amount, account)
    const same = before && before.type === info.back && Math.abs((before.amount ?? 0) - info.amount) < 0.005 && before.account_id === accountId ? before : null;
    const category =
      same?.category_id && (await db.getFirstAsync('SELECT 1 FROM categories WHERE id = ?', [same.category_id]))
        ? same.category_id
        : info.kind === 'bill' || info.kind === 'pocket'
          ? t.category_id
          : ((
              await db.getFirstAsync<{ id: string }>(
                info.back === 'income'
                  ? "SELECT id FROM categories WHERE type = 'income' AND lower(name) = 'other income' ORDER BY archived LIMIT 1"
                  : "SELECT id FROM categories WHERE type = 'expense' AND lower(name) IN ('others', 'other') ORDER BY parent_id IS NOT NULL, archived LIMIT 1",
              )
            )?.id ?? null);
    const now = Date.now();
    const row: Record<string, unknown> = {
      ...(same ?? {}),
      type: info.back,
      amount: info.amount,
      account_id: accountId,
      to_account_id: null,
      category_id: category,
      date: t.date,
      merchant: same ? same.merchant : t.merchant,
      note: same ? same.note : t.sms_hash ? 'Bank SMS' : t.note,
      payment_mode: paymentForAccount(acc?.type, (same?.payment_mode ?? (t.type === 'transfer' ? null : t.payment_mode)) || null),
      source,
      sms_hash: smsHash,
      tags: same ? same.tags : t.tags,
      card_user_id: same?.card_user_id && acc?.type === 'card' ? same.card_user_id : t.card_user_id ?? null,
      lending_id: null,
      split_id: null,
      recurring_id: null,
      recurring_due: null,
      created_at: same?.created_at ?? t.created_at,
      updated_at: now,
    };
    if (info.kind === 'bill' || info.kind === 'cardPay') {
      // the row stayed: give back its own kind, category, name and note
      await db.runAsync('UPDATE transactions SET type = ?, to_account_id = NULL, category_id = ?, merchant = ?, note = ?, tags = ?, payment_mode = ?, updated_at = ? WHERE id = ?', [
        info.kind === 'cardPay' ? 'expense' : t.type, row.category_id as string | null, row.merchant as string | null, row.note as string | null, row.tags as string | null,
        info.kind === 'cardPay' ? (row.payment_mode as string) : t.payment_mode, now, t.id]);
      await db.runAsync('DELETE FROM txn_moves WHERE id = ?', [info.key]);
      return t.id;
    }
    const free = same?.id && !(await db.getFirstAsync('SELECT 1 FROM transactions WHERE id = ?', [same.id]));
    const newId = free ? same!.id! : randomUUID();
    row.id = newId;
    const known = new Set((await db.getAllAsync<{ name: string }>('PRAGMA table_info(transactions)')).map((c) => c.name));
    const cols = Object.keys(row).filter((k) => known.has(k));
    await db.runAsync(`INSERT INTO transactions (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, cols.map((c) => (row[c] ?? null) as string | number | null));
    await db.runAsync('DELETE FROM sync_tombstones WHERE id = ?', [newId]);
    // taken out of a feature on purpose: not moved back by itself (card given to someone, a lump money back)
    await db.runAsync('INSERT OR REPLACE INTO sync_tombstones (id, at) VALUES (?, ?)', ['keep-' + newId, now]);
    for (const old of oldIds) {
      await db.runAsync('UPDATE sms_messages SET txn_id = ? WHERE txn_id = ?', [newId, old]);
      await db.runAsync('UPDATE attachments SET txn_id = ? WHERE txn_id = ?', [newId, old]);
      await db.runAsync('DELETE FROM txn_moves WHERE id = ?', [old]);
    }
    await db.runAsync('DELETE FROM txn_moves WHERE id = ?', [info.key]);
    return newId;
  });
  await cancelNotification(alarm);
  if (borrowId) await syncBorrow(db, borrowId);
  if (billId) await syncBillReminder(db, billId);
  // money back undone: that much is due again, so its reminder rings again
  for (const lid of lendings) await syncLendReminder(db, lid).catch(() => null);
  bumpData();
  return plainId;
}

export type AccountMoveResult = { moved: number; skipped: { id: string; why: string }[] };

/**
 * Moves entries from one account to another (the bank SMS went to the wrong account, cash spent from the wrong
 * wallet…). Income / expense / transfer sides on `fromId` move; entries owned by a feature keep their account
 * (change them on that feature's screen) and are listed as skipped.
 */
export async function moveTxnsToAccount(db: SQLiteDatabase, ids: string[], fromId: string, toId: string): Promise<AccountMoveResult> {
  if (fromId === toId) throw new Error('Choose a different account.');
  const to = await db.getFirstAsync<{ id: string; type: string; archived: number }>('SELECT id, type, archived FROM accounts WHERE id = ?', [toId]);
  if (!to || to.archived) throw new Error('Choose an active account to move to.');
  const out: AccountMoveResult = { moved: 0, skipped: [] };
  await write(db, async () => {
    for (const id of ids) {
      const t = await getTxn(db, id);
      if (!t) continue;
      const why = t.split_id ? 'split with friends'
        : t.lending_id ? 'money reminder'
        : /^(borrow|repay)-/.test(t.id) ? 'loan'
        : t.id.startsWith('pf-') ? 'PF'
        : t.id.startsWith('pocket-') ? 'pocket savings'
        : t.id.startsWith('cemi-') || (await db.getFirstAsync('SELECT 1 FROM card_emis WHERE txn_id = ?', [t.id])) ? 'card EMI'
        : t.type === 'transfer' && (t.account_id === toId || t.to_account_id === toId) ? 'transfer to / from that account'
        : null;
      if (why) {
        out.skipped.push({ id, why });
        continue;
      }
      if (t.account_id === fromId) {
        const mode = t.type === 'transfer' ? transferMode(to.type as AccountType) : paymentForAccount(to.type as AccountType, t.payment_mode);
        // a card user belongs to its card
        await db.runAsync('UPDATE transactions SET account_id = ?, payment_mode = ?, card_user_id = NULL, updated_at = ? WHERE id = ?', [toId, mode, Date.now(), id]);
        out.moved++;
      } else if (t.type === 'transfer' && t.to_account_id === fromId) {
        await db.runAsync('UPDATE transactions SET to_account_id = ?, updated_at = ? WHERE id = ?', [toId, Date.now(), id]);
        out.moved++;
      }
    }
  });
  bumpData();
  return out;
}

/** What one person owes in all (their open money reminders). */
export async function personDue(db: SQLiteDatabase, person: string) {
  return dueOf(await openOf(db, person, Date.now()));
}

/**
 * "Got money from Anna" typed for several reminders at once: the money comes into the account (an income), then it
 * clears their reminders oldest first, as a lump-sum bank credit would. Returns the money-back entries' ids.
 */
export async function receiveFromPerson(db: SQLiteDatabase, person: string, amount: number, accountId: string, date: number) {
  const due = dueOf(await openOf(db, person, date));
  if (!(amount > 0)) throw new Error('Enter the amount.');
  if (amount > due + 0.005) throw new Error(`${person} owes ${due} in all.`);
  const acc = await db.getFirstAsync<{ type: AccountType }>('SELECT type FROM accounts WHERE id = ? AND archived = 0', [accountId]);
  if (!acc) throw new Error('Choose an active account.');
  const cat = await db.getFirstAsync<{ id: string }>("SELECT id FROM categories WHERE type = 'income' AND lower(name) = 'other income' ORDER BY archived LIMIT 1");
  const id = await saveTxn(db, { type: 'income', amount, account_id: accountId, date, merchant: person, category_id: cat?.id ?? null, payment_mode: paymentForAccount(acc.type), source: 'manual' }, { silent: true });
  try {
    return await moneyBackFromPerson(db, id, person);
  } catch (e) {
    await db.runAsync('DELETE FROM transactions WHERE id = ?', [id]);
    bumpData();
    throw e;
  }
}
