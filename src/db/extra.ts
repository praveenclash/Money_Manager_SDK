import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import { bumpData } from '@/store/dataVersion';
import { transferMode, roundMoney } from '@/lib/format';
import { cancelNotification, scheduleLendReminder } from '@/lib/notify';
import { listTxns, saveTxn, type TxnInput } from './repo';
import type { Account, Lending, Transaction, TxnView } from './types';
import { personIn } from '@/lib/lendMatch';
import { write } from './write';

function paise(value: number) {
  const n = Math.round(value * 100);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Enter a positive amount.');
  return n;
}
function validDate(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > Date.now()) throw new Error('Choose today or an earlier date.');
}
async function account(db: SQLiteDatabase, id: string, card = false) {
  const a = await db.getFirstAsync<Account>('SELECT * FROM accounts WHERE id=? AND archived=0', [id]);
  if (!a || (!card && a.type === 'card')) throw new Error('Choose an active payment account.');
  return a;
}

/** How far a typed entry and the bank SMS of the same money can be apart. */
const SMS_WINDOW_MS = 2 * 864e5;
/** fromTxnId = the bank-SMS entry to use (the user chose it); separate = it is another payment, use none. */
export type SmsChoice = { fromTxnId?: string; separate?: boolean };

/**
 * The bank SMS came before this was typed: its entry (same account, kind and amount within 2 days, not part of
 * anything else) is this money. With fromTxnId that entry (also one typed by hand: moving an entry to this feature);
 * else the first bank-SMS entry whose text `match`es (who it was with).
 * The duplicate goes; its SMS and bills move to `newId`. Returns that SMS id, to keep on the new entry.
 */
async function adoptSms(db: SQLiteDatabase, newId: string, m: { type: 'income' | 'expense'; account_id: string; amount: number; date: number; match?: (text: string) => boolean } & SmsChoice) {
  if (m.separate || (!m.fromTxnId && !m.match)) return null;
  const rows = await db.getAllAsync<{ id: string; sms_hash: string; merchant: string | null; body: string | null }>(
    `SELECT t.id, t.sms_hash, t.merchant, s.body FROM transactions t LEFT JOIN sms_messages s ON s.id = t.sms_hash
     WHERE (t.sms_hash IS NOT NULL OR t.id = ?) AND t.type = ? AND t.account_id = ? AND ABS(t.amount - ?) < 0.005 AND t.date BETWEEN ? AND ?
       AND t.lending_id IS NULL AND t.split_id IS NULL AND t.recurring_id IS NULL AND t.id NOT LIKE 'pocket-%'
       AND (? IS NULL OR t.id = ?)
     ORDER BY ABS(t.date - ?) LIMIT 5`,
    [m.fromTxnId ?? null, m.type, m.account_id, m.amount, m.date - SMS_WINDOW_MS, m.date + SMS_WINDOW_MS, m.fromTxnId ?? null, m.fromTxnId ?? null, m.date],
  );
  const hit = m.fromTxnId ? rows[0] : rows.find((x) => m.match!(`${x.merchant ?? ''} ${x.body ?? ''}`));
  if (!hit) {
    if (m.fromTxnId) throw new Error('That bank SMS entry no longer matches. Check the amount, account and date.');
    return null;
  }
  await db.runAsync('DELETE FROM transactions WHERE id = ?', [hit.id]);
  await db.runAsync('UPDATE sms_messages SET txn_id = ? WHERE txn_id = ?', [newId, hit.id]);
  await db.runAsync('UPDATE attachments SET txn_id = ? WHERE txn_id = ?', [newId, hit.id]);
  return hit.sms_hash;
}

/**
 * Removes a loan / PF movement. One that is a bank SMS stays in Activity as that plain income / expense (the money
 * really moved), so the SMS is not read in again and the account still matches the bank.
 */
