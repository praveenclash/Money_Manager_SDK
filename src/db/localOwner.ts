import type { SQLiteDatabase } from 'expo-sqlite';
import type { GoogleUser } from '@/lib/google';
import { write } from './write';

// This installation has one ledger and one receipt directory. Signing out clears
// the session, not the owner. Neither identity belongs in a portable backup.
const mismatch = 'These records belong to another Google account. Sign in with the account previously used on this phone.';

async function identities(db: SQLiteDatabase) {
  const rows = await db.getAllAsync<{ key: string; value: string }>(
    "SELECT key,value FROM settings WHERE key IN ('localOwnerId','authUser')");
  const read = (key: string) => JSON.parse(rows.find(r => r.key === key)?.value ?? 'null');
  return { owner: read('localOwnerId') as string | null, session: read('authUser') as GoogleUser | null };
}

async function hasRecords(db: SQLiteDatabase) {
  return !!await db.getFirstAsync(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM accounts WHERE type <> 'cash' OR opening_balance <> 0 OR name <> 'Cash')
    OR EXISTS (SELECT 1 FROM transactions) OR EXISTS (SELECT 1 FROM attachments)
    OR EXISTS (SELECT 1 FROM goals) OR EXISTS (SELECT 1 FROM budgets)
    OR EXISTS (SELECT 1 FROM recurring) OR EXISTS (SELECT 1 FROM lendings)
    OR EXISTS (SELECT 1 FROM pocket) OR EXISTS (SELECT 1 FROM sms_messages)
    OR EXISTS (SELECT 1 FROM borrows) OR EXISTS (SELECT 1 FROM pf_entries)
    OR EXISTS (SELECT 1 FROM notifications) OR EXISTS (SELECT 1 FROM merchant_rules)
    OR EXISTS (SELECT 1 FROM settings WHERE key IN ('userName','sheetUrl','sheetSecret','driveLastBackup','appLock')
               AND value NOT IN ('""','false','0','null'))`);
}

export async function needsOwnerVerification(db: SQLiteDatabase) {
  const { owner, session } = await identities(db);
  return !owner && !session && await hasRecords(db);
}

function rememberOwner(db: SQLiteDatabase, id: string) {
  return db.runAsync("INSERT INTO settings (key,value) VALUES ('localOwnerId',?)", [JSON.stringify(id)]);
}

export async function bindApprovedOwner(db: SQLiteDatabase, id: string) {
  await write(db, async () => {
    const { owner, session } = await identities(db);
    if (!id || session?.id !== id || (owner && owner !== id)) throw new Error(mismatch);
    if (!owner) await rememberOwner(db, id);
  });
}

export async function saveLocalSession(db: SQLiteDatabase, next: GoogleUser | null, verified = false) {
  await write(db, async () => {
    const { owner, session } = await identities(db);
    if (next && (!next.id || (owner && owner !== next.id) || (session && session.id !== next.id))) {
      throw new Error(mismatch);
    }
    if (!owner && await hasRecords(db)) {
      // Older signed-out builds have no saved Google ID. Require a device unlock before adoption.
      if (next && !session && !verified) throw new Error('Unlock this phone to link its existing records.');
      if (session?.id) await rememberOwner(db, session.id);
    }
    await db.runAsync(`INSERT INTO settings (key,value) VALUES ('authUser',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [JSON.stringify(next)]);
  });
}
