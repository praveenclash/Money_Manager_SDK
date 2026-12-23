import type { SQLiteDatabase, SQLiteBindValue } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import { bumpData } from '@/store/dataVersion';
import type {
  Account,
  AccountWithBalance,
  Budget,
  BudgetView,
  Category,
  CategoryType,
  Goal,
  MerchantRuleView,
  PaymentMode,
  Recurring,
  SmsMessage,
  SmsStatus,
  Transaction,
  TxnSource,
  TxnType,
  TxnView,
} from './types';

import { roundMoney } from '@/lib/format';

const LOCAL_DAY = `strftime('%Y-%m-%d', t.date / 1000, 'unixepoch', 'localtime')`;
const LOCAL_MONTH = `strftime('%Y-%m', t.date / 1000, 'unixepoch', 'localtime')`;

/* ------------------------------------------------------------------ */
/* Accounts                                                             */
/* ------------------------------------------------------------------ */

const BALANCE_SQL = `
  a.opening_balance
  + COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.account_id = a.id AND t.type = 'income'), 0)
  - COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.account_id = a.id AND t.type IN ('expense','transfer')), 0)
  + COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.to_account_id = a.id AND t.type = 'transfer'), 0)`;

export async function listAccounts(db: SQLiteDatabase, includeArchived = false): Promise<AccountWithBalance[]> {
  return db.getAllAsync<AccountWithBalance>(
    `SELECT a.*, (${BALANCE_SQL}) AS balance FROM accounts a ${includeArchived ? '' : 'WHERE a.archived = 0'} ORDER BY a.archived, a.sort, a.created_at`,
  );
}

export type AccountInput = Partial<Account> & { name: string };

export async function saveAccount(db: SQLiteDatabase, a: AccountInput): Promise<string> {
  const id = a.id ?? randomUUID();
  await db.runAsync(
    `INSERT INTO accounts (id, name, type, last4, bank, opening_balance, color, icon, archived, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, last4=excluded.last4, bank=excluded.bank,
       opening_balance=excluded.opening_balance, color=excluded.color, icon=excluded.icon, archived=excluded.archived`,
    [
      id,
      a.name.trim(),
      a.type ?? 'bank',
      a.last4?.trim() || null,
      a.bank?.trim() || null,
      a.opening_balance ?? 0,
      a.color ?? '#0F766E',
      a.icon ?? 'bank',
      a.archived ?? 0,
      a.created_at ?? Date.now(),
    ],
  );
  bumpData();
  return id;
}

/** How many transactions use each account / category (for delete prompts and list subtitles). */
export async function usageCounts(db: SQLiteDatabase) {
  const acc = await db.getAllAsync<{ id: string; n: number }>(
    'SELECT id, COUNT(*) n FROM (SELECT account_id id FROM transactions WHERE account_id IS NOT NULL UNION ALL SELECT to_account_id FROM transactions WHERE to_account_id IS NOT NULL) GROUP BY id',
  );
  const cat = await db.getAllAsync<{ id: string; n: number; total: number }>(
    'SELECT category_id id, COUNT(*) n, COALESCE(SUM(amount),0) total FROM transactions WHERE category_id IS NOT NULL GROUP BY category_id',
  );
  return {
    accounts: new Map(acc.map((r) => [r.id, r.n])),
    categories: new Map(cat.map((r) => [r.id, { n: r.n, total: r.total }])),
  };
}

export type DeleteMode = { kind: 'move'; to: string } | { kind: 'detach' } | { kind: 'deleteTxns' };

/** Deletes an account for good. Its transactions are moved, left without an account, or deleted. */
export async function deleteAccountWith(db: SQLiteDatabase, id: string, mode: DeleteMode) {
  await db.withTransactionAsync(async () => {
    if (mode.kind === 'move') {
      await db.runAsync('UPDATE transactions SET account_id = ? WHERE account_id = ?', [mode.to, id]);
      await db.runAsync('UPDATE transactions SET to_account_id = ? WHERE to_account_id = ?', [mode.to, id]);
      // a transfer into the same account is meaningless now
      await db.runAsync("DELETE FROM transactions WHERE type = 'transfer' AND account_id = to_account_id");
    } else if (mode.kind === 'detach') {
      await db.runAsync('UPDATE transactions SET account_id = NULL WHERE account_id = ?', [id]);
      await db.runAsync('UPDATE transactions SET to_account_id = NULL WHERE to_account_id = ?', [id]);
    } else {
      await db.runAsync("UPDATE sms_messages SET status = 'dismissed', txn_id = NULL WHERE txn_id IN (SELECT id FROM transactions WHERE account_id = ? OR to_account_id = ?)", [id, id]);
      await db.runAsync('DELETE FROM transactions WHERE account_id = ? OR to_account_id = ?', [id, id]);
    }
    await db.runAsync('UPDATE recurring SET account_id = NULL WHERE account_id = ?', [id]).catch(() => {});
    await db.runAsync('DELETE FROM accounts WHERE id = ?', [id]);
  });
  bumpData();
}

