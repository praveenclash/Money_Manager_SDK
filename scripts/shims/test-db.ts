// expo-sqlite's async API on top of Node's built-in SQLite (tests only).
import { DatabaseSync } from 'node:sqlite';

const norm = (params: unknown[] = []) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));

export function openTestDb() {
  const d = new DatabaseSync(':memory:');
  const plain = <T>(row: T) => (row ? ({ ...row } as T) : row);
  return {
    async execAsync(sql: string) {
      d.exec(sql);
    },
    async runAsync(sql: string, params: unknown[] = []) {
      const r = d.prepare(sql).run(...(norm(params) as never[]));
      return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
    },
    async getAllAsync<T>(sql: string, params: unknown[] = []) {
      return d.prepare(sql).all(...(norm(params) as never[])).map(plain) as T[];
    },
    async getFirstAsync<T>(sql: string, params: unknown[] = []) {
      return (plain(d.prepare(sql).get(...(norm(params) as never[]))) ?? null) as T | null;
    },
    async withTransactionAsync(fn: () => Promise<void>) {
      d.exec('BEGIN');
      try {
        await fn();
        d.exec('COMMIT');
      } catch (e) {
        d.exec('ROLLBACK');
        throw e;
      }
    },
  };
}
