import type { SQLiteDatabase, SQLiteBindValue } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import dayjs from 'dayjs';
import { bumpData } from '@/store/dataVersion';
import type {
  Account,
  AccountWithBalance,
  Attachment,
  AttachmentView,
  Budget,
  BudgetView,
  Category,
  CategoryType,
  Goal,
  Lending,
  PocketView,
  AppNotification,
  NotifKind,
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
import { emiDueDate, installmentNumber, installmentAmount, MAX_EMI_MONTHS } from '@/lib/emi';
import { write } from './write';
import { cardDetails, checkLimitOwner, linkBankCards } from './cardUsers';
import { backfillInstallments, repairCashPaymentModes, seedDefaults, seedSubcategories } from './schema';
import { smsScanAfterRestore } from '@/lib/driveSync';
import { personIn, pickLending } from '@/lib/lendMatch';

const LOCAL_DAY = `strftime('%Y-%m-%d', t.date / 1000, 'unixepoch', 'localtime')`;
const LOCAL_MONTH = `strftime('%Y-%m', t.date / 1000, 'unixepoch', 'localtime')`;

/* ------------------------------------------------------------------ */
/* Accounts                                                             */
/* ------------------------------------------------------------------ */

/** Balance as of the same instant as the card dashboard. Future entries stay in Activity. */
const PLAIN_BALANCE_SQL = `
  a.opening_balance
  + COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.account_id = a.id AND t.type = 'income' AND t.date <= clock.cutoff), 0)
  - COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.account_id = a.id AND t.type IN ('expense','transfer') AND t.date <= clock.cutoff), 0)
  + COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.to_account_id = a.id AND t.type = 'transfer' AND t.date <= clock.cutoff), 0)`;

/**
 * Entries after the bank SMS balance; the SMS's own entry (even a hand-added one it was linked to) is already in it.
 * An entry linked to a bank SMS counts from that SMS's time, not the time typed on it: a hand entry saved at 10:30
 * for a 10:00 SMS is already inside a 10:15 balance.
 */
/**
 * `side` = which SMS of the entry is this account's: a transfer between own accounts has two (the debit SMS of the
 * "from" account, the credit SMS of the "to" one), and the "to" account's balance SMS may even come first.
 */
const afterSms = (side: 'expense' | 'income') => `t.date <= clock.cutoff AND COALESCE(
    (SELECT MAX(s.date) FROM sms_messages s WHERE s.txn_id = t.id AND json_extract(s.parsed, '$.type') = '${side}'),
    (SELECT s.date FROM sms_messages s WHERE t.sms_hash IS NOT NULL AND s.id = t.sms_hash),
    t.date) > a.sms_balance_at
  AND (a.sms_balance_hash IS NULL OR ((t.sms_hash IS NULL OR t.sms_hash != a.sms_balance_hash)
    AND NOT EXISTS (SELECT 1 FROM sms_messages s WHERE s.id = a.sms_balance_hash AND s.txn_id = t.id)))`;

/** True when the account follows its bank SMS balance (bank / wallet accounts; card SMS show a limit, not a balance). */
const FOLLOWS_SMS = `a.balance_from_sms = 1 AND a.sms_balance IS NOT NULL AND a.sms_balance_at IS NOT NULL AND a.type != 'card'`;

/**
 * Account balance. With a bank SMS balance: that balance + entries after it, so money that was in the
 * account before the app (or SMS the app never read) is counted, and older entries are not counted twice.
 */
const BALANCE_SQL = `
  CASE WHEN ${FOLLOWS_SMS} AND a.sms_balance_at <= clock.cutoff THEN
    a.sms_balance
    + COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.account_id = a.id AND t.type = 'income' AND ${afterSms('income')}), 0)
    - COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.account_id = a.id AND t.type IN ('expense','transfer') AND ${afterSms('expense')}), 0)
    + COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.to_account_id = a.id AND t.type = 'transfer' AND ${afterSms('income')}), 0)
  ELSE ${PLAIN_BALANCE_SQL} END`;

export async function listAccounts(db: SQLiteDatabase, includeArchived = false, asOf = Date.now()): Promise<AccountWithBalance[]> {
  return db.getAllAsync<AccountWithBalance>(
    `SELECT a.*, (${BALANCE_SQL}) AS balance FROM accounts a CROSS JOIN (SELECT ? AS cutoff) clock
     ${includeArchived ? '' : 'WHERE a.archived = 0'} ORDER BY a.archived, a.sort, a.created_at`, [asOf],
  );
}

export type AccountInput = Partial<Account> & { name: string };

export async function saveAccount(db: SQLiteDatabase, a: AccountInput): Promise<string> {
  const id = a.id ?? randomUUID();
  if (a.credit_limit != null && (!Number.isFinite(a.credit_limit) || a.credit_limit <= 0)) throw new Error('Enter a positive credit limit');
  if ([a.statement_day, a.payment_day].some(day => day != null && (!Number.isInteger(day) || day < 1 || day > 31))) {
    throw new Error('Choose billing days from 1 to 31');
  }
  const save = async () => {
  const extra = await cardDetails(db, id, a);
  await db.runAsync(
    `INSERT INTO accounts (id, name, type, last4, bank, opening_balance, color, icon, archived, created_at, credit_limit, statement_day, payment_day,
        shared_limit_id,share_bank_limit,debit_last4,cycle_start,cycle_end)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, last4=excluded.last4, bank=excluded.bank,
       opening_balance=excluded.opening_balance, color=excluded.color, icon=excluded.icon, archived=excluded.archived,
       shared_limit_id=excluded.shared_limit_id,share_bank_limit=excluded.share_bank_limit,debit_last4=excluded.debit_last4,
       cycle_start=excluded.cycle_start,cycle_end=excluded.cycle_end,
       credit_limit=CASE WHEN ? THEN excluded.credit_limit ELSE accounts.credit_limit END,
       statement_day=COALESCE(?,accounts.statement_day), payment_day=COALESCE(?,accounts.payment_day)`,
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
      extra.owner ? null : a.credit_limit ?? null, extra.statement ?? 7, a.payment_day ?? 27,
      extra.owner, extra.all, extra.debit, extra.start, extra.end,
      extra.owner || a.credit_limit !== undefined ? 1 : 0, extra.statement ?? null, a.payment_day ?? null,
    ],
  );
  if (extra.all && extra.bank) await linkBankCards(db, id, extra.bank);
  if (a.used_by !== undefined || a.type !== 'card') await db.runAsync('UPDATE accounts SET used_by = ? WHERE id = ?', [a.type === 'card' ? a.used_by?.trim() || null : null, id]);
  };
  // Plain account creation may already run inside a CSV/SMS write.
  if (a.share_bank_limit || a.shared_limit_id || a.id) await write(db, save);
  else await save();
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
  const affected = { bills: new Set<string>(), lendings: new Set<string>() };
  await write(db, async () => {
    await checkLimitOwner(db, id);
    if (await db.getFirstAsync(`SELECT 1 WHERE EXISTS(SELECT 1 FROM transactions WHERE (account_id=? OR to_account_id=?) AND split_id IS NOT NULL)
      OR EXISTS(SELECT 1 FROM borrows WHERE account_id=?) OR EXISTS(SELECT 1 FROM borrow_payments WHERE account_id=?)
      OR EXISTS(SELECT 1 FROM pf_entries WHERE account_id=?) OR EXISTS(SELECT 1 FROM card_emis WHERE account_id=?)`,[id,id,id,id,id,id])) throw new Error('This account has splits, loans, PF entries or card EMIs. Hide it to keep its history.');
    await db.runAsync('UPDATE transactions SET card_user_id=NULL WHERE account_id=?',[id]);
    await db.runAsync('DELETE FROM card_users WHERE account_id=?',[id]);
    if (mode.kind === 'move') {
      await db.runAsync('UPDATE transactions SET account_id = ? WHERE account_id = ?', [mode.to, id]);
      await db.runAsync('UPDATE transactions SET to_account_id = ? WHERE to_account_id = ?', [mode.to, id]);
      // a transfer into the same account is meaningless now
      await deleteLinkedRows(db, affected, "type = 'transfer' AND account_id = ? AND to_account_id = ?", [mode.to, mode.to]);
    } else if (mode.kind === 'detach') {
      await db.runAsync('UPDATE transactions SET account_id = NULL WHERE account_id = ?', [id]);
      await db.runAsync('UPDATE transactions SET to_account_id = NULL WHERE to_account_id = ?', [id]);
    } else {
      await deleteLinkedRows(db, affected, 'account_id = ? OR to_account_id = ?', [id, id]);
    }
    await db.runAsync('UPDATE recurring SET account_id = ? WHERE account_id = ?', [mode.kind === 'move' ? mode.to : null, id]);
    // pocket entries added to this account: moved with it, else back to kept aside (their income / expense goes)
    if (mode.kind === 'move') await db.runAsync('UPDATE pocket SET account_id = ? WHERE account_id = ?', [mode.to, id]);
    else {
      await db.runAsync("DELETE FROM transactions WHERE id IN (SELECT 'pocket-' || p.id FROM pocket p WHERE p.account_id = ?)", [id]);
      const detached = await db.runAsync('UPDATE pocket SET account_id = NULL WHERE account_id = ?', [id]);
      if (detached.changes) await checkPocketBalance(db);
    }
    // money reminders follow their lent-out row (moved / no account), or editing one later would point it at the
    // deleted account and the money would drop out of every balance
    await db.runAsync('UPDATE lendings SET account_id = ? WHERE account_id = ?', [mode.kind === 'move' ? mode.to : null, id]);
    // its extra SMS account numbers follow it (or go)
    if (mode.kind === 'move') await db.runAsync('UPDATE account_aliases SET account_id = ? WHERE account_id = ?', [mode.to, id]);
    else await db.runAsync('DELETE FROM account_aliases WHERE account_id = ?', [id]);
    await db.runAsync('DELETE FROM accounts WHERE id = ?', [id]);
  });
  bumpData();
  return affected;
}

export async function setAccountArchived(db: SQLiteDatabase, id: string, archived: boolean) {
  if (archived) await checkLimitOwner(db,id);
  await db.runAsync('UPDATE accounts SET archived = ? WHERE id = ?', [archived ? 1 : 0, id]);
  bumpData();
}

/** Saves a new order (ids top → bottom). Works for accounts and categories. */
export async function saveOrder(db: SQLiteDatabase, table: 'accounts' | 'categories', ids: string[]) {
  await write(db, async () => {
    for (let i = 0; i < ids.length; i++) await db.runAsync(`UPDATE ${table} SET sort = ? WHERE id = ?`, [i, ids[i]]);
  });
  bumpData();
}

export async function deleteAccount(db: SQLiteDatabase, id: string) {
  await checkLimitOwner(db,id);
  const used = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM transactions WHERE account_id = ? OR to_account_id = ?', [id, id]);
  if (used && used.n > 0) await db.runAsync('UPDATE accounts SET archived = 1 WHERE id = ?', [id]);
  else await deleteAccountWith(db, id, { kind: 'detach' });
  bumpData();
}

/** Keeps the newest bank SMS balance of an account (an older SMS read later does not replace it). */
export async function updateAccountSmsBalance(db: SQLiteDatabase, id: string, balance: number, at: number, smsHash: string | null = null) {
  await db.runAsync('UPDATE accounts SET sms_balance = ?, sms_balance_at = ?, sms_balance_hash = ? WHERE id = ? AND (sms_balance_at IS NULL OR sms_balance_at <= ?)', [
    balance,
    at,
    smsHash,
    id,
    at,
  ]);
  bumpData();
}

/** Same rule as FOLLOWS_SMS, for screens. */
export const followsSmsBalance = (a: Pick<Account, 'balance_from_sms' | 'sms_balance' | 'sms_balance_at' | 'type'>) =>
  a.balance_from_sms !== 0 && a.sms_balance != null && a.sms_balance_at != null && a.type !== 'card';