export async function setAccountArchived(db: SQLiteDatabase, id: string, archived: boolean) {
  await db.runAsync('UPDATE accounts SET archived = ? WHERE id = ?', [archived ? 1 : 0, id]);
  bumpData();
}

/** Saves a new order (ids top → bottom). Works for accounts and categories. */
export async function saveOrder(db: SQLiteDatabase, table: 'accounts' | 'categories', ids: string[]) {
  await db.withTransactionAsync(async () => {
    for (let i = 0; i < ids.length; i++) await db.runAsync(`UPDATE ${table} SET sort = ? WHERE id = ?`, [i, ids[i]]);
  });
  bumpData();
}

export async function deleteAccount(db: SQLiteDatabase, id: string) {
  const used = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM transactions WHERE account_id = ? OR to_account_id = ?', [id, id]);
  if (used && used.n > 0) await db.runAsync('UPDATE accounts SET archived = 1 WHERE id = ?', [id]);
  else await db.runAsync('DELETE FROM accounts WHERE id = ?', [id]);
  bumpData();
}

export async function updateAccountSmsBalance(db: SQLiteDatabase, id: string, balance: number, at: number) {
  await db.runAsync('UPDATE accounts SET sms_balance = ?, sms_balance_at = ? WHERE id = ? AND (sms_balance_at IS NULL OR sms_balance_at <= ?)', [
    balance,
    at,
    id,
    at,
  ]);
}

/** "27" matches last4 "0327"; "0327" matches "27". */
export async function findAccountByTail(db: SQLiteDatabase, tail: string): Promise<Account | null> {
  const rows = await db.getAllAsync<Account>("SELECT * FROM accounts WHERE archived = 0 AND last4 IS NOT NULL AND last4 != ''");
  return rows.find((a) => a.last4 && (a.last4.endsWith(tail) || tail.endsWith(a.last4))) ?? null;
}

/* ------------------------------------------------------------------ */
/* Categories                                                           */
/* ------------------------------------------------------------------ */

export async function listCategories(db: SQLiteDatabase, type?: CategoryType, includeArchived = false): Promise<Category[]> {
  if (includeArchived && type) return db.getAllAsync<Category>('SELECT * FROM categories WHERE type = ? ORDER BY archived, sort, name', [type]);
  return type
    ? db.getAllAsync<Category>('SELECT * FROM categories WHERE archived = 0 AND type = ? ORDER BY sort, name', [type])
    : db.getAllAsync<Category>('SELECT * FROM categories WHERE archived = 0 ORDER BY type, sort, name');
}

export async function saveCategory(db: SQLiteDatabase, c: Partial<Category> & { name: string; type: CategoryType }) {
  const id = c.id ?? randomUUID();
  const sort = c.sort ?? ((await db.getFirstAsync<{ m: number }>('SELECT COALESCE(MAX(sort),0)+1 m FROM categories'))?.m ?? 0);
  // parent_id: undefined = keep what it has; null = make it a main category
  const setParent = c.parent_id !== undefined ? 1 : 0;
  await db.runAsync(
    `INSERT INTO categories (id, name, type, icon, color, sort, archived, parent_id) VALUES (?,?,?,?,?,?,0,?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, icon=excluded.icon, color=excluded.color,
       parent_id = CASE WHEN ? = 1 THEN excluded.parent_id ELSE categories.parent_id END`,
    [id, c.name.trim(), c.type, c.icon ?? 'tag', c.color ?? '#64748B', sort, c.parent_id ?? null, setParent],
  );
  bumpData();
  return id;
}

