import type { SQLiteDatabase } from 'expo-sqlite';

// Keep concurrent UI and foreground jobs from opening overlapping transactions on the same connection.
const pending = new WeakMap<SQLiteDatabase, Promise<void>>();

export async function write<T>(db: SQLiteDatabase, work: () => Promise<T>): Promise<T> {
  const previous = pending.get(db) ?? Promise.resolve();
  let result!: T;
  const next = previous.then(() => db.withTransactionAsync(async () => { result = await work(); }));
  pending.set(db, next.catch(() => {}));
  await next;
  return result;
}