async function removeMovement(db: SQLiteDatabase, id: string) {
  const t = await db.getFirstAsync<Transaction>('SELECT * FROM transactions WHERE id = ?', [id]);
  if (!t) return;
  const sms = t.sms_hash ?? (await db.getFirstAsync<{ id: string }>('SELECT id FROM sms_messages WHERE txn_id = ?', [id]))?.id ?? null;
  await db.runAsync('DELETE FROM transactions WHERE id = ?', [id]);
  if (!sms) return;
  const keep = randomUUID();
  const credit = !t.account_id && !!t.to_account_id;
  await saveTxn(db, { id: keep, type: credit ? 'income' : 'expense', amount: t.amount, account_id: t.account_id ?? t.to_account_id, date: t.date,
    merchant: t.merchant, note: 'Bank SMS', payment_mode: t.payment_mode, source: 'sms', sms_hash: sms }, { silent: true });
  await db.runAsync('UPDATE sms_messages SET txn_id = ? WHERE txn_id = ?', [keep, id]);
  await db.runAsync('UPDATE attachments SET txn_id = ? WHERE txn_id = ?', [keep, id]);
}

export type FriendSplit = {id:string; total:number; own:TxnView; friends:Lending[]};

/** A purchase paid in full and shared: the card / bank SMS of the full bill (if read already) becomes it. */
export async function saveFriendSplit(db: SQLiteDatabase, values: TxnInput, friends: {person:string;amount?:number}[], sms: SmsChoice = {}) {
  if (values.type !== 'expense' || values.id || values.sms_hash || !values.account_id || !friends.length)
    throw new Error('Choose a new purchase, a paying account and at least one friend.');
  validDate(values.date);
  const total = paise(values.amount);
  const names = friends.map(f => f.person.trim());
  if (names.some(n => !n) || new Set(names.map(n => n.toLowerCase())).size !== names.length) throw new Error('Give each friend a unique name.');
  const equal = friends.every(f => f.amount == null);
  const amounts = friends.map(f => equal ? Math.floor(total / (friends.length + 1)) : paise(f.amount ?? 0));
  const own = total - amounts.reduce((a,b) => a+b, 0);
  if (own <= 0 || amounts.includes(0)) throw new Error('Each person, including you, needs a positive share.');
  const id = randomUUID();
  const now = Date.now();
  await write(db, async () => {
    const source = await account(db, values.account_id!, true);
    const payment_mode = source.type === 'card' ? 'card' : source.type === 'cash' ? 'cash' : values.payment_mode;
    // the bank SMS of the full bill came first: it is this purchase, not a second one (card + amount + date)
    const sms_hash = source.type === 'cash' && !sms.fromTxnId ? null : await adoptSms(db, id, { type: 'expense', account_id: source.id, amount: total / 100, date: values.date, match: () => true, ...sms });
    // The expense is only the payer's share. The other legs are receivables.
    await saveTxn(db, { ...values, id, amount: own / 100, payment_mode, split_id: id, sms_hash, source: sms_hash ? 'sms' : values.source }, {silent:true});
    for (const [i, person] of names.entries()) {
      const loan = randomUUID();
      const amount = amounts[i] / 100;
      const note = values.merchant?.trim() || values.note?.trim() || 'Split purchase';
      await db.runAsync(`INSERT INTO lendings(id,person,amount,returned,account_id,note,lent_on,created_at,split_id)
        VALUES (?,?,?,0,?,?,?,?,?)`, [loan,person,amount,source.id,note,values.date,now,id]);
      await saveTxn(db, { id:'lend-'+loan, type:'transfer', amount, date:values.date, merchant:person, note, tags:values.tags,
        account_id:source.id, card_user_id:values.card_user_id, payment_mode, split_id:id }, {silent:true});
      await db.runAsync('UPDATE transactions SET lending_id=? WHERE id=?',[loan,'lend-'+loan]);
    }
  });
  bumpData();
  return id;
}