/** Deletes a category for good. Its transactions are moved, left uncategorised, or deleted. */
export async function deleteCategoryWith(db: SQLiteDatabase, id: string, mode: DeleteMode) {
  await db.withTransactionAsync(async () => {
    if (mode.kind === 'move') {
      await db.runAsync('UPDATE transactions SET category_id = ? WHERE category_id = ?', [mode.to, id]);
      await db.runAsync('UPDATE recurring SET category_id = ? WHERE category_id = ?', [mode.to, id]);
      await db.runAsync('UPDATE OR REPLACE merchant_rules SET category_id = ? WHERE category_id = ?', [mode.to, id]);
    } else {
      if (mode.kind === 'deleteTxns') {
        await db.runAsync("UPDATE sms_messages SET status = 'dismissed', txn_id = NULL WHERE txn_id IN (SELECT id FROM transactions WHERE category_id = ?)", [id]);
        await db.runAsync('DELETE FROM transactions WHERE category_id = ?', [id]);
      } else await db.runAsync('UPDATE transactions SET category_id = NULL WHERE category_id = ?', [id]);
      await db.runAsync('UPDATE recurring SET category_id = NULL WHERE category_id = ?', [id]);
      await db.runAsync('DELETE FROM merchant_rules WHERE category_id = ?', [id]);
    }
    await db.runAsync('DELETE FROM budgets WHERE category_id = ?', [id]);
    // its sub-categories become main categories
    await db.runAsync('UPDATE categories SET parent_id = NULL WHERE parent_id = ?', [id]);
    await db.runAsync('DELETE FROM categories WHERE id = ?', [id]);
  });
  bumpData();
}

export async function setCategoryArchived(db: SQLiteDatabase, id: string, archived: boolean) {
  await db.runAsync('UPDATE categories SET archived = ? WHERE id = ?', [archived ? 1 : 0, id]);
  bumpData();
}

export async function deleteCategory(db: SQLiteDatabase, id: string) {
  const used = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM transactions WHERE category_id = ?', [id]);
  if (used && used.n > 0) await db.runAsync('UPDATE categories SET archived = 1 WHERE id = ?', [id]);
  else await db.runAsync('DELETE FROM categories WHERE id = ?', [id]);
  await db.runAsync('DELETE FROM budgets WHERE category_id = ?', [id]);
  await db.runAsync('DELETE FROM merchant_rules WHERE category_id = ?', [id]);
  bumpData();
}

export async function findCategoryByName(db: SQLiteDatabase, name: string, type: CategoryType) {
  return db.getFirstAsync<Category>('SELECT * FROM categories WHERE archived = 0 AND type = ? AND lower(name) = lower(?)', [type, name]);
}

/* ------------------------------------------------------------------ */
/* Transactions                                                         */
/* ------------------------------------------------------------------ */

export type TxnFilter = {
  from?: number;
  to?: number;
  type?: TxnType | 'all';
  categoryId?: string;
  accountId?: string;
  source?: TxnSource;
  search?: string;
  minAmount?: number;
  maxAmount?: number;
  limit?: number;
};

function whereFor(f: TxnFilter): { sql: string; params: SQLiteBindValue[] } {
  const w: string[] = [];
  const p: SQLiteBindValue[] = [];
  const add = (sql: string, ...vals: SQLiteBindValue[]) => {
    w.push(sql);
    p.push(...vals);
  };
  if (f.from != null) add('t.date >= ?', f.from);
  if (f.to != null) add('t.date < ?', f.to);
  if (f.type && f.type !== 'all') add('t.type = ?', f.type);
  // a main category also matches its sub-categories (Fuel → Petrol, Diesel…)
  if (f.categoryId) add('(t.category_id = ? OR t.category_id IN (SELECT id FROM categories WHERE parent_id = ?))', f.categoryId, f.categoryId);
  if (f.accountId) add('(t.account_id = ? OR t.to_account_id = ?)', f.accountId, f.accountId);
  if (f.source) add('t.source = ?', f.source);
  if (f.minAmount != null) add('t.amount >= ?', f.minAmount);
  if (f.maxAmount != null) add('t.amount <= ?', f.maxAmount);
  if (f.search?.trim()) {
    const q = `%${f.search.trim().toLowerCase()}%`;
    add(
      `(lower(COALESCE(t.note,'')) LIKE ? OR lower(COALESCE(t.merchant,'')) LIKE ? OR lower(COALESCE(c.name,'')) LIKE ? OR CAST(t.amount AS TEXT) LIKE ?)`,
      q,
      q,
      q,
      q,
    );
  }
  return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', params: p };
}

