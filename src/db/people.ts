/**
 * People & SMS names: the name you use for someone ("Sasi") and the names their bank SMS use ("SASI KUMAR",
 * "romansasi001@okicici"). Money back, splits, loans and SMS matching then find that person by any of them.
 * Also extra account numbers the bank SMS use, mapped to an account.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import { bumpData } from '@/store/dataVersion';
import { setPersonAliases } from '@/lib/lendMatch';
import { accountTailMatches } from './repo';
import type { Account } from './types';

export type Person = { id: string; name: string; aliases: string[] };

/** Loads every person's SMS names into the matcher (app open, SMS read, after a change). */
export async function loadPersonAliases(db: SQLiteDatabase) {
  const rows = await db.getAllAsync<{ name: string; alias: string }>('SELECT p.name, a.alias FROM person_aliases a JOIN people p ON p.id = a.person_id');
  setPersonAliases(rows);
}

export async function listPeople(db: SQLiteDatabase): Promise<Person[]> {
  const people = await db.getAllAsync<{ id: string; name: string }>('SELECT id, name FROM people ORDER BY name COLLATE NOCASE');
  const aliases = await db.getAllAsync<{ person_id: string; alias: string }>('SELECT person_id, alias FROM person_aliases ORDER BY alias COLLATE NOCASE');
  return people.map((p) => ({ ...p, aliases: aliases.filter((a) => a.person_id === p.id).map((a) => a.alias) }));
}

export async function getPerson(db: SQLiteDatabase, name: string): Promise<Person | null> {
  return (await listPeople(db)).find((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase()) ?? null;
}

/**
 * Sets the SMS names of a person (made if new). A name already given to someone else moves to this person, so one
 * SMS name never points at two people.
 */
export async function savePersonAliases(db: SQLiteDatabase, name: string, aliases: string[]) {
  const n = name.trim();
  if (!n) throw new Error('Enter the person’s name first.');
  const list = [...new Set(aliases.map((a) => a.trim()).filter(Boolean))];
  let id = (await db.getFirstAsync<{ id: string }>('SELECT id FROM people WHERE lower(name) = lower(?)', [n]))?.id;
  if (!id) {
    id = randomUUID();
    await db.runAsync('INSERT INTO people (id, name, created_at) VALUES (?,?,?)', [id, n, Date.now()]);
  }
  await db.runAsync('DELETE FROM person_aliases WHERE person_id = ?', [id]);
  for (const a of list) {
    await db.runAsync('DELETE FROM person_aliases WHERE lower(alias) = lower(?)', [a]);
    await db.runAsync('INSERT INTO person_aliases (person_id, alias) VALUES (?,?)', [id, a]);
  }
  await loadPersonAliases(db);
  bumpData();
  return id;
}

export async function deletePerson(db: SQLiteDatabase, id: string) {
  await db.runAsync('DELETE FROM person_aliases WHERE person_id = ?', [id]);
  await db.runAsync('DELETE FROM people WHERE id = ?', [id]);
  await loadPersonAliases(db);
  bumpData();
}

/** One name as the bank SMS use it, once (money received from them and paid to them counted apart). */
export type SmsName = { name: string; income: number; expense: number; count: number; last: number; person: string | null };

/**
 * Every name the bank SMS used, once (whether you received money from them, paid them, or both), most used first,
 * with the person it is grouped under (if any).
 */
export async function smsNames(db: SQLiteDatabase): Promise<SmsName[]> {
  const rows = await db.getAllAsync<{ name: string; income: number; expense: number; count: number; last: number }>(
    `SELECT TRIM(json_extract(parsed, '$.merchant')) name,
            SUM(json_extract(parsed, '$.type') = 'income') income, SUM(json_extract(parsed, '$.type') = 'expense') expense,
            COUNT(*) count, MAX(date) last
       FROM sms_messages
      WHERE parsed IS NOT NULL AND json_valid(parsed) AND TRIM(COALESCE(json_extract(parsed, '$.merchant'), '')) <> ''
        AND json_extract(parsed, '$.type') IN ('income', 'expense')
      GROUP BY lower(TRIM(json_extract(parsed, '$.merchant')))
      ORDER BY count DESC, last DESC`,
  );
  const owners = await db.getAllAsync<{ alias: string; name: string }>('SELECT a.alias, p.name FROM person_aliases a JOIN people p ON p.id = a.person_id');
  return rows.map((r) => ({
    name: r.name,
    income: r.income,
    expense: r.expense,
    count: r.count,
    last: r.last,
    person: owners.find((o) => o.alias.toLowerCase() === r.name.toLowerCase())?.name ?? null,
  }));
}

export type SmsAccountNumber = { tail: string; senders: string; count: number; last: number; account: Account | null; mapped: boolean };

/** Account numbers seen in bank SMS, the account each goes to (by its digits or a mapping), unmatched first. */
export async function smsAccountNumbers(db: SQLiteDatabase): Promise<SmsAccountNumber[]> {
  const rows = await db.getAllAsync<{ tail: string; senders: string; count: number; last: number }>(
    `SELECT json_extract(parsed, '$.accountTail') tail, GROUP_CONCAT(DISTINCT address) senders, COUNT(*) count, MAX(date) last
       FROM sms_messages
      WHERE parsed IS NOT NULL AND json_valid(parsed) AND COALESCE(json_extract(parsed, '$.accountTail'), '') <> ''
      GROUP BY json_extract(parsed, '$.accountTail') ORDER BY last DESC`,
  );
  const mapped = new Set((await db.getAllAsync<{ tail: string }>('SELECT tail FROM account_aliases')).map((r) => r.tail));
  const out: SmsAccountNumber[] = [];
  for (const r of rows) {
    const m = await accountTailMatches(db, r.tail);
    out.push({ ...r, account: m.length === 1 ? m[0] : null, mapped: mapped.has(r.tail) });
  }
  return out.sort((a, b) => Number(!!a.account) - Number(!!b.account) || b.last - a.last);
}

/** Bank SMS with this account number go to that account (null = remove the mapping). */
export async function setAccountAlias(db: SQLiteDatabase, tail: string, accountId: string | null) {
  if (!/^\d{2,6}$/.test(tail)) throw new Error('Not an account number.');
  if (accountId) await db.runAsync('INSERT INTO account_aliases (tail, account_id) VALUES (?,?) ON CONFLICT(tail) DO UPDATE SET account_id = excluded.account_id', [tail, accountId]);
  else await db.runAsync('DELETE FROM account_aliases WHERE tail = ?', [tail]);
  bumpData();
}