export async function listSplits(db: SQLiteDatabase): Promise<FriendSplit[]> {
  const rows = await listTxns(db,{splitsOnly:true});
  const loans = await db.getAllAsync<Lending>('SELECT * FROM lendings WHERE split_id IS NOT NULL ORDER BY rowid');
  return rows.map(own => {
    const friends = loans.filter(l => l.split_id === own.id);
    return { id:own.id, total:roundMoney(friends.reduce((sum,f) => sum + f.amount,own.amount)), own, friends };
  });
}

/**
 * Removes a split. A purchase that is a bank / card SMS stays as one expense of the full bill (it was really paid);
 * the friends' shares go.
 */
export async function deleteSplit(db: SQLiteDatabase, id: string) {
  await write(db, async () => {
    if (await db.getFirstAsync('SELECT 1 FROM lendings WHERE split_id=? AND returned>0',[id])) throw new Error('Undo repayments in Money reminders first.');
    const own = await db.getFirstAsync<{ sms_hash: string | null; total: number }>(
      'SELECT t.sms_hash, (SELECT SUM(x.amount) FROM transactions x WHERE x.split_id = t.id) total FROM transactions t WHERE t.id = ?', [id]);
    if (own?.sms_hash) {
      await db.runAsync('DELETE FROM transactions WHERE split_id=? AND id<>?',[id,id]);
      await db.runAsync('DELETE FROM lendings WHERE split_id=?',[id]);
      await db.runAsync('UPDATE transactions SET amount=?, split_id=NULL, updated_at=? WHERE id=?',[own.total,Date.now(),id]);
      return;
    }
    await db.runAsync('DELETE FROM attachments WHERE txn_id IN (SELECT id FROM transactions WHERE split_id=?)',[id]);
    await db.runAsync('DELETE FROM transactions WHERE split_id=?',[id]);
    await db.runAsync('DELETE FROM lendings WHERE split_id=?',[id]);
  });
  bumpData();
}

type Payment = { id:string; amount:number; date:number; account_id:string|null };
type BorrowInput = Omit<Payment,'id'> & {person:string; note?:string|null; remind_at?:number|null};
export type Borrow = Payment & {person:string;note:string|null;remind_at:number|null;notification_id:string|null;returned:number;payments:Payment[]};

export async function listBorrows(db: SQLiteDatabase): Promise<Borrow[]> {
  const loans = await db.getAllAsync<Borrow>('SELECT * FROM borrows ORDER BY date DESC');
  const rows = await db.getAllAsync<Payment & {borrow_id:string}>('SELECT * FROM borrow_payments ORDER BY date DESC');
  return loans.map(l => {
    const payments = rows.filter(r => r.borrow_id === l.id);
    return { ...l, payments, returned:roundMoney(payments.reduce((n,r) => n + r.amount,0)) };
  }).sort((a,b) => Number(a.returned >= a.amount) - Number(b.returned >= b.amount));
}

export async function syncBorrow(db: SQLiteDatabase,id: string) {
  const l = (await listBorrows(db)).find(r => r.id === id);
  if (!l) return;
  await cancelNotification(l.notification_id);
  const alarm = l.returned < l.amount ? await scheduleLendReminder(l, true).catch(() => null) : null;
  await db.runAsync('UPDATE borrows SET notification_id=? WHERE id=?',[alarm,id]);
}
export async function restoreBorrowAlerts(db: SQLiteDatabase) {
  for (const l of await listBorrows(db)) if (l.remind_at && l.returned < l.amount) await syncBorrow(db,l.id);
}

async function movement(db: SQLiteDatabase, row: Payment, credit: boolean, title:string, note?:string|null, sms: SmsChoice & { match?: (text: string) => boolean } = {}) {
  if (!row.account_id) return;
  const a = await account(db,row.account_id);
  const sms_hash = a.type === 'cash' && !sms.fromTxnId ? null : await adoptSms(db, row.id, { type: credit ? 'income' : 'expense', account_id: a.id, amount: row.amount, date: row.date, ...sms });
  await saveTxn(db,{ id:row.id, type:'transfer', amount:row.amount, date:row.date,
    account_id:credit ? null : a.id, to_account_id:credit ? a.id : null,
    payment_mode:transferMode(a.type), merchant:title, note, sms_hash },{silent:true});
}