export async function listTxns(db: SQLiteDatabase, f: TxnFilter = {}): Promise<TxnView[]> {
  const { sql, params } = whereFor(f);
  return db.getAllAsync<TxnView>(
    `SELECT t.*, c.name category_name, c.icon category_icon, c.color category_color,
            a.name account_name, ta.name to_account_name
     FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN accounts a ON a.id = t.account_id
     LEFT JOIN accounts ta ON ta.id = t.to_account_id
     ${sql}
     ORDER BY t.date DESC, t.created_at DESC
     ${f.limit ? `LIMIT ${Math.floor(f.limit)}` : ''}`,
    params,
  );
}

export async function getTxn(db: SQLiteDatabase, id: string) {
  return db.getFirstAsync<Transaction>('SELECT * FROM transactions WHERE id = ?', [id]);
}

export type TxnInput = {
  id?: string;
  type: TxnType;
  amount: number;
  category_id?: string | null;
  account_id?: string | null;
  to_account_id?: string | null;
  date: number;
  note?: string | null;
  merchant?: string | null;
  payment_mode?: PaymentMode;
  source?: TxnSource;
  sms_hash?: string | null;
  tags?: string | null;
};

export async function saveTxn(db: SQLiteDatabase, t: TxnInput, opts: { silent?: boolean } = {}): Promise<string> {
  const now = Date.now();
  const id = t.id ?? randomUUID();
  await db.runAsync(
    `INSERT INTO transactions (id, type, amount, category_id, account_id, to_account_id, date, note, merchant, payment_mode, source, sms_hash, tags, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET type=excluded.type, amount=excluded.amount, category_id=excluded.category_id,
       account_id=excluded.account_id, to_account_id=excluded.to_account_id, date=excluded.date, note=excluded.note,
       merchant=excluded.merchant, payment_mode=excluded.payment_mode, tags=excluded.tags, updated_at=excluded.updated_at`,
    [
      id,
      t.type,
      roundMoney(Math.abs(t.amount)),
      t.type === 'transfer' ? null : (t.category_id ?? null),
      t.account_id ?? null,
      t.type === 'transfer' ? (t.to_account_id ?? null) : null,
      t.date,
      t.note?.trim() || null,
      t.merchant?.trim() || null,
      t.payment_mode ?? 'other',
      t.source ?? 'manual',
      t.sms_hash ?? null,
      t.tags?.trim() || null,
      now,
      now,
    ],
  );
  if (!opts.silent) bumpData();
  return id;
}

export async function deleteTxn(db: SQLiteDatabase, id: string) {
  await db.runAsync('DELETE FROM transactions WHERE id = ?', [id]);
  // Rows from a Google Sheet / an auto-added bill: remember, so a later sync or bill run does not add them back.
  if (id.startsWith('sheet-') || id.startsWith('rec-')) await db.runAsync('INSERT OR REPLACE INTO sync_tombstones (id, at) VALUES (?, ?)', [id, Date.now()]);
  // The SMS that created it should not be imported again on the next scan.
  await db.runAsync("UPDATE sms_messages SET status = 'dismissed', txn_id = NULL WHERE txn_id = ?", [id]);
  bumpData();
}

/** How far apart (ms) a manual entry and its bank SMS may be and still count as the same spend. */
export const SMS_MATCH_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Entries added by hand (or from a sheet / bill) that a bank SMS could be the alert for:
 * same type and amount, within ±2 days, not linked to an SMS yet, not cash, and not on
 * a different account. Closest date first.
 */
export async function findSmsMatches(
  db: SQLiteDatabase,
  m: { type: TxnType; amount: number; date: number; account_id?: string | null },
): Promise<Transaction[]> {
  const acc = m.account_id ?? null;
  return db.getAllAsync<Transaction>(
    `SELECT * FROM transactions
     WHERE sms_hash IS NULL AND source != 'sms' AND type = ? AND ABS(amount - ?) < 0.005
       AND date BETWEEN ? AND ?
       AND payment_mode != 'cash'
       AND (account_id IS NULL OR account_id NOT IN (SELECT id FROM accounts WHERE type = 'cash'))
       AND (? IS NULL OR account_id IS NULL OR account_id = ?)
     ORDER BY ABS(date - ?) LIMIT 5`,
    [m.type, Math.abs(m.amount), m.date - SMS_MATCH_WINDOW_MS, m.date + SMS_MATCH_WINDOW_MS, acc, acc, m.date],
  );
}

/**
 * Links a bank SMS to an entry the user already added, instead of adding it again.
 * Empty fields of the entry (account, merchant, category, payment mode) are filled from the SMS.
 * Returns false when the entry is gone or already linked to another SMS.
 */