/**
 * Follow the bank SMS balance, or not. Switching off keeps today's balance: the opening balance
 * takes the difference, and from then on it is opening balance + entries.
 */
export async function setBalanceFromSms(db: SQLiteDatabase, id: string, on: boolean) {
  if (!on) {
    const r = await db.getFirstAsync<{ shown: number; plain: number }>(
      `SELECT (${BALANCE_SQL}) AS shown, (${PLAIN_BALANCE_SQL}) AS plain FROM accounts a CROSS JOIN (SELECT ? AS cutoff) clock WHERE a.id = ?`,
      [Date.now(), id]);
    if (r) await db.runAsync('UPDATE accounts SET opening_balance = opening_balance + ? WHERE id = ?', [roundMoney(r.shown - r.plain), id]);
  }
  await db.runAsync('UPDATE accounts SET balance_from_sms = ? WHERE id = ?', [on ? 1 : 0, id]);
  bumpData();
}

/** "27" matches last4 "0327"; "0327" matches "27". */
export async function accountTailMatches(db: SQLiteDatabase, tail: string) {
  if (!tail) return [];
  const rows = await db.getAllAsync<Account>('SELECT * FROM accounts WHERE archived = 0');
  const users = await db.getAllAsync<{account_id:string;last4:string}>('SELECT account_id,last4 FROM card_users WHERE archived=0 AND last4 IS NOT NULL');
  // extra account numbers the bank SMS use, mapped by hand (People & SMS names → Account numbers)
  const extra = await db.getAllAsync<{account_id:string;tail:string}>('SELECT account_id, tail FROM account_aliases');
  const tails = (a: Account) => [a.last4,a.debit_last4,...users.filter(u => u.account_id === a.id).map(u => u.last4),...extra.filter(x => x.account_id === a.id).map(x => x.tail)];
  const exact = rows.filter(a => tails(a).includes(tail));
  return exact.length ? exact : rows.filter(a => tails(a).some(n => n && (n.endsWith(tail) || tail.endsWith(n))));
}