/** Money borrowed. Its bank credit SMS (read already, naming the lender) becomes it instead of a second entry. */
export async function saveBorrow(db: SQLiteDatabase, value: BorrowInput, sms: SmsChoice = {}) {
  const id = 'borrow-' + randomUUID();
  validDate(value.date);
  const amount = paise(value.amount) / 100;
  if (!value.person.trim()) throw new Error('Enter the name of the lender.');
  if (value.remind_at != null && (!Number.isFinite(value.remind_at) || value.remind_at <= Date.now())) throw new Error('Choose a future reminder.');
  await write(db,async () => {
    await db.runAsync('INSERT INTO borrows(id,person,amount,account_id,date,note,remind_at) VALUES (?,?,?,?,?,?,?)',
      [id,value.person.trim(),amount,value.account_id,value.date,value.note?.trim() || null,value.remind_at ?? null]);
    const person = value.person.trim();
    await movement(db,{ ...value,amount,id },true,person,value.note,{ ...sms, match: (text) => personIn(person, text) });
  });
  bumpData();
  await syncBorrow(db,id);
  return id;
}

/** A repayment. Its bank debit SMS (read already, naming the lender) becomes it instead of a second entry. */
export async function repayBorrow(db: SQLiteDatabase,id:string,amount:number,accountId:string|null,date=Date.now(),sms: SmsChoice = {}) {
  validDate(date);
  const paid = paise(amount);
  const pid = 'repay-' + randomUUID();
  await write(db,async () => {
    const l = (await listBorrows(db)).find(r => r.id === id);
    if (!l || date < l.date || paid > Math.round((l.amount-l.returned)*100)) throw new Error('Check the loan balance and repayment date.');
    await db.runAsync('INSERT INTO borrow_payments(id,borrow_id,amount,account_id,date) VALUES(?,?,?,?,?)',[pid,id,paid/100,accountId,date]);
    await movement(db,{id:pid,amount:paid/100,date,account_id:accountId},false,l.person,'Loan repayment',{ ...sms, match: (text) => personIn(l.person, text) });
  });
  bumpData();
  await syncBorrow(db,id);
  return pid;
}

export async function undoBorrowPayment(db: SQLiteDatabase,paymentId:string) {
  const id = await write(db,async () => {
    const row = await db.getFirstAsync<{borrow_id:string}>('SELECT borrow_id FROM borrow_payments WHERE id=?',[paymentId]);
    if (!row) throw new Error('Payment no longer exists.');
    await removeMovement(db,paymentId);
    await db.runAsync('DELETE FROM borrow_payments WHERE id=?',[paymentId]);
    return row.borrow_id;
  });
  bumpData();
  await syncBorrow(db,id);
}

export async function deleteBorrow(db: SQLiteDatabase,id:string) {
  const alarm = await write(db,async () => {
    const l = (await listBorrows(db)).find(r => r.id === id);
    if (!l) return null;
    for (const p of l.payments) await removeMovement(db,p.id);
    await removeMovement(db,id);
    await db.runAsync('DELETE FROM borrow_payments WHERE borrow_id=?',[id]);
    await db.runAsync('DELETE FROM borrows WHERE id=?',[id]);
    return l.notification_id;
  });
  await cancelNotification(alarm);
  bumpData();
}

/** A bank SMS about provident fund money (EPFO credit, VPF debit). */
const PF_WORDS = /\b(e?pfo?|provident)\b/i;