export async function linkSmsToTxn(
  db: SQLiteDatabase,
  txnId: string,
  smsHash: string,
  fill: { account_id?: string | null; merchant?: string | null; category_id?: string | null; payment_mode?: PaymentMode | null } = {},
): Promise<boolean> {
  const r = await db.runAsync(
    `UPDATE transactions SET sms_hash = ?,
       account_id = COALESCE(account_id, ?),
       merchant = COALESCE(NULLIF(merchant, ''), ?),
       category_id = CASE WHEN type = 'transfer' THEN category_id ELSE COALESCE(category_id, ?) END,
       payment_mode = CASE WHEN payment_mode = 'other' AND ? IS NOT NULL THEN ? ELSE payment_mode END,
       updated_at = ?
     WHERE id = ? AND sms_hash IS NULL`,
    [smsHash, fill.account_id ?? null, fill.merchant?.trim() || null, fill.category_id ?? null, fill.payment_mode ?? null, fill.payment_mode ?? null, Date.now(), txnId],
  );
  return r.changes > 0;
}

/** For a new manual entry: bank-SMS entries with the same type and amount within ±2 days. */
export async function findSmsTwins(db: SQLiteDatabase, m: { type: TxnType; amount: number; date: number; excludeId?: string }) {
  return db.getAllAsync<Transaction>(
    `SELECT * FROM transactions
     WHERE sms_hash IS NOT NULL AND type = ? AND ABS(amount - ?) < 0.005 AND date BETWEEN ? AND ? AND id != ?
     ORDER BY ABS(date - ?) LIMIT 3`,
    [m.type, Math.abs(m.amount), m.date - SMS_MATCH_WINDOW_MS, m.date + SMS_MATCH_WINDOW_MS, m.excludeId ?? '', m.date],
  );
}

export async function duplicateTxn(db: SQLiteDatabase, id: string) {
  const t = await getTxn(db, id);
  if (!t) return;
  await saveTxn(db, { ...t, id: undefined, date: Date.now(), source: 'manual', sms_hash: null });
}

/* ------------------------------------------------------------------ */
/* Aggregates for dashboard / reports                                   */
/* ------------------------------------------------------------------ */

export type Summary = { income: number; expense: number; count: number; smsCount: number };

export async function summary(db: SQLiteDatabase, from: number, to: number): Promise<Summary> {
  const r = await db.getFirstAsync<Summary>(
    `SELECT COALESCE(SUM(CASE WHEN type='income' THEN amount END),0) income,
            COALESCE(SUM(CASE WHEN type='expense' THEN amount END),0) expense,
            COUNT(*) count,
            COALESCE(SUM(CASE WHEN source='sms' THEN 1 ELSE 0 END),0) smsCount
     FROM transactions WHERE date >= ? AND date < ?`,
    [from, to],
  );
  return r ?? { income: 0, expense: 0, count: 0, smsCount: 0 };
}

export type CategoryTotal = { category_id: string | null; name: string; icon: string; color: string; total: number; count: number };

/** Totals per main category: sub-categories (Petrol, Bike EMI…) count towards their parent, like budgets do. */
export async function categoryTotals(db: SQLiteDatabase, from: number, to: number, type: 'expense' | 'income' = 'expense') {
  return db.getAllAsync<CategoryTotal>(
    `SELECT COALESCE(p.id, c.id) category_id, COALESCE(p.name, c.name, 'Uncategorised') name,
            COALESCE(p.icon, c.icon, 'help-circle-outline') icon, COALESCE(p.color, c.color, '#94A3B8') color,
            SUM(t.amount) total, COUNT(*) count
     FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN categories p ON p.id = c.parent_id
     WHERE t.type = ? AND t.date >= ? AND t.date < ?
     GROUP BY COALESCE(p.id, c.id) ORDER BY total DESC`,
    [type, from, to],
  );
}

export async function dailyTotals(db: SQLiteDatabase, from: number, to: number) {
  return db.getAllAsync<{ day: string; income: number; expense: number }>(
    `SELECT ${LOCAL_DAY} day,
            COALESCE(SUM(CASE WHEN t.type='income' THEN t.amount END),0) income,
            COALESCE(SUM(CASE WHEN t.type='expense' THEN t.amount END),0) expense
     FROM transactions t WHERE t.date >= ? AND t.date < ? GROUP BY day ORDER BY day`,
    [from, to],
  );
}