export async function findAccountByTail(db: SQLiteDatabase, tail: string): Promise<Account | null> {
  const matches = await accountTailMatches(db, tail);
  return matches.length === 1 ? matches[0] : null;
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
  const affected = { bills: new Set<string>(), lendings: new Set<string>() };
  await write(db, async () => {
    if (mode.kind === 'move') {
      await db.runAsync('UPDATE transactions SET category_id = ? WHERE category_id = ?', [mode.to, id]);
      await db.runAsync('UPDATE recurring SET category_id = ? WHERE category_id = ?', [mode.to, id]);
      await db.runAsync('UPDATE OR REPLACE merchant_rules SET category_id = ? WHERE category_id = ?', [mode.to, id]);
    } else {
      if (mode.kind === 'deleteTxns') {
        await deleteLinkedRows(db, affected, 'category_id = ?', [id]);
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
  return affected;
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
  splitsOnly?: boolean;
  tag?: string;
  from?: number;
  to?: number;
  type?: TxnType | 'all';
  categoryId?: string;
  accountId?: string;
  /** entries of the accounts in this account group */
  groupId?: string;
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
  if (f.groupId) add('(t.account_id IN (SELECT id FROM accounts WHERE group_id = ?) OR t.to_account_id IN (SELECT id FROM accounts WHERE group_id = ?))', f.groupId, f.groupId);
  if (f.source) add('t.source = ?', f.source);
  if (f.splitsOnly) add('t.split_id=t.id');
  const tag = f.tag?.trim().replace(/^#+/, '');
  if (tag) add(`EXISTS (SELECT 1 FROM json_each('[' || replace(json_quote(COALESCE(t.tags,'')), ',', '","') || ']')
    WHERE lower(ltrim(trim(value),'#')) = lower(?))`, tag);
  if (f.minAmount != null) add('t.amount >= ?', f.minAmount);
  if (f.maxAmount != null) add('t.amount <= ?', f.maxAmount);
  if (f.search?.trim()) {
    const q = `%${f.search.trim().toLowerCase()}%`;
    add(
      `(lower(COALESCE(t.note,'')) LIKE ? OR lower(COALESCE(t.merchant,'')) LIKE ? OR lower(COALESCE(c.name,'')) LIKE ? OR CAST(t.amount AS TEXT) LIKE ? OR lower(COALESCE(t.tags,'')) LIKE ?)`,
      q,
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
            a.name account_name, ta.name to_account_name, a.type account_type, ta.type to_account_type,
            (SELECT nickname || ' · ' || person FROM card_users WHERE id=t.card_user_id) card_user_name,
            (SELECT COUNT(*) FROM attachments x WHERE x.txn_id = t.id) files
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
  card_self?: number;
  card_user_id?: string | null;
  coupon_discount?: number | null;
  coupon_name?: string | null;
  split_id?: string | null;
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
  cash_review_mode?: PaymentMode | null;
  source?: TxnSource;
  sms_hash?: string | null;
  tags?: string | null;
  /** the bill / EMI this pays (kept when the entry is edited) */
  recurring_id?: string | null;
  recurring_due?: number | null;
};

export async function saveTxn(db: SQLiteDatabase, t: TxnInput, opts: { silent?: boolean } = {}): Promise<string> {
  const now = Date.now();
  const id = t.id ?? randomUUID();
  if (t.id) {
    const prev = await getTxn(db, t.id);
    if (prev && (prev.split_id || /^(borrow|repay|pf)-/.test(prev.id))) throw new Error('Manage this entry from its original screen.');
    // a purchase on EMI: its plan follows its amount and card
    if (prev && (prev.amount !== roundMoney(Math.abs(t.amount)) || prev.account_id !== (t.account_id ?? null) || prev.type !== t.type)
      && await db.getFirstAsync('SELECT 1 FROM card_emis WHERE txn_id = ?', [t.id])) {
      throw new Error('This purchase is on EMI. Undo the EMI on the card screen to change its amount or card.');
    }
    if (prev?.recurring_id && (prev.type !== t.type ||
        (prev.amount !== roundMoney(Math.abs(t.amount)) && await db.getFirstAsync("SELECT 1 FROM recurring WHERE id=? AND kind='emi'", [prev.recurring_id])))) {
      throw new Error('Delete the linked payment and mark it paid again to change its amount or type.');
    }
  }
  if (t.card_user_id && !await db.getFirstAsync('SELECT 1 FROM card_users WHERE id=? AND account_id=?',[t.card_user_id,t.account_id ?? null])) throw new Error('Select a user of this card.');
  if (t.coupon_discount != null && (!Number.isFinite(t.coupon_discount) || t.coupon_discount < 0)) throw new Error('Check the discount.');
  await db.runAsync(
    `INSERT INTO transactions (id, type, amount, category_id, account_id, to_account_id, date, note, merchant, payment_mode, source, sms_hash, tags, created_at, updated_at, recurring_id, recurring_due, cash_review_mode, card_user_id,coupon_discount,coupon_name,split_id,card_self)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET type=excluded.type, amount=excluded.amount, category_id=excluded.category_id,
       account_id=excluded.account_id, to_account_id=excluded.to_account_id, date=excluded.date, note=excluded.note,
       merchant=excluded.merchant, payment_mode=excluded.payment_mode, tags=excluded.tags, updated_at=excluded.updated_at,
       card_self=excluded.card_self,card_user_id=excluded.card_user_id,coupon_discount=excluded.coupon_discount,coupon_name=excluded.coupon_name,
       recurring_id=COALESCE(excluded.recurring_id, recurring_id), cash_review_mode=excluded.cash_review_mode`,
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
      t.recurring_id ?? null,
      t.recurring_due ?? null,
      t.cash_review_mode ?? null,
      t.card_user_id || null,t.coupon_discount ?? null,t.coupon_name?.trim() || null,t.split_id ?? null,t.card_self ? 1 : 0,
    ],
  );
  if (!opts.silent) bumpData();
  return id;
}

/**
 * Deletes an entry. Returns the bill / EMI it paid (that one is due again, so its reminder needs setting again:
 * syncBillReminder), else null.
 */
export async function deleteTxn(db: SQLiteDatabase, id: string): Promise<string | null> {
  const bill = await write(db, () => removeRow(db, id));
  bumpData();
  return bill;
}

async function deleteLinkedRows(db: SQLiteDatabase, affected: { bills: Set<string>; lendings: Set<string> }, where: string, params: string[]) {
  const rows = await db.getAllAsync<{ id: string; lending_id: string | null }>(
    `SELECT id, lending_id FROM transactions WHERE ${where} ORDER BY date DESC`, params);
  for (const row of rows) {
    const bill = await removeRow(db, row.id);
    if (bill) affected.bills.add(bill);
    if (row.lending_id) affected.lendings.add(row.lending_id);
  }
}

async function removeRow(db: SQLiteDatabase, id: string) {
  if (/^(borrow|repay|pf)-/.test(id) || await db.getFirstAsync('SELECT 1 FROM transactions WHERE id=? AND split_id IS NOT NULL',[id])) {
    throw new Error('Manage this entry from its original screen.');
  }
  const paying = await db.getFirstAsync<{ recurring_id: string; date: number; recurring_due: number | null }>('SELECT recurring_id, date, recurring_due FROM transactions WHERE id = ? AND recurring_id IS NOT NULL', [id]);
  // A money-reminder row: keep the reminder in step (lent-out row gone = just a note; money-back row gone = due again).
  const lend = await db.getFirstAsync<{ lending_id: string; amount: number; account_id: string | null }>(
    'SELECT lending_id, amount, account_id FROM transactions WHERE id = ? AND lending_id IS NOT NULL',
    [id],
  );
  if (lend) {
    if (id === lendOutId(lend.lending_id)) await db.runAsync('UPDATE lendings SET account_id = NULL WHERE id = ?', [lend.lending_id]);
    else await db.runAsync('UPDATE lendings SET returned = MAX(0, returned - ?), settled_at = NULL WHERE id = ?', [lend.amount, lend.lending_id]);
  }
  await db.runAsync('DELETE FROM transactions WHERE id = ?', [id]);
  // a card purchase converted to EMI: its plan and the EMI interest / fee entries go with it
  const plan = await db.getFirstAsync<{ id: string }>('SELECT id FROM card_emis WHERE txn_id = ?', [id]);
  if (plan) {
    await db.runAsync("DELETE FROM transactions WHERE id LIKE 'cemi-' || ? || '-%'", [plan.id]);
    await db.runAsync('DELETE FROM card_emis WHERE id = ?', [plan.id]);
  }
  // a pocket-savings entry added to the main balance: the entry goes too
  if (id.startsWith('pocket-')) await db.runAsync('DELETE FROM pocket WHERE id = ?', [id.slice('pocket-'.length)]);
  // its bills / receipts (the files are removed by the next pruneAttachments sweep)
  await db.runAsync('DELETE FROM attachments WHERE txn_id = ?', [id]);
  // Rows from a Google Sheet / an auto-added bill: remember, so a later sync or bill run does not add them back.
  if (id.startsWith('sheet-') || id.startsWith('rec-') || id.startsWith('cemi-')) await db.runAsync('INSERT OR REPLACE INTO sync_tombstones (id, at) VALUES (?, ?)', [id, Date.now()]);
  // The SMS that created it should not be imported again on the next scan.
  await db.runAsync("UPDATE sms_messages SET status = 'dismissed', txn_id = NULL WHERE txn_id = ?", [id]);
  if (paying?.recurring_due != null) {
    await db.runAsync('INSERT OR REPLACE INTO sync_tombstones (id, at) VALUES (?, ?)', [`rec-${paying.recurring_id}-${paying.recurring_due}`, Date.now()]);
  }
  return paying ? unpayBill(db, paying.recurring_id, paying.date, paying.recurring_due) : null;
}

/**
 * The payment of a bill / EMI was deleted, so it is due again. EMI: one EMI fewer paid and the next EMI is the first
 * unpaid one (a closed loan opens again). Bill: back one period, when this was its latest payment.
 */
export async function unpayBill(db: SQLiteDatabase, billId: string, paidAt: number, due: number | null): Promise<string | null> {
  const r = await db.getFirstAsync<Recurring>('SELECT * FROM recurring WHERE id = ?', [billId]);
  if (!r) return null;
  if (r.kind === 'emi' && r.tenure_months) {
    const before = r.paid_count ?? 0;
    if (before <= 0) return null;
    const paid = before - 1;
    const removedDue = due ?? (r.first_due ? emiDueDate(r.first_due, paid) : r.next_date);
    const next = before >= r.tenure_months ? removedDue : Math.min(r.next_date, removedDue);
    await db.runAsync('UPDATE recurring SET paid_count = ?, next_date = ?, active = CASE WHEN ? THEN 1 ELSE active END WHERE id = ?', [paid, next, before >= r.tenure_months ? 1 : 0, billId]);
    return billId;
  }
  if (due != null) {
    if (r.auto_add || await db.getFirstAsync('SELECT 1 FROM transactions WHERE recurring_id=? AND recurring_due>?', [billId, due])) return null;
    await db.runAsync('UPDATE recurring SET next_date=? WHERE id=?', [due, billId]);
    return billId;
  }
  const unit = ({ daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' } as const)[r.frequency];
  let prev = dayjs(r.next_date).subtract(1, unit);
  if (r.due_day && (unit === 'month' || unit === 'year')) prev = prev.date(Math.min(r.due_day, prev.daysInMonth()));
  // an old payment (a later one is there, or it is from before the last period): the bill stays where it is
  const later = await db.getFirstAsync<{ x: number }>('SELECT 1 AS x FROM transactions WHERE recurring_id = ? AND date > ? LIMIT 1', [billId, paidAt]);
  if (later || paidAt < prev.subtract(1, unit).valueOf()) return null;
  await db.runAsync('UPDATE recurring SET next_date = ? WHERE id = ?', [prev.valueOf(), billId]);
  return billId;
}

/** How far apart (ms) a manual entry and its bank SMS may be and still count as the same spend. */
export const SMS_MATCH_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Entries added by hand (or from a sheet / bill) that a bank SMS could be the alert for:
 * same type and amount, within ±2 days, not linked to an SMS yet, not paid in cash, and not on
 * a different bank account. An entry paid by UPI / card but left on the default Cash account
 * still matches (the SMS then moves it to the bank account). Closest date first.
 */
export async function findSmsMatches(
  db: SQLiteDatabase,
  m: { type: TxnType; amount: number; date: number; account_id?: string | null },
): Promise<Transaction[]> {
  const acc = m.account_id ?? null;
  const rows = await db.getAllAsync<Transaction>(
    `SELECT * FROM transactions
     WHERE sms_hash IS NULL AND source != 'sms' AND ABS(amount - ?) < 0.005
       -- a split purchase's rows (my share, friends' shares) are matched only by the full bill, below
       AND split_id IS NULL
       AND (type = ?
         OR (? = 'expense' AND type = 'transfer' AND lending_id IS NOT NULL AND account_id IS NOT NULL)
         OR (? = 'income' AND type = 'transfer' AND lending_id IS NOT NULL AND account_id IS NULL))
       AND date BETWEEN ? AND ?
       AND (payment_mode != 'cash' OR (cash_review_mode IS NOT NULL AND ? IS NOT NULL))
       AND (? IS NULL OR COALESCE(account_id, to_account_id) IS NULL OR COALESCE(account_id, to_account_id) = ?
         OR (lending_id IS NULL AND account_id IN (SELECT id FROM accounts WHERE type = 'cash')))
     ORDER BY ABS(date - ?) LIMIT 5`,
    [Math.abs(m.amount), m.type, m.type, m.type, m.date - SMS_MATCH_WINDOW_MS, m.date + SMS_MATCH_WINDOW_MS, acc, acc, acc, m.date],
  );
  if (m.type !== 'expense' || !acc) return rows;
  // a purchase split with friends: the bank / card SMS is the full bill (my share + their shares), on the same account
  const splits = await db.getAllAsync<Transaction>(
    `SELECT * FROM transactions t WHERE t.split_id = t.id AND t.sms_hash IS NULL AND t.account_id = ? AND t.date BETWEEN ? AND ?
       AND ABS((SELECT SUM(x.amount) FROM transactions x WHERE x.split_id = t.id) - ?) < 0.005
     ORDER BY ABS(t.date - ?) LIMIT 5`,
    [acc, m.date - SMS_MATCH_WINDOW_MS, m.date + SMS_MATCH_WINDOW_MS, Math.abs(m.amount), m.date],
  );
  return [...rows, ...splits].slice(0, 5);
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
       account_id = CASE
         WHEN type = 'transfer' AND lending_id IS NOT NULL THEN account_id
         -- paid by UPI / card but saved on the default Cash account: the bank SMS shows where it really went
         WHEN account_id IN (SELECT id FROM accounts WHERE type = 'cash') AND (payment_mode != 'cash' OR cash_review_mode IS NOT NULL) THEN COALESCE(?, account_id)
         ELSE COALESCE(account_id, ?) END,
       merchant = CASE WHEN lending_id IS NOT NULL THEN merchant ELSE COALESCE(NULLIF(merchant, ''), ?) END,
       category_id = CASE WHEN type = 'transfer' THEN category_id ELSE COALESCE(category_id, ?) END,
       payment_mode = CASE WHEN cash_review_mode IS NOT NULL THEN COALESCE(NULLIF(?, 'other'), NULLIF(cash_review_mode, 'unknown'), 'other')
         WHEN payment_mode = 'other' THEN COALESCE(?, payment_mode) ELSE payment_mode END,
       cash_review_mode = NULL,
       updated_at = ?
     WHERE id = ? AND sms_hash IS NULL`,
    [smsHash, fill.account_id ?? null, fill.account_id ?? null, fill.merchant?.trim() || null, fill.category_id ?? null, fill.payment_mode ?? null, fill.payment_mode ?? null, Date.now(), txnId],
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
  if (t.recurring_id || t.lending_id || t.split_id || /^(borrow|repay|pf|pocket)-/.test(t.id)) return;
  await saveTxn(db, { ...t, id: undefined, date: Date.now(), source: 'manual', sms_hash: null, cash_review_mode: null });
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
    `SELECT CASE WHEN a.type='card' AND t.payment_mode='other' THEN 'card' ELSE t.payment_mode END payment_mode,
            SUM(t.amount) total, COUNT(*) count FROM transactions t LEFT JOIN accounts a ON a.id=t.account_id
     WHERE t.type='expense' AND t.date >= ? AND t.date < ? GROUP BY 1 ORDER BY total DESC`,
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
  const rows = await db.getAllAsync<Recurring & { paid_dates: string | null; category_name: string | null; category_icon: string | null; category_color: string | null }>(
    `SELECT r.*, c.name category_name, c.icon category_icon, c.color category_color,
       CASE WHEN r.kind='emi' THEN (SELECT GROUP_CONCAT(t.recurring_due) FROM transactions t WHERE t.recurring_id=r.id) END paid_dates
     FROM recurring r LEFT JOIN categories c ON c.id = r.category_id ORDER BY r.active DESC, r.next_date`,
  );
  return rows.map(({ paid_dates, ...row }) => ({ ...row, paidDueDates: paid_dates?.split(',').map(Number) ?? [] }));
}

export async function saveRecurring(db: SQLiteDatabase, r: Partial<Recurring> & { title: string; amount: number; next_date: number }, silent = false) {
  const id = r.id ?? randomUUID();
  await db.runAsync(
    `INSERT INTO recurring (id, title, amount, type, category_id, account_id, frequency, next_date, due_day, remind_days_before, auto_add, active, notification_id, created_at,
       kind, loan_amount, interest_rate, tenure_months, paid_count, first_due, remind_minute, bought_on, down_payment)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET title=excluded.title, amount=excluded.amount, type=excluded.type, category_id=excluded.category_id,
       account_id=excluded.account_id, frequency=excluded.frequency, next_date=excluded.next_date, due_day=excluded.due_day,
       remind_days_before=excluded.remind_days_before, auto_add=excluded.auto_add, active=excluded.active, notification_id=excluded.notification_id,
       kind=excluded.kind, loan_amount=excluded.loan_amount, interest_rate=excluded.interest_rate, tenure_months=excluded.tenure_months,
       paid_count=excluded.paid_count, first_due=excluded.first_due, remind_minute=excluded.remind_minute,
       bought_on=excluded.bought_on, down_payment=excluded.down_payment`,
    [
      id,
      r.title.trim(),
      r.amount,
      r.type ?? 'expense',
      r.category_id ?? null,
      r.account_id ?? null,
      r.frequency ?? 'monthly',
      r.next_date,
      r.due_day ?? dayjs(r.next_date).date(),
      r.remind_days_before ?? 1,
      r.auto_add ?? 0,
      r.active ?? 1,
      r.notification_id ?? null,
      r.created_at ?? Date.now(),
      r.kind ?? 'bill',
      r.loan_amount ?? null,
      r.interest_rate ?? null,
      r.tenure_months ?? null,
      r.paid_count ?? 0,
      r.first_due ?? null,
      r.remind_minute ?? 540,
      r.bought_on ?? null,
      r.down_payment ?? null,
    ],
  );
  // the lender's SMS sender / loan number (undefined = keep)
  if (r.sms_sender !== undefined || r.sms_ref !== undefined) {
    await db.runAsync('UPDATE recurring SET sms_sender = ?, sms_ref = ? WHERE id = ?', [r.sms_sender?.trim().toUpperCase() || null, r.sms_ref?.replace(/[^0-9A-Za-z]/g, '').slice(-8) || null, id]);
  }
  if (!silent) bumpData();
  return id;
}

/**
 * Bank-SMS expenses that may already be this bill's payment (same amount around the due date or today), so
 * "Mark paid" can use that entry instead of adding the money twice. Not money reminder rows.
 */
export async function findBillTwins(db: SQLiteDatabase, r: Pick<Recurring, 'amount' | 'next_date' | 'type'> & Partial<Pick<Recurring, 'frequency' | 'account_id'>>, now = Date.now()) {
  // only this period: an entry from around the previous due date already paid the previous one
  const unit = ({ daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' } as const)[r.frequency ?? 'monthly'];
  const prevDue = dayjs(r.next_date).subtract(1, unit).valueOf();
  const daily = r.frequency === 'daily';
  const from = daily ? dayjs(r.next_date).startOf('day').valueOf() : Math.max(Math.min(r.next_date, now) - 3 * 864e5, prevDue + 4 * 864e5);
  const to = daily ? dayjs(r.next_date).endOf('day').valueOf() : Math.max(r.next_date, now) + 2 * 864e5;
  return db.getAllAsync<Transaction>(
    `SELECT * FROM transactions WHERE sms_hash IS NOT NULL AND type = ? AND lending_id IS NULL AND recurring_id IS NULL AND (? IS NULL OR account_id = ?) AND ABS(amount - ?) < 0.005 AND date BETWEEN ? AND ?
     ORDER BY ABS(date - ?)`,
    [r.type, r.account_id ?? null, r.account_id ?? null, Math.abs(r.amount), from, to, r.next_date],
  );
}

/** "Mark paid" on a bill whose bank SMS entry is already in Activity: give it the bill's category and name, and link it. */
export async function claimTxnForBill(db: SQLiteDatabase, txnId: string, r: Recurring) {
  const result = await db.runAsync(
    `UPDATE transactions SET category_id = COALESCE(?, category_id), merchant = COALESCE(NULLIF(merchant, ''), ?),
       recurring_id = ?, recurring_due = ?, updated_at = ?
     WHERE id = ? AND recurring_id IS NULL AND lending_id IS NULL AND type = ?
       AND ABS(amount - ?) < 0.005 AND (? IS NULL OR account_id = ?)`,
    [r.category_id, r.title, r.id, r.next_date, Date.now(), txnId, r.type, r.amount, r.account_id, r.account_id],
  );
  if (!result.changes) throw new Error('Payment changed. Please review the bill again.');
}

export async function deleteRecurring(db: SQLiteDatabase, id: string) {
  await db.runAsync('DELETE FROM recurring WHERE id = ?', [id]);
  // its payments stay in Activity, as plain entries
  await db.runAsync('UPDATE transactions SET recurring_id = NULL, recurring_due = NULL WHERE recurring_id = ?', [id]);
  bumpData();
}

export type BillPayment = { id: string; recurring_due: number | null; date: number; amount: number; account_name: string | null; source: string; sms_hash: string | null };

/** Entries that paid this bill / EMI, oldest first. */
export async function listBillPayments(db: SQLiteDatabase, billId: string) {
  return db.getAllAsync<BillPayment>(
    'SELECT t.id, t.date, t.amount, a.name account_name, t.source, t.sms_hash, t.recurring_due FROM transactions t LEFT JOIN accounts a ON a.id = t.account_id WHERE t.recurring_id = ? ORDER BY t.date, t.created_at',
    [billId],
  );
}

/* ------------------------------------------------------------------ */
/* SMS queue                                                            */
/* ------------------------------------------------------------------ */

/** Seen before: in the SMS log, or an entry already came from it (a restored backup has entries but no SMS log). */
export async function smsExists(db: SQLiteDatabase, hash: string) {
  const r = await db.getFirstAsync<{ x: number }>('SELECT 1 AS x FROM sms_messages WHERE id = ? UNION ALL SELECT 1 FROM transactions WHERE sms_hash = ? LIMIT 1', [hash, hash]);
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

/** A merchant / payer used before, with what was picked the last time (for the add form's suggestions). */
export type Payee = {
  name: string;
  type: 'expense' | 'income';
  /** How many entries use this name. */
  uses: number;
  last_date: number;
  last_amount: number;
  category_id: string | null;
  account_id: string | null;
  payment_mode: PaymentMode;
  category_name: string | null;
  category_icon: string | null;
  category_color: string | null;
};

/**
 * Every merchant / payer name used so far (case-insensitive), most used first.
 * Shown in its most used spelling ("Swiggy" over a one-off "SWIGGY"); category,
 * account, mode and amount come from its latest entry.
 */
export async function listPayees(db: SQLiteDatabase, limit = 500) {
  return db.getAllAsync<Payee>(
    `WITH base AS (
       SELECT trim(merchant) AS nm, lower(trim(merchant)) AS k, type, date, amount, category_id, account_id, payment_mode
       FROM transactions
       WHERE type IN ('expense', 'income') AND merchant IS NOT NULL AND trim(merchant) != '' AND lending_id IS NULL
     ),
     spelling AS (
       SELECT type, k, nm, ROW_NUMBER() OVER (PARTITION BY type, k ORDER BY COUNT(*) DESC, MAX(date) DESC) AS rn
       FROM base GROUP BY type, k, nm
     ),
     latest AS (
       SELECT *, COUNT(*) OVER (PARTITION BY type, k) AS uses, ROW_NUMBER() OVER (PARTITION BY type, k ORDER BY date DESC) AS rn
       FROM base
     )
     SELECT s.nm AS name, l.type, l.uses, l.date AS last_date, l.amount AS last_amount, l.category_id, l.account_id, l.payment_mode,
            c.name AS category_name, c.icon AS category_icon, c.color AS category_color
     FROM latest l
     JOIN spelling s ON s.type = l.type AND s.k = l.k AND s.rn = 1
     LEFT JOIN categories c ON c.id = l.category_id
     WHERE l.rn = 1
     ORDER BY l.uses DESC, l.date DESC
     LIMIT ?`,
    [limit],
  );
}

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

const EXTRA_TABLES = ['card_users', 'borrows', 'borrow_payments', 'pf_entries', 'account_groups', 'card_emis', 'people', 'person_aliases', 'account_aliases', 'txn_moves', 'salary_parts'] as const;
const BACKUP_TABLES = ['accounts', 'categories', 'transactions', 'budgets', 'recurring', 'merchant_rules', 'goals', 'lendings', 'pocket', 'sync_tombstones', 'card_events', ...EXTRA_TABLES, 'settings'] as const;

/** Settings that belong to this phone / login, never taken from (or put in) a backup. */
const DEVICE_SETTINGS = ['localOwnerId', 'authUser', 'authSkipped', 'driveLastBackup', 'driveSeenModified', 'driveAskedFor', 'smsLastScan', 'reminderNotificationId', 'appLock', 'sheetLastSync', 'sheetLastStatus', 'sheetLastOk'];
const DEVICE_IN = DEVICE_SETTINGS.map(() => '?').join(',');

export async function exportAll(db: SQLiteDatabase) {
  const data: Record<string, unknown[]> = {};
  for (const t of BACKUP_TABLES)
    data[t] = t === 'settings' ? await db.getAllAsync(`SELECT * FROM settings WHERE key NOT IN (${DEVICE_IN})`, DEVICE_SETTINGS) : await db.getAllAsync(`SELECT * FROM ${t}`);
  // Which bank SMS were already handled (added, linked, deleted by you, ignored): so "read all SMS again" on a new
  // phone does not bring back entries you deleted. Only the SMS's id and what was done with it; never its text.
  data.sms_messages = await db.getAllAsync("SELECT id, sms_id, address, '' AS body, date, status, parsed, txn_id, created_at FROM sms_messages");
  return { app: 'money-manager', version: 2, exportedAt: Date.now(), data };
}

type BackupRow = Record<string, unknown>;

async function validateBackup(db: SQLiteDatabase, data: Record<string, BackupRow[]>, version: number) {
  if (version !== 1 && version !== 2) throw new Error('Unsupported backup version');
  const legacy = ['goals', 'lendings', 'pocket', 'sync_tombstones', 'sms_messages'];
  const ids = new Map<string, Set<string>>();
  for (const table of [...BACKUP_TABLES, 'sms_messages']) {
    if ((table === 'card_events' || EXTRA_TABLES.some(t => t === table)) && !(table in data)) continue;
    if (version === 1 && legacy.includes(table) && !(table in data)) continue;
    const rows = data[table];
    if (!Array.isArray(rows)) throw new Error(`Missing backup table: ${table}`);
    const columns = await db.getAllAsync<{name:string; type:string; notnull:number; dflt_value:unknown}>(`PRAGMA table_info(${table})`);
    const seen = new Set<string>();
    ids.set(table, seen);
    for (const row of rows) {
      // tables without an id: settings (key), SMS account numbers (tail), a person's SMS names (person + name)
      const key = table === 'settings' ? row?.key : table === 'account_aliases' ? row?.tail
        : table === 'person_aliases' ? (typeof row?.person_id === 'string' && typeof row?.alias === 'string' ? row.person_id + ' ' + row.alias : undefined) : row?.id;
      if (typeof key !== 'string' || !key.trim() || seen.has(key)) throw new Error(`Invalid or duplicate key in ${table}`);
      seen.add(key);
      for (const c of columns) {
        const value = row[c.name];
        if (value == null && (!c.notnull || (value === undefined && c.dflt_value != null))) continue;
        if (c.type === 'TEXT' ? typeof value !== 'string' : !Number.isFinite(value)) throw new Error(`Invalid ${table}.${c.name}`);
      }
      if (table === 'transactions' && (!['income','expense','transfer'].includes(String(row.type)) || Number(row.amount) <= 0)) throw new Error('Invalid transaction');
      if (table === 'recurring' && (Number(row.amount) <= 0 || !['monthly','daily','weekly','yearly'].includes(String(row.frequency ?? 'monthly')))) throw new Error('Invalid bill');
      if (table === 'recurring' && row.kind === 'emi' &&
          (!Number.isSafeInteger(row.tenure_months) || Number(row.tenure_months) < 1 || Number(row.tenure_months) > MAX_EMI_MONTHS ||
           !Number.isSafeInteger(row.paid_count ?? 0) || Number(row.paid_count) < 0 || Number(row.paid_count) > Number(row.tenure_months))) {
        throw new Error('Invalid EMI schedule');
      }
      if (table === 'sms_messages' && row.parsed != null) JSON.parse(String(row.parsed));
    }
  }
  const links: Record<string,string> = { account_id:'accounts', to_account_id:'accounts', category_id:'categories', parent_id:'categories', lending_id:'lendings', recurring_id:'recurring',
    shared_limit_id:'accounts', card_user_id:'card_users', borrow_id:'borrows', split_id:'transactions', group_id:'account_groups', person_id:'people', txn_id:'transactions', income_id:'transactions', payment_id:'transactions' };
  for (const table of BACKUP_TABLES) {
    for (const row of data[table] ?? []) {
      for (const [field,target] of Object.entries(links)) {
        if (row[field] != null && !ids.get(target)?.has(String(row[field]))) throw new Error(`Broken ${table}.${field} link`);
      }
      if (table === 'pocket' && row.account_id && !ids.get('transactions')?.has('pocket-' + row.id)) throw new Error('Missing pocket transaction');
      if ((table === 'borrows' || table === 'borrow_payments' || table === 'pf_entries') && row.account_id && !ids.get('transactions')?.has(String(row.id))) throw new Error('Missing linked account movement');
    }
  }
}

export async function importAll(db: SQLiteDatabase, backup: { app?: string; version?: number; exportedAt?: number; data?: Record<string, Record<string, unknown>[]> }) {
  if (backup?.app !== 'money-manager' || !backup.data) throw new Error('Not a Money Manager backup file');
  await validateBackup(db, backup.data, backup.version ?? 1);
  await write(db, async () => {
    for (const t of BACKUP_TABLES) {
      const rows = backup.data![t] ?? [];
      // a backup from a newer app version may have columns this one does not know yet: skip them, keep the rest
      const known = new Set((await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${t})`)).map((c) => c.name));
      if (t === 'settings') await db.runAsync(`DELETE FROM settings WHERE key NOT IN (${DEVICE_IN})`, DEVICE_SETTINGS);
      else await db.runAsync(`DELETE FROM ${t}`);
      for (const row of rows) {
        if (t === 'settings' && DEVICE_SETTINGS.includes(String(row.key))) continue;
        const cols = Object.keys(row).filter((k) => /^[a-z_0-9]+$/.test(k) && known.has(k));
        if (!cols.length) continue;
        await db.runAsync(
          `INSERT INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
          cols.map((c) => c === 'notification_id' ? null : row[c] as SQLiteBindValue),
        );
      }
    }
    await backfillInstallments(db);
    await db.execAsync("DELETE FROM notifications; DELETE FROM settings WHERE key='reminderNotificationId';");
    const seen = backup.data!.sms_messages;
    if (Array.isArray(seen)) {
      // the backup's SMS log (ids + what was done, no text): SMS handled then are not added again on a re-read
      await db.runAsync('DELETE FROM sms_messages');
      for (const s of seen) {
        if (typeof s.id !== 'string' || typeof s.status !== 'string') continue;
        await db.runAsync('INSERT OR REPLACE INTO sms_messages (id, sms_id, address, body, date, status, parsed, txn_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)', [
          s.id,
          (s.sms_id as string) ?? null,
          String(s.address ?? ''),
          String(s.body ?? ''),
          Number(s.date) || 0,
          s.status,
          (s.parsed as string) ?? null,
          (s.txn_id as string) ?? null,
          Number(s.created_at) || Date.now(),
        ]);
      }
      // an entry the SMS was linked to but which is not in the backup: read that SMS again
      await db.runAsync('DELETE FROM sms_messages WHERE txn_id IS NOT NULL AND txn_id NOT IN (SELECT id FROM transactions)');
    } else {
      // An older backup has no SMS log. Forget SMS whose entry the restore removed (and the review queue), and read
      // the inbox again from the backup's time: nothing after it is lost, nothing before it is added twice.
      await db.runAsync('DELETE FROM sms_messages WHERE txn_id IS NULL OR txn_id NOT IN (SELECT id FROM transactions)');
    }
    // A backup may predate v18. Restore the SMS links before checking which entries are manual.
    await repairCashPaymentModes(db, backup.data!.transactions.some(t => !('cash_review_mode' in t)));
    const cur = await db.getFirstAsync<{ value: string | null }>("SELECT value FROM settings WHERE key = 'smsLastScan'");
    const scan = smsScanAfterRestore(Number(cur?.value ?? 0) || 0, Number(backup.exportedAt));
    await db.runAsync("INSERT INTO settings (key, value) VALUES ('smsLastScan', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(scan)]);
  });
  bumpData();
}

export async function wipeAll(db: SQLiteDatabase) {
  await write(db, async () => {
    // Standalone savings stay. Entries posted to accounts are deleted with their transactions.
    await db.execAsync('DELETE FROM pocket WHERE account_id IS NOT NULL');
    // Keep the savings history editable after its reminders are cleared.
    await db.execAsync("UPDATE pocket SET id = 'saved-' || id WHERE id GLOB 'pl-*'");
    for (const t of ['transactions', 'attachments', 'budgets', 'recurring', 'sms_messages', 'merchant_rules', 'lendings', 'card_events', 'notifications', 'borrows','borrow_payments','pf_entries','card_emis','txn_moves','salary_parts']) await db.runAsync(`DELETE FROM ${t}`);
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
  const r = await db.runAsync('UPDATE goals SET saved = ROUND(saved + ?, 2) WHERE id = ? AND ROUND(saved + ?, 2) >= 0', [amount, id, amount]);
  if (!r.changes) throw new Error('Cannot withdraw more than the goal balance.');
  bumpData();
}

/* ------------------------------------------------------------------ */
/* Pocket savings (kept aside: never in an account balance)              */
/* ------------------------------------------------------------------ */

/** Newest first, with the account an entry was added to. */
export async function listPocket(db: SQLiteDatabase) {
  return db.getAllAsync<PocketView>('SELECT p.*, a.name account_name FROM pocket p LEFT JOIN accounts a ON a.id = p.account_id ORDER BY p.date DESC, p.created_at DESC');
}

export type PocketInput = {
  id?: string;
  kind: 'in' | 'out';
  amount: number;
  person?: string | null;
  note?: string | null;
  date: number;
  /** add it to the main balance on this account (income / expense); null = keep it in the pocket only */
  account_id?: string | null;
};

/** The transaction an entry added to the main balance has. */
export const pocketTxnId = (pocketId: string) => `pocket-${pocketId}`;

async function checkPocketBalance(db: SQLiteDatabase) {
  const sum = await db.getFirstAsync<{ total: number }>(
    "SELECT COALESCE(SUM(CASE WHEN kind='in' THEN amount ELSE -amount END),0) total FROM pocket WHERE account_id IS NULL");
  if (roundMoney(sum?.total ?? 0) < 0) throw new Error('This would leave pocket savings below zero. Adjust withdrawals first.');
}

export async function savePocket(db: SQLiteDatabase, p: PocketInput): Promise<string> {
  const id = p.id ?? randomUUID();
  const now = Date.now();
  const prev = p.id ? await db.getFirstAsync<{ created_at: number }>('SELECT created_at FROM pocket WHERE id = ?', [p.id]) : null;
  const amount = roundMoney(Math.abs(p.amount));
  const person = p.person?.trim() || null;
  const note = p.note?.trim() || null;
  const account = p.account_id ?? null;
  const txnId = pocketTxnId(id);
  const cat = account
    ? await db.getFirstAsync<{ id: string }>(
        p.kind === 'in'
          ? "SELECT id FROM categories WHERE type = 'income' AND lower(name) IN ('gift received', 'other income') ORDER BY lower(name) = 'other income', archived LIMIT 1"
          : "SELECT id FROM categories WHERE type = 'expense' AND lower(name) IN ('others', 'other') ORDER BY parent_id IS NOT NULL, archived LIMIT 1",
      )
    : null;
  await write(db, async () => {
    await db.runAsync(
      `INSERT INTO pocket (id, kind, amount, person, note, date, created_at, account_id) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, amount=excluded.amount, person=excluded.person, note=excluded.note,
         date=excluded.date, account_id=excluded.account_id`,
      [id, p.kind, amount, person, note, p.date, prev?.created_at ?? now, account],
    );
    await checkPocketBalance(db);
    if (account) {
      // in the main balance: an income (got) / expense (took out) on that account, shown in Activity and reports
      await db.runAsync(
        `INSERT INTO transactions (id, type, amount, category_id, account_id, to_account_id, date, note, merchant, payment_mode, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, CASE (SELECT type FROM accounts WHERE id=?) WHEN 'cash' THEN 'cash' WHEN 'card' THEN 'card' ELSE 'other' END, 'manual', ?, ?)
         ON CONFLICT(id) DO UPDATE SET type=excluded.type, amount=excluded.amount, category_id=CASE WHEN transactions.type=excluded.type THEN COALESCE(transactions.category_id, excluded.category_id) ELSE excluded.category_id END,
           account_id=excluded.account_id, payment_mode=excluded.payment_mode, date=excluded.date, note=excluded.note, merchant=excluded.merchant, updated_at=excluded.updated_at`,
        [txnId, p.kind === 'in' ? 'income' : 'expense', amount, cat?.id ?? null, account, p.date, note ?? 'Pocket savings', person, account, now, now],
      );
    } else await db.runAsync('DELETE FROM transactions WHERE id = ?', [txnId]);
  });
  bumpData();
  return id;
}

/** Deletes the entry (and its income / expense when it was added to the main balance). */
export async function deletePocket(db: SQLiteDatabase, id: string) {
  await write(db, async () => {
    await db.runAsync('DELETE FROM pocket WHERE id = ?', [id]);
    await checkPocketBalance(db);
    await db.runAsync('DELETE FROM transactions WHERE id = ?', [pocketTxnId(id)]);
  });
  bumpData();
}

export type PocketSummary = {
  /** kept aside: entries not added to the main balance */
  total: number;
  got: number;
  tookOut: number;
  /** net of the entries that were added to the main balance (already inside the account balances) */
  inBalance: number;
  /** who gave how much (money in, kept aside or added to the balance), biggest first */
  byPerson: { person: string; amount: number; count: number; last: number }[];
};

export async function pocketSummary(db: SQLiteDatabase): Promise<PocketSummary> {
  const t = await db.getFirstAsync<{ got: number | null; out: number | null; balIn: number | null; balOut: number | null }>(
    `SELECT SUM(CASE WHEN kind = 'in' AND account_id IS NULL THEN amount END) got, SUM(CASE WHEN kind = 'out' AND account_id IS NULL THEN amount END) out,
            SUM(CASE WHEN kind = 'in' AND account_id IS NOT NULL THEN amount END) balIn, SUM(CASE WHEN kind = 'out' AND account_id IS NOT NULL THEN amount END) balOut
     FROM pocket`,
  );
  const byPerson = await db.getAllAsync<{ person: string; amount: number; count: number; last: number }>(
    `SELECT COALESCE(NULLIF(trim(person), ''), 'Someone') person, SUM(amount) amount, COUNT(*) count, MAX(date) last
     FROM pocket WHERE kind = 'in' GROUP BY lower(COALESCE(NULLIF(trim(person), ''), 'Someone')) ORDER BY amount DESC`,
  );
  const got = roundMoney(t?.got ?? 0);
  const tookOut = roundMoney(t?.out ?? 0);
  return {
    total: roundMoney(got - tookOut),
    got,
    tookOut,
    inBalance: roundMoney((t?.balIn ?? 0) - (t?.balOut ?? 0)),
    byPerson: byPerson.map((p) => ({ ...p, amount: roundMoney(p.amount) })),
  };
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

/* ------------------------------------------------------------------ */
/* Money lent (Money reminders)                                         */
/* ------------------------------------------------------------------ */
/*
 * Lending ₹2,000 from a ₹10,000 account is a transfer out of that account (balance 8,000,
 * "to collect 2,000"); each amount got back is a transfer into an account. They are not
 * income or expense, so reports stay right. These rows carry lending_id.
 */

const lendOutId = (lendingId: string) => `lend-${lendingId}`;

/** Still to collect first (soonest reminder first), then the ones fully paid back. */
export async function listLendings(db: SQLiteDatabase) {
  return db.getAllAsync<Lending>(
    'SELECT * FROM lendings ORDER BY settled_at IS NOT NULL, CASE WHEN settled_at IS NULL THEN COALESCE(remind_at, 9e15) END, settled_at DESC, lent_on DESC',
  );
}

export async function getLending(db: SQLiteDatabase, id: string) {
  return db.getFirstAsync<Lending>('SELECT * FROM lendings WHERE id = ?', [id]);
}

// Pocket loans share their lending ID with the withdrawal. Returns append ":<uuid>".
export const isPocketLoan = (id?: string) => !!id?.startsWith('pl-');

export type LendingInput = {
  /** Created in Pocket. Replace an existing entry when converting a withdrawal. */
  pocket?: { replaceId?: string };
  id?: string;
  person: string;
  amount: number;
  account_id: string | null;
  note?: string | null;
  lent_on: number;
  remind_at: number | null;
  /**
   * New reminder made from an expense already in Activity (e.g. a bank SMS of the UPI payment to a
   * friend): that expense is replaced by the lent-out row, which keeps its SMS link so it is not imported again.
   */
  from_txn_id?: string | null;
};

/**
 * Adds or edits a lending and keeps its "lent out" transfer in step.
 * The amount can't go below what was already got back.
 */
export async function saveLending(db: SQLiteDatabase, l: LendingInput): Promise<string> {
  const id = l.id ?? (l.pocket && !l.account_id ? 'pl-' : '') + randomUUID();
  if (isPocketLoan(id) && l.account_id) throw new Error('This loan came from Pocket.');
  const now = Date.now();
  const prev = l.id ? await getLending(db, l.id) : null;
  if (prev?.split_id) throw new Error('Manage the original purchase in Split with friends.');
  const returned = prev?.returned ?? 0;
  const amount = Math.max(roundMoney(Math.abs(l.amount)), returned);
  const settled = returned >= amount - 0.005 && returned > 0;
  const person = l.person.trim();
  const note = l.note?.trim() || null;
  const fromRow = l.from_txn_id && !l.id ? await getTxn(db, l.from_txn_id) : null;
  const from = fromRow && fromRow.type === 'expense' && !fromRow.lending_id && !fromRow.recurring_id && !fromRow.id.startsWith('pocket-') ? fromRow : null;
  if (fromRow?.recurring_id || fromRow?.id.startsWith('pocket-')) throw new Error('This entry cannot be moved to a reminder.');
  const txId = lendOutId(id);
  if (l.from_txn_id && !fromRow && !l.id) throw new Error('This entry has already moved.');
  if (l.id && await db.getFirstAsync('SELECT 1 FROM card_emis WHERE txn_id=?',[txId])) throw new Error('Undo the card EMI before editing this reminder.');
  // The money left the bank as its SMS says: editing the reminder (amount, account, date) must not change that
  // entry, or the balance stops matching the bank. A bigger amount = the rest was given outside this account.
  const bankOut = l.id ? await db.getFirstAsync<Transaction>('SELECT * FROM transactions WHERE id = ? AND sms_hash IS NOT NULL', [txId]) : null;
  const accountId = bankOut ? bankOut.account_id : l.account_id;
  await write(db, async () => {
    if (from && !await db.getFirstAsync('SELECT 1 FROM transactions WHERE id=? AND lending_id IS NULL',[from.id])) {
      throw new Error('This entry has already moved.');
    }
    const replace = l.pocket?.replaceId;
    if (replace) {
      await db.runAsync('DELETE FROM pocket WHERE id = ?', [replace]);
      await db.runAsync('DELETE FROM transactions WHERE id = ?', [pocketTxnId(replace)]);
    }
    if (isPocketLoan(id)) {
      await db.runAsync(
        `INSERT INTO pocket (id, kind, amount, person, note, date, created_at) VALUES (?, 'out', ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET amount=excluded.amount, person=excluded.person, note=excluded.note, date=excluded.date`,
        [id, amount, person, note, l.lent_on, now],
      );
      await db.runAsync("UPDATE pocket SET person = ? WHERE instr(id, ?) = 1", [person, id + ':']);
    }
    if (replace || isPocketLoan(id)) await checkPocketBalance(db);
    await db.runAsync(
      `INSERT INTO lendings (id, person, amount, returned, account_id, note, lent_on, remind_at, notification_id, settled_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET person=excluded.person, amount=excluded.amount, account_id=excluded.account_id, note=excluded.note,
         lent_on=excluded.lent_on, remind_at=excluded.remind_at, settled_at=excluded.settled_at`,
      [id, person, amount, returned, accountId, note, l.lent_on, l.remind_at, prev?.notification_id ?? null, settled ? (prev?.settled_at ?? now) : null, prev?.created_at ?? now],
    );
    if (bankOut) {
      await db.runAsync('UPDATE transactions SET note = ?, merchant = ?, updated_at = ? WHERE id = ?', [note, person, now, txId]);
    } else if (!l.account_id) {
      await db.runAsync('DELETE FROM transactions WHERE id = ?', [txId]);
    } else {
      await db.runAsync(
        `INSERT INTO transactions (id, type, amount, category_id, account_id, to_account_id, date, note, merchant, payment_mode, source, lending_id, created_at, updated_at)
         VALUES (?, 'transfer', ?, NULL, ?, NULL, ?, ?, ?, CASE WHEN EXISTS(SELECT 1 FROM accounts WHERE id=? AND type='cash') THEN 'cash' ELSE 'other' END, 'manual', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET amount=excluded.amount, account_id=excluded.account_id, date=excluded.date, note=excluded.note,
           merchant=excluded.merchant, payment_mode=CASE WHEN transactions.account_id=excluded.account_id THEN transactions.payment_mode ELSE excluded.payment_mode END, updated_at=excluded.updated_at`,
        [txId, amount, l.account_id, l.lent_on, note, person, l.account_id, id, now, now],
      );
    }
    if (from) {
      if (l.account_id === from.account_id) {
        await db.runAsync('UPDATE transactions SET payment_mode=?,tags=?,card_user_id=?,coupon_discount=?,coupon_name=? WHERE id=?',
          [from.payment_mode, from.tags ?? null, from.card_user_id ?? null, from.coupon_discount ?? null, from.coupon_name ?? null, txId]);
      }
      await db.runAsync('DELETE FROM transactions WHERE id = ?', [from.id]);
      // a Google Sheet row / auto-added bill: a later sync or bill run must not add it back
      if (from.id.startsWith('sheet-') || from.id.startsWith('rec-')) await db.runAsync('INSERT OR REPLACE INTO sync_tombstones (id, at) VALUES (?, ?)', [from.id, now]);
      if (l.account_id) {
        // the bank SMS now belongs to the lent-out row (late-SMS matching and re-scans see it as added)
        await db.runAsync('UPDATE transactions SET sms_hash = ?, source = ? WHERE id = ?', [from.sms_hash, from.source, txId]);
        await db.runAsync('UPDATE sms_messages SET txn_id = ? WHERE txn_id = ?', [txId, from.id]);
        await db.runAsync('UPDATE attachments SET txn_id = ? WHERE txn_id = ?', [txId, from.id]);
      } else {
        await db.runAsync("UPDATE sms_messages SET status = 'dismissed', txn_id = NULL WHERE txn_id = ?", [from.id]);
      }
    }
  });
  bumpData();
  return id;
}

export async function setLendingNotification(db: SQLiteDatabase, id: string, notificationId: string | null) {
  await db.runAsync('UPDATE lendings SET notification_id = ? WHERE id = ?', [notificationId, id]);
}

/**
 * Records money got back into an account (null = cash not tracked in an account).
 * Never more than what is still due. Fully paid back marks it settled. Returns what is still due.
 */
export async function receiveLending(db: SQLiteDatabase, id: string, got: number, accountId: string | null, date = Date.now()) {
  return (await receiveLendingTxn(db, id, got, accountId, date)).left;
}

export type ReceiveOptions = {
  /** The bank SMS of this money back (its log row is linked to the new money-back row). */
  smsHash?: string | null;
  source?: TxnSource;
  /**
   * An income already in Activity that is really this money back (e.g. the credit SMS was added
   * as income): it is replaced by the money-back row, keeping its account, SMS link and date.
   */
  fromTxnId?: string | null;
};

/**
 * Records money got back for a money reminder (never more than is due). Returns what is still due
 * and the money-back row (null when it went into no account).
 */
export async function receiveLendingTxn(
  db: SQLiteDatabase,
  id: string,
  got: number,
  accountId: string | null,
  date = Date.now(),
  opts: ReceiveOptions = {},
): Promise<{ left: number; txnId: string | null }> {
  const l = await getLending(db, id);
  if (!l) return { left: 0, txnId: null };
  const fromRow = opts.fromTxnId ? await getTxn(db, opts.fromTxnId) : null;
  const from = fromRow && fromRow.type === 'income' && !fromRow.lending_id && !fromRow.recurring_id && !fromRow.id.startsWith('pocket-') ? fromRow : null;
  if (opts.fromTxnId && !from) return { left: roundMoney(l.amount - l.returned), txnId: null };
  const into = from ? from.account_id : accountId;
  const when = from ? from.date : date;
  const smsHash = from ? from.sms_hash : (opts.smsHash ?? null);
  const source = from ? from.source : (opts.source ?? 'manual');
  const take = Math.min(roundMoney(Math.abs(from ? from.amount : got)), roundMoney(l.amount - l.returned));
  if (take <= 0) return { left: roundMoney(l.amount - l.returned), txnId: null };
  const returned = roundMoney(l.returned + take);
  const settled = returned >= l.amount - 0.005;
  const now = Date.now();
  const txnId = into ? randomUUID() : null;
  await write(db, async () => {
    await db.runAsync('UPDATE lendings SET returned = ?, settled_at = ? WHERE id = ?', [returned, settled ? now : null, id]);
    if (!into && isPocketLoan(id)) {
      await db.runAsync(
        "INSERT INTO pocket (id, kind, amount, person, note, date, created_at) VALUES (?, 'in', ?, ?, 'Money returned', ?, ?)",
        [id + ':' + randomUUID(), take, l.person, when, now],
      );
    }
    // the income goes first: its SMS link (sms_hash is unique) moves to the money-back row
    if (from) {
      await db.runAsync('DELETE FROM transactions WHERE id = ?', [from.id]);
      if (from.id.startsWith('sheet-') || from.id.startsWith('rec-')) await db.runAsync('INSERT OR REPLACE INTO sync_tombstones (id, at) VALUES (?, ?)', [from.id, now]);
    }
    if (txnId) {
      await db.runAsync(
        `INSERT INTO transactions (id, type, amount, category_id, account_id, to_account_id, date, note, merchant, payment_mode, source, sms_hash, lending_id, created_at, updated_at)
         VALUES (?, 'transfer', ?, NULL, NULL, ?, ?, ?, ?, CASE WHEN EXISTS(SELECT 1 FROM accounts WHERE id=? AND type='cash') THEN 'cash' ELSE 'other' END, ?, ?, ?, ?, ?)`,
        [txnId, take, into, when, settled ? 'Paid back in full' : 'Part payment', l.person, into, source, smsHash, id, now, now],
      );
    }
    if (from) {
      if (txnId) {
        await db.runAsync('UPDATE sms_messages SET txn_id = ? WHERE txn_id = ?', [txnId, from.id]);
        await db.runAsync('UPDATE attachments SET txn_id = ? WHERE txn_id = ?', [txnId, from.id]);
      } else await db.runAsync("UPDATE sms_messages SET status = 'dismissed', txn_id = NULL WHERE txn_id = ?", [from.id]);
    }
  });
  bumpData();
  return { left: roundMoney(l.amount - returned), txnId };
}

/** Money reminders still to collect, oldest first (credits are matched to them in this order). */
export async function openLendings(db: SQLiteDatabase) {
  return db.getAllAsync<Lending>('SELECT * FROM lendings WHERE settled_at IS NULL ORDER BY lent_on');
}

/** Every money-reminder row (lent out / money back), oldest first: the timeline of each reminder. */
export async function lendingRows(db: SQLiteDatabase) {
  return db.getAllAsync<Transaction>('SELECT * FROM transactions WHERE lending_id IS NOT NULL ORDER BY date, created_at');
}

export type RepaymentCandidate = { lending_id: string; txn: Transaction };

/**
 * Incomes that look like a friend paying back an open money reminder (added before the app matched
 * them, or by hand): the person's name is in the payer / note / bank SMS, the amount is within what is
 * due, and it came after the money was given. `skip` = "lendingId:txnId" pairs the user said are not it.
 */
export async function repaymentCandidates(db: SQLiteDatabase, skip: string[] = []): Promise<RepaymentCandidate[]> {
  const open = await openLendings(db);
  if (!open.length) return [];
  const since = Math.min(...open.map((l) => l.lent_on)) - 864e5;
  const maxDue = Math.max(...open.map((l) => l.amount - l.returned)) + 0.005;
  // newest first: an old reminder with many small credits since must still find the recent payback
  const incomes = await db.getAllAsync<Transaction & { sms_body: string | null }>(
    `SELECT t.*, s.body AS sms_body FROM transactions t LEFT JOIN sms_messages s ON s.id = t.sms_hash
     WHERE t.type = 'income' AND t.lending_id IS NULL AND t.recurring_id IS NULL AND t.id NOT LIKE 'pocket-%' AND t.date >= ? AND t.amount <= ? ORDER BY t.date DESC LIMIT 300`,
    [since, maxDue],
  );
  const out: RepaymentCandidate[] = [];
  for (const l of open) {
    for (const x of incomes) {
      if (skip.includes(`${l.id}:${x.id}`)) continue;
      // a suggestion you confirm: the plain rule, also for a split share (a part payment, a late one)
      if (pickLending([l], { amount: x.amount, date: x.date, text: `${x.merchant ?? ''} ${x.note ?? ''} ${x.sms_body ?? ''}` }, { loose: true })) {
        out.push({ lending_id: l.id, txn: x });
      }
    }
  }
  return out;
}

export type AutoRepayment = { id?: string; lendingId: string; amount: number; person: string; left: number };

/**
 * Bank-SMS credits that went in as income before their money reminder existed (both SMS read in one sync, or the
 * reminder was made later) and are that friend paying back: counted on the reminder now, oldest credit first.
 * Same rule as a new credit SMS (pickLending: name, not more than is due, after it was given). Incomes typed by
 * hand stay "Money back?" suggestions. `skip` = "lendingId:txnId" pairs the user said are not it.
 */
export async function applySmsRepayments(db: SQLiteDatabase, skip: string[] = []): Promise<AutoRepayment[]> {
  // "*:<txnId>" = an income that was taken off a reminder (Not this / Mark not paid / Delete): never moved onto a
  // reminder by itself again; it is still offered as "Money back?" so you can link it on purpose
  const cands = (await repaymentCandidates(db, skip))
    .filter((c) => c.txn.sms_hash && c.txn.account_id && !skip.includes(`*:${c.txn.id}`))
    .sort((a, b) => a.txn.date - b.txn.date);
  const done: AutoRepayment[] = [];
  const used = new Set<string>();
  // a credit that fits two reminders goes to the older one (candidates list reminders oldest first; sort is stable)
  for (const c of cands) {
    if (used.has(c.txn.id)) continue;
    const l = await getLending(db, c.lending_id);
    if (!l || l.settled_at || c.txn.amount > l.amount - l.returned + 0.005) continue;
    // moved by itself only when it is surely this one (a split share: its exact share, soon after the purchase)
    if (!pickLending([l], { amount: c.txn.amount, date: c.txn.date, text: `${c.txn.merchant ?? ''} ${c.txn.note ?? ''} ${(c.txn as { sms_body?: string | null }).sms_body ?? ''}` })) continue;
    const r = await receiveLendingTxn(db, l.id, c.txn.amount, c.txn.account_id, c.txn.date, { fromTxnId: c.txn.id });
    used.add(c.txn.id);
    if (r.txnId) done.push({ id: r.txnId, lendingId: l.id, amount: c.txn.amount, person: l.person, left: r.left });
  }
  return done;
}

/**
 * The bank-SMS expense that is this money given: same amount, not already a reminder, and the person's name in it
 * (up to 30 days before "Given on"), else any within 2 days of it. A reminder made from it takes its date and
 * account, so the money is not taken twice and later credits from that person match it.
 */
export async function findLendTwins(db: SQLiteDatabase, m: { person: string; amount: number; date: number; namedOnly?: boolean }) {
  const rows = await db.getAllAsync<Transaction & { sms_body: string | null }>(
    `SELECT t.*, s.body AS sms_body FROM transactions t LEFT JOIN sms_messages s ON s.id = t.sms_hash
     WHERE t.sms_hash IS NOT NULL AND t.type = 'expense' AND t.lending_id IS NULL AND t.recurring_id IS NULL AND ABS(t.amount - ?) < 0.005 AND t.date BETWEEN ? AND ?
     ORDER BY ABS(t.date - ?) LIMIT 50`,
    [Math.abs(m.amount), m.date - 30 * 864e5, m.date + SMS_MATCH_WINDOW_MS, m.date],
  );
  const named = rows.filter((r) => personIn(m.person, `${r.merchant ?? ''} ${r.sms_body ?? ''}`));
  const strip = ({ sms_body: _b, ...t }: Transaction & { sms_body: string | null }): Transaction => t;
  // namedOnly: picked Cash / no account, so only a bank SMS naming this person is the same money
  if (m.namedOnly) return named.slice(0, 3).map(strip);
  return (named.length ? named : rows.filter((r) => Math.abs(r.date - m.date) <= SMS_MATCH_WINDOW_MS)).slice(0, 3).map(strip);
}

const TO_INCOME_SQL =
  "UPDATE transactions SET type = 'income', account_id = to_account_id, to_account_id = NULL, lending_id = NULL, category_id = ?, note = 'Bank SMS', updated_at = ? WHERE id = ?";
const otherIncomeId = async (db: SQLiteDatabase) =>
  (await db.getFirstAsync<{ id: string }>("SELECT id FROM categories WHERE type = 'income' AND lower(name) = 'other income' ORDER BY archived LIMIT 1"))?.id ?? null;

/**
 * "Not this": one money back comes off its reminder and that much is due again. One from a bank SMS stays in
 * its account as income (the money did reach the bank); one added by hand is removed. Returns the reminder and
 * the kept income's id (so it is not matched to that reminder again), or null when it is not a money-back row.
 */
export async function unlinkRepayment(db: SQLiteDatabase, txnId: string): Promise<{ lendingId: string; keptId: string | null } | null> {
  const r = await db.getFirstAsync<Transaction>('SELECT * FROM transactions WHERE id = ? AND lending_id IS NOT NULL AND account_id IS NULL AND to_account_id IS NOT NULL', [txnId]);
  const l = r?.lending_id ? await getLending(db, r.lending_id) : null;
  if (!r || !l) return null;
  const other = r.sms_hash ? await otherIncomeId(db) : null;
  await write(db, async () => {
    if (r.sms_hash) await db.runAsync(TO_INCOME_SQL, [other, Date.now(), r.id]);
    else await db.runAsync('DELETE FROM transactions WHERE id = ?', [r.id]);
    await db.runAsync('UPDATE lendings SET returned = ?, settled_at = NULL WHERE id = ?', [Math.max(0, roundMoney(l.returned - r.amount)), l.id]);
  });
  bumpData();
  return { lendingId: l.id, keptId: r.sms_hash ? r.id : null };
}

/**
 * Undo "got it back": it is fully due again. Money-back rows added by hand are removed; ones that came from a
 * bank SMS stay in their account as income (the money did reach the bank). Returns the ids of those incomes.
 */
export async function reopenLending(db: SQLiteDatabase, id: string): Promise<string[]> {
  const kept = await db.getAllAsync<{ id: string }>('SELECT id FROM transactions WHERE lending_id = ? AND id != ? AND sms_hash IS NOT NULL AND to_account_id IS NOT NULL', [id, lendOutId(id)]);
  const other = await otherIncomeId(db);
  await write(db, async () => {
    for (const k of kept) await db.runAsync(TO_INCOME_SQL, [other, Date.now(), k.id]);
    await db.runAsync('DELETE FROM transactions WHERE lending_id = ? AND id != ?', [id, lendOutId(id)]);
    await db.runAsync('UPDATE lendings SET returned = 0, settled_at = NULL WHERE id = ?', [id]);
    if (isPocketLoan(id)) {
      await db.runAsync('DELETE FROM pocket WHERE instr(id, ?) = 1', [id + ':']);
      await checkPocketBalance(db);
    }
  });
  bumpData();
  return kept.map((k) => k.id);
}

/* ------------------------------------------------------------------ */
/* Bills & receipts (attachments)                                       */
/* ------------------------------------------------------------------ */

export type AttachmentInput = Omit<Attachment, 'created_at'> & { created_at?: number };

export async function addAttachment(db: SQLiteDatabase, a: AttachmentInput) {
  await db.runAsync('INSERT INTO attachments (id, txn_id, name, mime, kind, size, path, created_at) VALUES (?,?,?,?,?,?,?,?)', [
    a.id,
    a.txn_id,
    a.name,
    a.mime,
    a.kind,
    a.size,
    a.path,
    a.created_at ?? Date.now(),
  ]);
  bumpData();
}

/** The files of one entry, oldest first. */
export async function listAttachments(db: SQLiteDatabase, txnId: string) {
  return db.getAllAsync<Attachment>('SELECT * FROM attachments WHERE txn_id = ? ORDER BY created_at, name, id', [txnId]);
}

/** Every file with its entry, newest entry first (an entry that no longer exists is left out). */
export async function listAllAttachments(db: SQLiteDatabase) {
  return db.getAllAsync<AttachmentView>(
    `SELECT x.*, t.type, t.amount, t.date, t.merchant, t.note, c.name category_name, c.icon category_icon, c.color category_color
     FROM attachments x JOIN transactions t ON t.id = x.txn_id LEFT JOIN categories c ON c.id = t.category_id
     ORDER BY t.date DESC, t.created_at DESC, t.id, x.created_at, x.name, x.id`,
  );
}

/** Removes the row; returns its file name so the caller can delete the file. */
export async function deleteAttachment(db: SQLiteDatabase, id: string): Promise<string | null> {
  const row = await db.getFirstAsync<{ path: string }>('SELECT path FROM attachments WHERE id = ?', [id]);
  await db.runAsync('DELETE FROM attachments WHERE id = ?', [id]);
  bumpData();
  return row?.path ?? null;
}

/**
 * Drops rows whose entry is gone (deleted entry / reminder, restore, reset) and returns the file names still in
 * use, so files not in the list can be deleted.
 */
export async function pruneAttachments(db: SQLiteDatabase): Promise<Set<string>> {
  await db.runAsync('DELETE FROM attachments WHERE txn_id NOT IN (SELECT id FROM transactions)');
  return new Set((await db.getAllAsync<{ path: string }>('SELECT path FROM attachments')).map((r) => r.path));
}

/** Deletes the reminder and its transfer rows: balances go back to as if it never happened. */
export async function deleteLending(db: SQLiteDatabase, id: string): Promise<{ kept: number; incomeIds: string[] }> {
  if (await db.getFirstAsync('SELECT 1 FROM card_emis WHERE txn_id=?',[lendOutId(id)])) throw new Error('Undo the card EMI before deleting this reminder.');
  if ((await getLending(db,id))?.split_id) throw new Error('Manage the original purchase in Split with friends.');
  // Entries from a bank SMS really moved money: they stay as a plain expense / income (else the balance stops
  // matching the bank). Entries typed by hand go, as if the reminder never happened.
  const bank = await db.getAllAsync<Transaction>('SELECT * FROM transactions WHERE lending_id = ? AND sms_hash IS NOT NULL', [id]);
  const others = await db.getFirstAsync<{ id: string }>("SELECT id FROM categories WHERE type = 'expense' AND lower(name) IN ('others', 'other') ORDER BY parent_id IS NOT NULL, archived LIMIT 1");
  const otherIncome = await otherIncomeId(db);
  const now = Date.now();
  await write(db, async () => {
    for (const r of bank) {
      if (r.account_id && !r.to_account_id) {
        await db.runAsync("UPDATE transactions SET type = 'expense', lending_id = NULL, category_id = ?, note = 'Bank SMS', updated_at = ? WHERE id = ?", [
          others?.id ?? null,
          now,
          r.id,
        ]);
      } else await db.runAsync(TO_INCOME_SQL, [otherIncome, now, r.id]);
    }
    await db.runAsync(
      "UPDATE sms_messages SET status = 'dismissed', txn_id = NULL WHERE txn_id IN (SELECT id FROM transactions WHERE lending_id = ? AND sms_hash IS NULL)",
      [id],
    );
    await db.runAsync('DELETE FROM transactions WHERE lending_id = ?', [id]);
    await db.runAsync('DELETE FROM lendings WHERE id = ?', [id]);
    if (isPocketLoan(id)) await db.runAsync('DELETE FROM pocket WHERE id = ? OR instr(id, ?) = 1', [id, id + ':']);
  });
  bumpData();
  // the money-back ones are now plain incomes: the caller keeps them off other reminders (lendSkipped "*:<id>")
  return { kept: bank.length, incomeIds: bank.filter((r) => !(r.account_id && !r.to_account_id)).map((r) => r.id) };
}

/**
 * "Got it back" typed by hand: bank-SMS incomes that may already be this money (the credit SMS did not name the
 * friend, so it was added as income). Same amount, after the money was given, newest first.
 */
export async function findBackTwins(db: SQLiteDatabase, l: Pick<Lending, 'id' | 'lent_on'>, amount: number, skip: string[] = []) {
  const rows = await db.getAllAsync<Transaction>(
    `SELECT * FROM transactions WHERE type = 'income' AND sms_hash IS NOT NULL AND lending_id IS NULL AND recurring_id IS NULL AND account_id IS NOT NULL
       AND ABS(amount - ?) < 0.005 AND date >= ? ORDER BY date DESC LIMIT 5`,
    [Math.abs(amount), l.lent_on - 864e5],
  );
  return rows.filter((r) => !skip.includes(`${l.id}:${r.id}`)).slice(0, 3);
}

/**
 * A money-reminder row typed by hand (money given / got back) that a bank SMS is the alert for: same amount within
 * ±2 days and the SMS names the person. Matched on any account (e.g. saved on the default Cash chip, paid by UPI).
 */
export async function findLendRowForSms(db: SQLiteDatabase, m: { type: TxnType; amount: number; date: number; text: string }) {
  const out = m.type === 'expense';
  const rows = await db.getAllAsync<Transaction & { person: string }>(
    `SELECT t.*, l.person FROM transactions t JOIN lendings l ON l.id = t.lending_id
     WHERE t.sms_hash IS NULL AND t.type = 'transfer' AND ABS(t.amount - ?) < 0.005 AND t.date BETWEEN ? AND ?
       AND ${out ? 't.account_id IS NOT NULL AND t.to_account_id IS NULL' : 't.account_id IS NULL AND t.to_account_id IS NOT NULL'}
     ORDER BY ABS(t.date - ?) LIMIT 10`,
    [Math.abs(m.amount), m.date - SMS_MATCH_WINDOW_MS, m.date + SMS_MATCH_WINDOW_MS, m.date],
  );
  const hit = rows.find((r) => personIn(r.person, m.text));
  if (!hit) return null;
  const { person: _p, ...t } = hit;
  return t as Transaction;
}

/**
 * A transfer between your own accounts typed by hand that this bank SMS is one side of: the debit SMS of the
 * "from" account, or the credit SMS of the "to" account (same amount, ±2 days, that side not linked yet).
 */
export async function findTransferForSms(db: SQLiteDatabase, m: { type: TxnType; amount: number; date: number; account_id: string }) {
  if (m.type !== 'expense' && m.type !== 'income') return null;
  const side = m.type === 'expense' ? 't.account_id' : 't.to_account_id';
  return db.getFirstAsync<Transaction>(
    `SELECT t.* FROM transactions t
     WHERE t.type = 'transfer' AND t.lending_id IS NULL AND ABS(t.amount - ?) < 0.005 AND t.date BETWEEN ? AND ? AND ${side} = ?
       AND (? = 'income' OR t.sms_hash IS NULL OR EXISTS (
         SELECT 1 FROM sms_messages incoming WHERE incoming.id = t.sms_hash AND incoming.txn_id = t.id
           AND json_extract(incoming.parsed, '$.type') = 'income'))
       AND NOT EXISTS (SELECT 1 FROM sms_messages s WHERE s.txn_id = t.id AND json_extract(s.parsed, '$.type') = ?)
     ORDER BY ABS(t.date - ?) LIMIT 1`,
    [Math.abs(m.amount), m.date - SMS_MATCH_WINDOW_MS, m.date + SMS_MATCH_WINDOW_MS, m.account_id, m.type, m.type, m.date],
  );
}

/**
 * Bank-SMS entries that are the two sides of a transfer being typed by hand: the expense out of `from` and / or the
 * income into `to` (same amount, ±2 days). "Use those entries" makes them this transfer (smsEntriesToTransfer).
 */
export async function findTransferTwins(db: SQLiteDatabase, m: { amount: number; date: number; from: string; to: string }) {
  const q = (type: 'expense' | 'income', acc: string) =>
    db.getFirstAsync<Transaction>(
      `SELECT * FROM transactions WHERE sms_hash IS NOT NULL AND lending_id IS NULL AND recurring_id IS NULL AND type = ? AND account_id = ? AND ABS(amount - ?) < 0.005 AND date BETWEEN ? AND ?
       ORDER BY ABS(date - ?) LIMIT 1`,
      [type, acc, Math.abs(m.amount), m.date - SMS_MATCH_WINDOW_MS, m.date + SMS_MATCH_WINDOW_MS, m.date],
    );
  return { out: await q('expense', m.from), in: await q('income', m.to) };
}

/** Turns the bank-SMS expense (and / or income) of a transfer into one transfer row; both SMS stay linked to it. */
export async function smsEntriesToTransfer(db: SQLiteDatabase, p: { outId?: string | null; inId?: string | null; from: string; to: string; note?: string | null }) {
  const keep = p.outId ?? p.inId;
  if (!keep) return null;
  const now = Date.now();
  await write(db, async () => {
    await db.runAsync(
      `UPDATE transactions SET type='transfer', account_id=?, to_account_id=?, category_id=NULL,
       payment_mode=CASE (SELECT type FROM accounts WHERE id=?) WHEN 'card' THEN 'card' WHEN 'cash' THEN 'cash' ELSE payment_mode END,
       note=COALESCE(NULLIF(?, ''), note), updated_at=? WHERE id=?`,
      [p.from, p.to, p.from, p.note ?? null, now, keep],
    );
    if (p.outId && p.inId) {
      await db.runAsync('UPDATE sms_messages SET txn_id = ? WHERE txn_id = ?', [keep, p.inId]);
      await db.runAsync('UPDATE attachments SET txn_id = ? WHERE txn_id = ?', [keep, p.inId]);
      await db.runAsync('DELETE FROM transactions WHERE id = ?', [p.inId]);
    }
  });
  bumpData();
  return keep;
}

/** Links that row to its bank SMS and moves it to the account the SMS names (the money went there, not to Cash). */
export async function linkLendRowToSms(db: SQLiteDatabase, row: Transaction, smsHash: string, accountId: string | null) {
  await write(db, async () => {
    await db.runAsync(
      `UPDATE transactions SET sms_hash = ?, account_id = CASE WHEN account_id IS NOT NULL THEN COALESCE(?, account_id) END,
         to_account_id = CASE WHEN to_account_id IS NOT NULL THEN COALESCE(?, to_account_id) END, updated_at = ? WHERE id = ? AND sms_hash IS NULL`,
      [smsHash, accountId, accountId, Date.now(), row.id],
    );
    // the lent-out row carries the reminder's account
    if (row.account_id && accountId && row.lending_id) await db.runAsync('UPDATE lendings SET account_id = ? WHERE id = ?', [accountId, row.lending_id]);
  });
  bumpData();
}

/** Totals for the Home card: money still out with people, and how many reminders are due. */
export async function lendingSummary(db: SQLiteDatabase, now = Date.now()) {
  const r = await db.getFirstAsync<{ due: number | null; people: number; overdue: number | null }>(
    // people = different names (a card given to Anna makes one reminder per spend, still one person)
    'SELECT SUM(amount - returned) due, COUNT(DISTINCT lower(trim(person))) people, SUM(CASE WHEN remind_at IS NOT NULL AND remind_at <= ? THEN 1 ELSE 0 END) overdue FROM lendings WHERE settled_at IS NULL',
    [now],
  );
  return { due: roundMoney(r?.due ?? 0), people: r?.people ?? 0, overdue: r?.overdue ?? 0 };
}

/* ------------------------------------------------------------------ */
/* Reset                                                                */
/* ------------------------------------------------------------------ */

/**
 * Everything back to a fresh install: all data and settings removed, default categories + Cash account again.
 * The SMS sync point goes too, so the next scan reads the bank SMS on the phone now (last smsHistoryDays), like a new install.
 */
export async function resetAll(db: SQLiteDatabase) {
  await write(db, async () => {
    for (const t of ['transactions', 'attachments', 'budgets', 'recurring', 'sms_messages', 'merchant_rules', 'goals', 'lendings', 'pocket', 'notifications', 'sync_tombstones', ...EXTRA_TABLES, 'accounts', 'categories', 'settings'])
      await db.runAsync(`DELETE FROM ${t}`);
    await seedDefaults(db);
    await seedSubcategories(db);
  });
  bumpData();
}

/* ------------------------------------------------------------------ */
/* Notifications screen                                                 */
/* ------------------------------------------------------------------ */

/** Older entries are dropped: the list is a recent history, not an archive. */
const NOTIF_KEEP_DAYS = 90;

export type NotificationInput = { id?: string; kind: NotifKind; title: string; body?: string | null; url?: string | null; created_at?: number };

/** Adds an entry; an id that is already there is kept as it was (the same reminder logged twice stays one row). */
export async function addNotification(db: SQLiteDatabase, n: NotificationInput): Promise<string> {
  const id = n.id ?? randomUUID();
  const at = n.created_at ?? Date.now();
  await db.runAsync('INSERT OR IGNORE INTO notifications (id, kind, title, body, url, created_at, read_at) VALUES (?,?,?,?,?,?,NULL)', [
    id,
    n.kind,
    n.title,
    n.body ?? null,
    n.url ?? null,
    at,
  ]);
  await db.runAsync('DELETE FROM notifications WHERE created_at < ?', [Date.now() - NOTIF_KEEP_DAYS * 864e5]);
  bumpData();
  return id;
}

export async function listNotifications(db: SQLiteDatabase, limit = -1) {
  return db.getAllAsync<AppNotification>('SELECT * FROM notifications WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT ?', [limit]);
}

export async function unreadNotificationCount(db: SQLiteDatabase) {
  return (await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM notifications WHERE read_at IS NULL AND deleted_at IS NULL'))?.n ?? 0;
}

export async function markNotificationRead(db: SQLiteDatabase, id: string) {
  await db.runAsync('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL', [Date.now(), id]);
  bumpData();
}

export async function markAllNotificationsRead(db: SQLiteDatabase) {
  await db.runAsync('UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND deleted_at IS NULL', [Date.now()]);
  bumpData();
}

/**
 * Deleted entries are hidden, not dropped: the row keeps its id until it ages out, so the same
 * reminder (still due, or still in the phone's tray) is not added back on the next app open.
 */
export async function deleteNotification(db: SQLiteDatabase, id: string) {
  await db.runAsync('UPDATE notifications SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [Date.now(), id]);
  bumpData();
}

/** Which entries "Delete" removes: all of them, only read ones, and / or one kind. */
export type NotificationScope = { kind?: NotifKind; readOnly?: boolean };

/** Deletes every listed entry in the scope (all when no scope). Returns how many were deleted. */
export async function deleteNotifications(db: SQLiteDatabase, scope: NotificationScope = {}): Promise<number> {
  const where = ['deleted_at IS NULL'];
  const args: (string | number)[] = [Date.now()];
  if (scope.kind) {
    where.push('kind = ?');
    args.push(scope.kind);
  }
  if (scope.readOnly) where.push('read_at IS NOT NULL');
  const r = await db.runAsync(`UPDATE notifications SET deleted_at = ? WHERE ${where.join(' AND ')}`, args);
  bumpData();
  return r.changes;
}

export const clearNotifications = (db: SQLiteDatabase) => deleteNotifications(db);

/** Id shared by a money reminder's phone notification and its list entry (so it is listed once). */
export const lendNotifId = (lendingId: string, remindAt: number) => `lend:${lendingId}:${remindAt}`;
/** Same for a bill reminder (one per bill date). */
export const billNotifId = (billId: string, nextDate: number) => `bill:${billId}:${nextDate}`;

/** 9 AM, remind_days_before days before the bill date (same time as the phone reminder). */
/** When a bill / EMI reminder fires: `daysBefore` days before the due date, at `minute` of that day (default 9:00 AM). */
export const billRemindAt = (nextDate: number, daysBefore: number, minute: number | null = 540) =>
  dayjs(nextDate)
    .subtract(daysBefore, 'day')
    .startOf('day')
    .add(minute ?? 540, 'minute')
    .valueOf();

/**
 * Reminders whose time has come are listed even when the phone notification was swiped away
 * or the app was closed: money reminders (not yet paid back) and bill reminders (bill not yet passed).
 * Returns how many new entries were added.
 */
export async function addDueReminders(db: SQLiteDatabase, now: number, currency: string, money: (n: number, c: string) => string): Promise<number> {
  let added = 0;
  const lends = await db.getAllAsync<Lending>(
    'SELECT * FROM lendings WHERE settled_at IS NULL AND remind_at IS NOT NULL AND remind_at <= ? AND remind_at > ?',
    [now, now - 30 * 864e5],
  );
  for (const l of lends) {
    const id = lendNotifId(l.id, l.remind_at!);
    if (await db.getFirstAsync('SELECT 1 FROM notifications WHERE id = ?', [id])) continue;
    await addNotification(db, {
      id,
      kind: 'lend',
      title: `Collect ${money(l.amount - l.returned, currency)} from ${l.person}`,
      body: l.note ? `Note: ${l.note}` : 'Money you lent. Tap to mark it received.',
      url: '/lent',
      created_at: l.remind_at!,
    });
    added++;
  }
  const bills = await db.getAllAsync<Recurring>(
    'SELECT * FROM recurring WHERE active = 1 AND next_date >= ?',
    [now - 864e5],
  );
  for (const b of bills) {
    const at = billRemindAt(b.next_date, b.remind_days_before, b.remind_minute);
    if (at > now) continue;
    const id = billNotifId(b.id, b.next_date);
    if (await db.getFirstAsync('SELECT 1 FROM notifications WHERE id = ?', [id])) continue;
    const when = b.remind_days_before === 0 ? 'today' : `on ${dayjs(b.next_date).format('D MMM')}`;
    const emi = b.kind === 'emi' && b.tenure_months ? ` EMI ${installmentNumber(b)} of ${b.tenure_months}.` : '';
    await addNotification(db, {
      id,
      kind: 'bill',
      title: `${emi ? 'EMI' : 'Bill'} due: ${b.title}`,
      body: `${money(installmentAmount(b), currency)} is due ${when}.${emi}`,
      url: '/bills',
      created_at: at,
    });
    added++;
  }
  return added;
}