export type PFKind = 'opening' | 'employee' | 'employer' | 'interest' | 'withdrawal';
export type PFEntry = Payment & {kind:PFKind;note:string|null};
export function listPF(db: SQLiteDatabase) {
  return db.getAllAsync<PFEntry>('SELECT * FROM pf_entries ORDER BY date DESC,rowid DESC');
}
async function checkOpeningDate(db: SQLiteDatabase, date: number) {
  const start = new Date(date).setHours(0, 0, 0, 0);
  if (await db.getFirstAsync("SELECT 1 FROM pf_entries WHERE kind<>'opening' AND date<?", [start])) {
    throw new Error('The opening balance must be on the same day as or before the other entries.');
  }
}
export async function checkPF(db: SQLiteDatabase) {
  const rows = await listPF(db);
  let balance = 0;
  for (const r of rows.reverse()) {
    balance += paise(r.amount) * (r.kind === 'withdrawal' ? -1 : 1);
    if (balance < 0) throw new Error('This would overdraw PF. Check the entry date and balance.');
  }
}
/** A PF entry. A withdrawal / contribution whose bank SMS (read already, saying EPF / PF) becomes it. */
export async function savePF(db: SQLiteDatabase,entry: Omit<PFEntry,'id'>,sms: SmsChoice = {}) {
  const id = 'pf-' + randomUUID();
  validDate(entry.date);
  const amount = paise(entry.amount)/100;
  if (!['opening','employee','employer','interest','withdrawal'].includes(entry.kind)) throw new Error('Choose a PF entry type.');
  if (entry.account_id && !['employee','withdrawal'].includes(entry.kind)) throw new Error('Only contributions and withdrawals can move account money.');
  await write(db,async () => {
    if (entry.kind === 'opening') await checkOpeningDate(db, entry.date);
    if (entry.kind === 'opening' && await db.getFirstAsync("SELECT 1 FROM pf_entries WHERE kind='opening'")) throw new Error('An opening balance already exists.');
    await db.runAsync('INSERT INTO pf_entries(id,kind,amount,date,account_id,note) VALUES (?,?,?,?,?,?)',
      [id,entry.kind,amount,entry.date,entry.account_id,entry.note?.trim() || null]);
    await checkPF(db);
    await movement(db,{...entry,id,amount},entry.kind === 'withdrawal','Provident fund',entry.note,{ ...sms, match: (text) => PF_WORDS.test(text) });
  });
  bumpData();
  return id;
}
export async function deletePF(db: SQLiteDatabase,id:string) {
  await write(db,async () => {
    if (!await db.getFirstAsync('SELECT 1 FROM pf_entries WHERE id=?',[id])) throw new Error('Entry no longer exists.');
    await removeMovement(db,id);
    await db.runAsync('DELETE FROM pf_entries WHERE id=?',[id]);
    await checkPF(db);
  });
  bumpData();
}

/**
 * Edits a PF entry (amount, date, note). An entry whose account movement is a bank SMS keeps its amount and date
 * (the money really moved so); one typed by hand changes its movement too. The PF balance may not go below zero.
 */
export async function updatePF(db: SQLiteDatabase, id: string, v: { amount: number; date: number; note?: string | null }) {
  validDate(v.date);
  const amount = paise(v.amount) / 100;
  await write(db, async () => {
    const e = await db.getFirstAsync<PFEntry>('SELECT * FROM pf_entries WHERE id=?', [id]);
    if (!e) throw new Error('Entry no longer exists.');
    const move = e.account_id ? await db.getFirstAsync<{ sms_hash: string | null }>('SELECT sms_hash FROM transactions WHERE id=?', [id]) : null;
    if (move?.sms_hash && (Math.abs(amount - e.amount) > 0.005 || v.date !== e.date)) throw new Error('This entry is a bank SMS: only the note can change.');
    if (e.kind === 'opening' && v.date !== e.date) await checkOpeningDate(db, v.date);
    await db.runAsync('UPDATE pf_entries SET amount=?, date=?, note=? WHERE id=?', [amount, v.date, v.note?.trim() || null, id]);
    if (move) await db.runAsync('UPDATE transactions SET amount=?, date=?, note=?, updated_at=? WHERE id=?', [amount, v.date, v.note?.trim() || null, Date.now(), id]);
    await checkPF(db);
  });
  bumpData();
}
