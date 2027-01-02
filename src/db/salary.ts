import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import { bumpData } from '@/store/dataVersion';
import { paymentForAccount } from '@/lib/format';
import type { AccountType, PaymentMode } from './types';
import { saveTxn } from './repo';
import { write } from './write';

export type SalaryPart = {
  id: string; income_id: string; label: string; paise: number;
  payment_id: string | null; reserved: number; paid_title: string | null; paid_date: number | null;
};
type Entry = { id: string; amount: number; date: number; title: string; account: string };
export type Salary = Entry & { account_type: AccountType; planned: number; completed: number };
const eligible = "t.type='income' AND t.lending_id IS NULL AND a.type<>'card' AND t.date<=?";
const display = "t.id,t.amount,t.date,a.name account,COALESCE(NULLIF(t.merchant,''),NULLIF(t.note,''),c.name,(SELECT name FROM accounts WHERE id=t.to_account_id),t.type) title";

export function salaries(db: SQLiteDatabase) {
  return db.getAllAsync<Salary>(`SELECT ${display},a.type account_type,
    COALESCE(SUM(p.paise),0) planned,
    COALESCE(SUM(CASE WHEN p.payment_id IS NOT NULL OR p.reserved=1 THEN p.paise ELSE 0 END),0) completed
    FROM transactions t JOIN accounts a ON a.id=t.account_id LEFT JOIN categories c ON c.id=t.category_id
    LEFT JOIN salary_parts p ON p.income_id=t.id WHERE ${eligible}
    GROUP BY t.id ORDER BY t.date DESC,t.created_at DESC`, [Date.now()]);
}

export function salaryParts(db: SQLiteDatabase, income: string) {
  return db.getAllAsync<SalaryPart>(`SELECT p.*, t.date paid_date, COALESCE(NULLIF(t.merchant,''),NULLIF(t.note,''),a.name,t.type) paid_title
    FROM salary_parts p LEFT JOIN transactions t ON p.payment_id=t.id
    LEFT JOIN accounts a ON a.id=t.to_account_id WHERE p.income_id=? ORDER BY p.rowid`, [income]);
}

// A link never posts money. Only a real debit from this account can be marked paid.
export function salaryPayments(db: SQLiteDatabase, part: string) {
  return db.getAllAsync<Entry>(`SELECT ${display} FROM salary_parts p
    JOIN transactions i ON i.id=p.income_id JOIN transactions t ON t.account_id=i.account_id
    JOIN accounts a ON a.id=t.account_id LEFT JOIN categories c ON c.id=t.category_id
    WHERE p.id=? AND t.type IN ('expense','transfer') AND ROUND(t.amount*100)=p.paise
      AND date(t.date/1000,'unixepoch','localtime')>=date(i.date/1000,'unixepoch','localtime') AND t.date<=?
      AND NOT EXISTS (SELECT 1 FROM salary_parts used WHERE used.payment_id=t.id)
    ORDER BY t.date DESC`, [part, Date.now()]);
}

export async function planSalary(db: SQLiteDatabase, income: string, label: string, amount: number, edit?: string) {
  const paise = Math.round(amount * 100);
  const name = label.trim().replace(/\s+/g, ' ');
  if (!name || !Number.isSafeInteger(paise) || paise <= 0 || paise / 100 !== amount) throw new Error('Enter a name and a positive amount.');
  const id = edit ?? randomUUID();
  await write(db, async () => {
    const row = await db.getFirstAsync<{amount:number}>(`SELECT t.amount FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE ${eligible} AND t.id=?`, [Date.now(),income]);
    if (!row) throw new Error('Choose a recorded income.');
    const parts = await salaryParts(db, income);
    if (edit && !parts.some(p => p.id === edit && !p.reserved && !p.payment_id)) throw new Error('Reopen this item before editing.');
    const others = parts.filter(p => p.id !== id);
    if (others.some(p => p.label.toLowerCase() === name.toLowerCase())) throw new Error('Already planned. Edit the existing item.');
    if (paise + others.reduce((n,p) => n+p.paise,0) > Math.round(row.amount*100)) throw new Error('The plan exceeds this salary.');
    if (edit) await db.runAsync('UPDATE salary_parts SET label=?,paise=? WHERE id=?',[name,paise,id]);
    else await db.runAsync('INSERT INTO salary_parts(id,income_id,label,paise) VALUES(?,?,?,?)',[id,income,name,paise]);
  });
  bumpData();
  return id;
}

export async function changeSalaryPart(db: SQLiteDatabase, id: string, action: 'link'|'reserve'|'undo'|'remove', payment?: string) {
  await write(db, async () => {
    const row = await db.getFirstAsync<SalaryPart>('SELECT * FROM salary_parts WHERE id=?',[id]);
    if (!row) throw new Error('This item no longer exists.');
    if (action === 'undo') {
      await db.runAsync('UPDATE salary_parts SET reserved=0,payment_id=NULL WHERE id=?',[id]);
      return;
    }
    if (row.payment_id || row.reserved) throw new Error('Already completed.');
    if (action === 'remove') await db.runAsync('DELETE FROM salary_parts WHERE id=?',[id]);
    else if (action === 'reserve') await db.runAsync('UPDATE salary_parts SET reserved=1 WHERE id=?',[id]);
    else {
      if (!payment || !(await salaryPayments(db,id)).some(t => t.id === payment)) throw new Error('Payment unavailable or already linked.');
      await db.runAsync('UPDATE salary_parts SET payment_id=? WHERE id=?',[payment,id]);
    }
  });
  bumpData();
}

// Post a new expense and its link together. A stale sheet, double tap or another
// payment arriving while the sheet is open must not produce a second debit.
export async function recordSalaryExpense(db: SQLiteDatabase, item: SalaryPart, category: string, mode: PaymentMode) {
  const payment = await write(db, async () => {
    const row = await db.getFirstAsync<SalaryPart & { account_id: string; account_type: AccountType }>(
      `SELECT p.*,t.account_id,a.type account_type FROM salary_parts p
       JOIN transactions t ON t.id=p.income_id JOIN accounts a ON a.id=t.account_id
       WHERE p.id=? AND a.archived=0 AND ${eligible}`, [item.id,Date.now()]);
    if (!row || row.label !== item.label || row.paise !== item.paise || row.income_id !== item.income_id) {
      throw new Error('The plan or account changed. Reopen this item.');
    }
    if (row.payment_id || row.reserved) throw new Error('Already completed.');
    if ((await salaryPayments(db, row.id)).length) throw new Error('A matching payment exists. Link it instead.');
    if (!await db.getFirstAsync("SELECT 1 FROM categories WHERE id=? AND type='expense' AND archived=0", [category])) {
      throw new Error('Choose an expense category.');
    }
    const id = await saveTxn(db, {
      type: 'expense', date: Date.now(), amount: row.paise / 100, account_id: row.account_id,
      category_id: category, note: row.label, payment_mode: paymentForAccount(row.account_type, mode),
    }, { silent: true });
    await db.runAsync('UPDATE salary_parts SET payment_id=? WHERE id=?', [id, row.id]);
    return id;
  });
  bumpData();
  return payment;
}