export async function monthlyTotals(db: SQLiteDatabase, from: number, to: number) {
  return db.getAllAsync<{ month: string; income: number; expense: number }>(
    `SELECT ${LOCAL_MONTH} month,
            COALESCE(SUM(CASE WHEN t.type='income' THEN t.amount END),0) income,
            COALESCE(SUM(CASE WHEN t.type='expense' THEN t.amount END),0) expense
     FROM transactions t WHERE t.date >= ? AND t.date < ? GROUP BY month ORDER BY month`,
    [from, to],
  );
}

export async function topMerchants(db: SQLiteDatabase, from: number, to: number, limit = 6) {
  return db.getAllAsync<{ merchant: string; total: number; count: number }>(
    `SELECT merchant, SUM(amount) total, COUNT(*) count FROM transactions
     WHERE type='expense' AND merchant IS NOT NULL AND merchant != '' AND date >= ? AND date < ?
     GROUP BY lower(merchant) ORDER BY total DESC LIMIT ?`,
    [from, to, limit],
  );
}

export async function paymentModeTotals(db: SQLiteDatabase, from: number, to: number) {
  return db.getAllAsync<{ payment_mode: PaymentMode; total: number; count: number }>(
    `SELECT payment_mode, SUM(amount) total, COUNT(*) count FROM transactions
     WHERE type='expense' AND date >= ? AND date < ? GROUP BY payment_mode ORDER BY total DESC`,
    [from, to],
  );
}

export async function weekdayTotals(db: SQLiteDatabase, from: number, to: number) {
  return db.getAllAsync<{ wd: string; total: number }>(
    `SELECT strftime('%w', t.date / 1000, 'unixepoch', 'localtime') wd, SUM(t.amount) total
     FROM transactions t WHERE t.type='expense' AND t.date >= ? AND t.date < ? GROUP BY wd`,
    [from, to],
  );
}

export async function biggestExpenses(db: SQLiteDatabase, from: number, to: number, limit = 5) {
  return listTxns(db, { from, to, type: 'expense' }).then((rows) => rows.sort((a, b) => b.amount - a.amount).slice(0, limit));
}

/* ------------------------------------------------------------------ */
/* Budgets                                                              */
/* ------------------------------------------------------------------ */

export async function listBudgets(db: SQLiteDatabase, from: number, to: number): Promise<BudgetView[]> {
  return db.getAllAsync<BudgetView>(
    `SELECT b.*, c.name category_name, c.icon category_icon, c.color category_color,
       COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.type='expense' AND t.date >= ? AND t.date < ?
                 AND (b.category_id IS NULL OR t.category_id = b.category_id
                      OR t.category_id IN (SELECT id FROM categories WHERE parent_id = b.category_id))), 0) spent
     FROM budgets b LEFT JOIN categories c ON c.id = b.category_id
     ORDER BY b.category_id IS NOT NULL, c.sort`,
    [from, to],
  );
}

export async function saveBudget(db: SQLiteDatabase, categoryId: string | null, amount: number) {
  const existing = await db.getFirstAsync<Budget>(
    categoryId ? 'SELECT * FROM budgets WHERE category_id = ?' : 'SELECT * FROM budgets WHERE category_id IS NULL',
    categoryId ? [categoryId] : [],
  );
  if (existing) await db.runAsync('UPDATE budgets SET amount = ? WHERE id = ?', [amount, existing.id]);
  else await db.runAsync('INSERT INTO budgets (id, category_id, amount, created_at) VALUES (?,?,?,?)', [randomUUID(), categoryId, amount, Date.now()]);
  bumpData();
}

export async function deleteBudget(db: SQLiteDatabase, id: string) {
  await db.runAsync('DELETE FROM budgets WHERE id = ?', [id]);
  bumpData();
}

/* ------------------------------------------------------------------ */
/* Recurring bills                                                      */
/* ------------------------------------------------------------------ */

export async function listRecurring(db: SQLiteDatabase) {
  return db.getAllAsync<Recurring & { category_name: string | null; category_icon: string | null; category_color: string | null }>(
    `SELECT r.*, c.name category_name, c.icon category_icon, c.color category_color
     FROM recurring r LEFT JOIN categories c ON c.id = r.category_id ORDER BY r.active DESC, r.next_date`,
  );
}

