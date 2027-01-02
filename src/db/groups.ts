import { listAccounts } from './repo';
import { write } from './write';
import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import { bumpData } from '@/store/dataVersion';
import type { AccountWithBalance } from './types';

/** A group of accounts (Savings, Family, Business…): only for showing them and their total together. */
export type AccountGroup = { id: string; name: string; color: string; sort: number; created_at: number };

export function listGroups(db: SQLiteDatabase) {
  return db.getAllAsync<AccountGroup>('SELECT * FROM account_groups ORDER BY sort, created_at');
}

export async function saveGroup(db: SQLiteDatabase, g: { id?: string; name: string; color: string }) {
  const name = g.name.trim();
  if (!name) throw new Error('Enter a group name.');
  const id = g.id ?? randomUUID();
  if (await db.getFirstAsync('SELECT 1 FROM account_groups WHERE lower(name) = lower(?) AND id <> ?', [name, id])) throw new Error('A group with this name exists.');
  const sort = g.id ? undefined : ((await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM account_groups'))?.n ?? 0);
  await db.runAsync(
    `INSERT INTO account_groups (id, name, color, sort, created_at) VALUES (?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color`,
    [id, name, g.color, sort ?? 0, Date.now()],
  );
  bumpData();
  return id;
}

/** Deletes a group; its accounts stay, just without a group. */
export async function deleteGroup(db: SQLiteDatabase, id: string) {
  await db.runAsync('UPDATE accounts SET group_id = NULL WHERE group_id = ?', [id]);
  await db.runAsync('DELETE FROM account_groups WHERE id = ?', [id]);
  bumpData();
}

export async function setAccountGroup(db: SQLiteDatabase, accountId: string, groupId: string | null) {
  if (groupId && !(await db.getFirstAsync('SELECT 1 FROM account_groups WHERE id = ?', [groupId]))) throw new Error('That group no longer exists.');
  await db.runAsync('UPDATE accounts SET group_id = ? WHERE id = ?', [groupId, accountId]);
  bumpData();
}

/** The accounts in a group are exactly these (picked ones join it, leaving another group; unpicked ones leave it). */
export async function setGroupAccounts(db: SQLiteDatabase, groupId: string, accountIds: string[]) {
  if (!(await db.getFirstAsync('SELECT 1 FROM account_groups WHERE id = ?', [groupId]))) throw new Error('That group no longer exists.');
  await db.withTransactionAsync(async () => {
    await db.runAsync('UPDATE accounts SET group_id = NULL WHERE group_id = ?', [groupId]);
    for (const id of accountIds) await db.runAsync('UPDATE accounts SET group_id = ? WHERE id = ?', [groupId, id]);
  });
  bumpData();
}

export type GroupTotal = { group: AccountGroup | null; total: number; accounts: AccountWithBalance[] };

/**
 * Accounts by group with each group's total (what you have; a card's balance is minus what it owes), groups in
 * their order, then the accounts in no group. Hidden accounts are left out, like the net worth.
 */
export function groupTotals(accounts: AccountWithBalance[], groups: AccountGroup[]): GroupTotal[] {
  const shown = accounts.filter((a) => !a.archived);
  const known = new Set(groups.map((g) => g.id));
  const out: GroupTotal[] = groups.map((g) => {
    const list = shown.filter((a) => a.group_id === g.id);
    return { group: g, total: Math.round(list.reduce((n, a) => n + a.balance, 0) * 100) / 100, accounts: list };
  });
  const rest = shown.filter((a) => !a.group_id || !known.has(a.group_id));
  if (rest.length) out.push({ group: null, total: Math.round(rest.reduce((n, a) => n + a.balance, 0) * 100) / 100, accounts: rest });
  return out;
}

/** Reserve money inside the account without posting any transfer or changing its balance. */
export function allocation(a: Pick<AccountWithBalance, 'balance' | 'savings_paise'>) {
  const balance = Math.max(0, Math.round(a.balance * 100));
  const target = a.savings_paise ?? 0;
  return {
    savings: Math.min(target, balance) / 100,
    expenses: Math.max(0, balance - target) / 100,
    shortfall: Math.max(0, target - balance) / 100,
  };
}

export async function reserveSavings(db: SQLiteDatabase, id: string, amount: number, expectedBalance: number) {
  const paise = Math.round(amount * 100);
  if (!Number.isSafeInteger(paise) || paise < 0 || paise / 100 !== amount) throw new Error('Enter a valid savings amount.');
  await write(db, async () => {
    const a = (await listAccounts(db)).find(row => row.id === id);
    if (!a || a.type === 'card') throw new Error('Choose a bank account, wallet or cash.');
    if (Math.round(a.balance * 100) !== Math.round(expectedBalance * 100)) throw new Error('Balance changed. Reopen the allocation.');
    if (paise > Math.max(0, Math.round(a.balance * 100))) throw new Error('Savings cannot exceed the balance.');
    await db.runAsync('UPDATE accounts SET savings_paise=? WHERE id=?', [paise, id]);
  });
  bumpData();
}
