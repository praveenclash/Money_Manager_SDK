import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import dayjs from 'dayjs';
import { bumpData } from '@/store/dataVersion';
import type { Account } from './types';
import { bankKey } from '@/lib/format';
import { write } from './write';

/** pays_back: an add-on cardholder whose spends are theirs (money they owe you), not your spending. */
export type CardUser = { id: string; account_id: string; nickname: string; person: string; last4: string | null; pays_back?: number };
export function listCardUsers(db: SQLiteDatabase, cardId: string) {
  return db.getAllAsync<CardUser>('SELECT * FROM card_users WHERE account_id=? AND archived=0 ORDER BY nickname COLLATE NOCASE', [cardId]);
}

export async function saveCardUser(db: SQLiteDatabase, u: Omit<CardUser, 'id' | 'last4'> & {id?: string; last4?: string | null}) {
  const paysBack = u.pays_back ? 1 : 0;
  const id = u.id ?? randomUUID();
  const tail = u.last4?.trim() || null;
  if (!u.nickname.trim() || !u.person.trim()) throw new Error('Enter a nickname and cardholder.');
  if (tail && !/^\d{4}$/.test(tail)) throw new Error('Use the last four digits only.');
  await write(db, async () => {
    const card = await db.getFirstAsync<Account>("SELECT * FROM accounts WHERE id=? AND type='card' AND archived=0", [u.account_id]);
    if (!card) throw new Error('Choose an active credit card.');
    if (u.id && !await db.getFirstAsync('SELECT 1 FROM card_users WHERE id=? AND account_id=? AND archived=0', [id, u.account_id])) throw new Error('Cardholder unavailable.');
    if (await db.getFirstAsync('SELECT 1 FROM card_users WHERE account_id=? AND archived=0 AND id<>? AND lower(nickname)=lower(?)', [u.account_id,id,u.nickname.trim()])) throw new Error('Choose a different nickname.');
    await db.runAsync(`INSERT INTO card_users(id,account_id,nickname,person,last4,pays_back) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET nickname=excluded.nickname, person=excluded.person, last4=excluded.last4, pays_back=excluded.pays_back`,
      [id,u.account_id,u.nickname.trim(),u.person.trim(),tail,paysBack]);
  });
  bumpData();
  return id;
}

/** The card is given to someone (null = you use it): from now its spends are money they owe you. */
export async function setCardUsedBy(db: SQLiteDatabase, cardId: string, person: string | null) {
  await db.runAsync("UPDATE accounts SET used_by = ? WHERE id = ? AND type = 'card'", [person?.trim() || null, cardId]);
  bumpData();
}

/** Plain spends already on this card (for "move the earlier ones too"). */
export async function plainCardSpends(db: SQLiteDatabase, cardId: string) {
  return (await db.getFirstAsync<{ n: number }>(
    "SELECT COUNT(*) n FROM transactions WHERE account_id = ? AND type = 'expense' AND lending_id IS NULL AND recurring_id IS NULL AND split_id IS NULL AND id NOT LIKE 'cemi-%'", [cardId]))?.n ?? 0;
}

export async function removeCardUser(db: SQLiteDatabase, id: string) {
  await db.runAsync('UPDATE card_users SET archived=1 WHERE id=?', [id]);
  bumpData();
}

export async function checkLimitOwner(db: SQLiteDatabase, id: string) {
  if (await db.getFirstAsync('SELECT 1 FROM accounts WHERE shared_limit_id=? LIMIT 1', [id])) {
    throw new Error('Unlink the other cards before removing this shared limit.');
  }
}

const bankName = bankKey;
export async function cardDetails(db: SQLiteDatabase, id: string, input: Partial<Account>) {
  const old = input.id ? await db.getFirstAsync<Account>('SELECT * FROM accounts WHERE id=?', [id]) : null;
  const card = input.type === 'card';
  const bank = input.bank?.trim() || null;
  const keep = <K extends keyof Account>(field: K) => input[field] === undefined ? old?.[field] : input[field];
  const debit = input.type === 'bank' ? keep('debit_last4')?.trim() || null : null;
  if (debit && !/^\d{4}$/.test(debit)) throw new Error('Enter the last four debit card digits.');
  if (old?.type === 'card' && (!card || input.archived || bankName(old.bank) !== bankName(bank))) await checkLimitOwner(db,id);
  if (old?.type === 'card' && !card && await db.getFirstAsync('SELECT 1 FROM card_users WHERE account_id=?',[id])) throw new Error('This account has cardholder history. Keep it as a credit card.');
  const all = card && !input.archived && keep('share_bank_limit') ? 1 : 0;
  let owner = card ? keep('shared_limit_id') || null : null;
  const start = card ? keep('cycle_start') ?? null : null;
  const end = card ? keep('cycle_end') ?? null : null;
  if ((start == null) !== (end == null) || (start != null && end != null &&
    (!dayjs(start).isValid() || !dayjs(end).isValid() || !dayjs(end).isAfter(dayjs(start),'day') ||
      dayjs(end).diff(dayjs(start),'day') > 62))) throw new Error('Choose a valid cycle start and end date.');
  if (card && bank) {
    // "SBI", "SBI Card", "State Bank of India" are one bank
    const primary = (await db.getAllAsync<Account>("SELECT * FROM accounts WHERE type='card' AND archived=0 AND share_bank_limit=1 AND id<>?",[id]))
      .find((a) => bankName(a.bank) === bankName(bank)) ?? null;
    if (primary && all) throw new Error('This bank already has a shared limit. Use its primary card.');
    if (primary) owner = primary.id;
  }
  if (all && (!bank || !(keep('credit_limit') ?? 0) || owner)) throw new Error('Enter a bank and a positive primary credit limit.');
  if (owner) {
    if (owner === id) throw new Error('Choose a different primary card.');
    await checkLimitOwner(db, id);
    const primary = await db.getFirstAsync<Account>("SELECT * FROM accounts WHERE id=? AND type='card' AND archived=0", [owner]);
    if (!primary?.credit_limit || primary.shared_limit_id || !bank || bankName(primary.bank) !== bankName(bank)) throw new Error('Choose a primary card at the same bank with a limit.');
  } else if (old && !keep('credit_limit')) await checkLimitOwner(db,id);
  return { owner, bank, debit, all, start, end, statement: end != null ? dayjs(end).date() : input.statement_day };
}

export async function linkBankCards(db: SQLiteDatabase, owner: string, bank: string) {
  const cards = await db.getAllAsync<{ id: string; bank: string | null }>("SELECT id, bank FROM accounts WHERE type='card' AND id<>? AND archived=0", [owner]);
  for (const c of cards.filter((c) => bankName(c.bank) === bankName(bank)))
    await db.runAsync('UPDATE accounts SET shared_limit_id=?,share_bank_limit=0,credit_limit=NULL WHERE id=?', [owner, c.id]);
}