export async function saveRecurring(db: SQLiteDatabase, r: Partial<Recurring> & { title: string; amount: number; next_date: number }) {
  const id = r.id ?? randomUUID();
  await db.runAsync(
    `INSERT INTO recurring (id, title, amount, type, category_id, account_id, frequency, next_date, remind_days_before, auto_add, active, notification_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET title=excluded.title, amount=excluded.amount, type=excluded.type, category_id=excluded.category_id,
       account_id=excluded.account_id, frequency=excluded.frequency, next_date=excluded.next_date,
       remind_days_before=excluded.remind_days_before, auto_add=excluded.auto_add, active=excluded.active, notification_id=excluded.notification_id`,
    [
      id,
      r.title.trim(),
      r.amount,
      r.type ?? 'expense',
      r.category_id ?? null,
      r.account_id ?? null,
      r.frequency ?? 'monthly',
      r.next_date,
      r.remind_days_before ?? 1,
      r.auto_add ?? 0,
      r.active ?? 1,
      r.notification_id ?? null,
      r.created_at ?? Date.now(),
    ],
  );
  bumpData();
  return id;
}

export async function deleteRecurring(db: SQLiteDatabase, id: string) {
  await db.runAsync('DELETE FROM recurring WHERE id = ?', [id]);
  bumpData();
}

/* ------------------------------------------------------------------ */
/* SMS queue                                                            */
/* ------------------------------------------------------------------ */

export async function smsExists(db: SQLiteDatabase, hash: string) {
  const r = await db.getFirstAsync<{ id: string }>('SELECT id FROM sms_messages WHERE id = ?', [hash]);
  return !!r;
}

export async function insertSms(db: SQLiteDatabase, m: Omit<SmsMessage, 'created_at'>) {
  await db.runAsync(
    'INSERT OR IGNORE INTO sms_messages (id, sms_id, address, body, date, status, parsed, txn_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [m.id, m.sms_id, m.address, m.body, m.date, m.status, m.parsed, m.txn_id, Date.now()],
  );
}

export async function listSms(db: SQLiteDatabase, statuses: SmsStatus[], limit = 300) {
  return db.getAllAsync<SmsMessage>(
    `SELECT * FROM sms_messages WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY date DESC LIMIT ${limit}`,
    statuses,
  );
}

export async function setSmsStatus(db: SQLiteDatabase, id: string, status: SmsStatus, txnId: string | null = null) {
  await db.runAsync('UPDATE sms_messages SET status = ?, txn_id = COALESCE(?, txn_id) WHERE id = ?', [status, txnId, id]);
  bumpData();
}

export async function smsCounts(db: SQLiteDatabase) {
  const rows = await db.getAllAsync<{ status: SmsStatus; n: number }>('SELECT status, COUNT(*) n FROM sms_messages GROUP BY status');
  const out: Record<SmsStatus, number> = { pending: 0, imported: 0, ignored: 0, upcoming: 0, dismissed: 0 };
  for (const r of rows) out[r.status] = r.n;
  return out;
}

/* ------------------------------------------------------------------ */
/* Merchant → category rules (learned from user edits)                  */
/* ------------------------------------------------------------------ */

export const normMerchant = (m: string) => m.trim().toLowerCase().replace(/\s+/g, ' ');

export async function listRules(db: SQLiteDatabase) {
  return db.getAllAsync<MerchantRuleView>(
    `SELECT r.*, c.name category_name, c.icon category_icon, c.color category_color
     FROM merchant_rules r LEFT JOIN categories c ON c.id = r.category_id ORDER BY r.pattern`,
  );
}

export async function upsertRule(db: SQLiteDatabase, merchant: string, categoryId: string) {
  const pattern = normMerchant(merchant);
  if (!pattern) return;
  await db.runAsync(
    'INSERT INTO merchant_rules (id, pattern, category_id, created_at) VALUES (?,?,?,?) ON CONFLICT(pattern) DO UPDATE SET category_id = excluded.category_id',
    [randomUUID(), pattern, categoryId, Date.now()],
  );
  bumpData();
}

export async function deleteRule(db: SQLiteDatabase, id: string) {
  await db.runAsync('DELETE FROM merchant_rules WHERE id = ?', [id]);
  bumpData();
}

/** Apply a new rule to past transactions of the same merchant. */
export async function recategorizeMerchant(db: SQLiteDatabase, merchant: string, categoryId: string) {
  const r = await db.runAsync("UPDATE transactions SET category_id = ?, updated_at = ? WHERE type = 'expense' AND lower(trim(merchant)) = ?", [
    categoryId,
    Date.now(),
    normMerchant(merchant),
  ]);
  bumpData();
  return r.changes;
}

/* ------------------------------------------------------------------ */
/* Backup / restore                                                     */
/* ------------------------------------------------------------------ */

const BACKUP_TABLES = ['accounts', 'categories', 'transactions', 'budgets', 'recurring', 'merchant_rules', 'goals', 'settings'] as const;

/** Settings that belong to this phone / login, never taken from (or put in) a backup. */
const DEVICE_SETTINGS = ['authUser', 'authSkipped', 'driveLastBackup', 'smsLastScan', 'reminderNotificationId', 'appLock', 'sheetLastSync', 'sheetLastStatus', 'sheetLastOk'];
const DEVICE_IN = DEVICE_SETTINGS.map(() => '?').join(',');

export async function exportAll(db: SQLiteDatabase) {
  const data: Record<string, unknown[]> = {};
  for (const t of BACKUP_TABLES)
    data[t] = t === 'settings' ? await db.getAllAsync(`SELECT * FROM settings WHERE key NOT IN (${DEVICE_IN})`, DEVICE_SETTINGS) : await db.getAllAsync(`SELECT * FROM ${t}`);
  return { app: 'money-manager', version: 1, exportedAt: Date.now(), data };
}

export async function importAll(db: SQLiteDatabase, backup: { app?: string; data?: Record<string, Record<string, unknown>[]> }) {
  if (backup?.app !== 'money-manager' || !backup.data) throw new Error('Not a Money Manager backup file');
  await db.withTransactionAsync(async () => {
    for (const t of BACKUP_TABLES) {
      const rows = backup.data![t];
      if (!Array.isArray(rows)) continue;
      if (t === 'settings') await db.runAsync(`DELETE FROM settings WHERE key NOT IN (${DEVICE_IN})`, DEVICE_SETTINGS);
      else await db.runAsync(`DELETE FROM ${t}`);
      for (const row of rows) {
        if (t === 'settings' && DEVICE_SETTINGS.includes(String(row.key))) continue;
        const cols = Object.keys(row).filter((k) => /^[a-z_0-9]+$/.test(k));
        if (!cols.length) continue;
        await db.runAsync(
          `INSERT OR REPLACE INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
          cols.map((c) => row[c] as SQLiteBindValue),
        );
      }
    }
  });
  bumpData();
}

export async function wipeAll(db: SQLiteDatabase) {
  await db.withTransactionAsync(async () => {
    for (const t of ['transactions', 'budgets', 'recurring', 'sms_messages', 'merchant_rules']) await db.runAsync(`DELETE FROM ${t}`);
  });
  bumpData();
}

/* ------------------------------------------------------------------ */
/* Savings goals                                                        */
/* ------------------------------------------------------------------ */

export async function listGoals(db: SQLiteDatabase, includeArchived = false) {
  return db.getAllAsync<Goal>(`SELECT * FROM goals ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY archived, created_at`);
}

export async function saveGoal(db: SQLiteDatabase, g: Partial<Goal> & { name: string; target: number }) {
  const id = g.id ?? randomUUID();
  await db.runAsync(
    `INSERT INTO goals (id, name, target, saved, icon, color, deadline, note, archived, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, target=excluded.target, saved=excluded.saved, icon=excluded.icon, color=excluded.color,
       deadline=excluded.deadline, note=excluded.note, archived=excluded.archived`,
    [id, g.name.trim(), Math.abs(g.target), Math.max(0, g.saved ?? 0), g.icon ?? 'piggy-bank', g.color ?? '#0F766E', g.deadline ?? null, g.note?.trim() || null, g.archived ?? 0, g.created_at ?? Date.now()],
  );
  bumpData();
  return id;
}

export async function addToGoal(db: SQLiteDatabase, id: string, amount: number) {
  await db.runAsync('UPDATE goals SET saved = MAX(0, saved + ?) WHERE id = ?', [amount, id]);
  bumpData();
}

export async function deleteGoal(db: SQLiteDatabase, id: string) {
  await db.runAsync('DELETE FROM goals WHERE id = ?', [id]);
  bumpData();
}

/* ------------------------------------------------------------------ */
/* Sheet sync helpers                                                   */
/* ------------------------------------------------------------------ */

export async function isTombstoned(db: SQLiteDatabase, id: string) {
  return !!(await db.getFirstAsync('SELECT 1 FROM sync_tombstones WHERE id = ?', [id]));
}

export async function txnExists(db: SQLiteDatabase, id: string) {
  return !!(await db.getFirstAsync('SELECT 1 FROM transactions WHERE id = ?', [id]));
}
