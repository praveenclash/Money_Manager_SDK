import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';
import type { SQLiteDatabase } from 'expo-sqlite';
import {
  categoryTotals,
  exportAll,
  findCategoryByName,
  isTombstoned,
  txnExists,
  listAccounts,
  listTxns,
  summary,
  saveAccount,
  saveCategory,
  saveTxn,
  type TxnFilter,
} from '@/db/repo';
import type { PaymentMode, TxnSource, TxnType } from '@/db/types';
import { write } from '@/db/write';
import { restoreBackup } from './restore';
import { bumpData } from '@/store/dataVersion';
import { hashString, monthPeriod, paymentModeLabel, trendPeriods, type Period } from './format';
import { activityFields, activityTotals } from './activityReport';
import { getSettings } from '@/store/settings';

dayjs.extend(customParseFormat);

/* ------------------------------------------------------------------ */
/* CSV text                                                             */
/* ------------------------------------------------------------------ */

const cell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  // Guard against spreadsheet formula injection from SMS text.
  const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export const toCsv = (rows: unknown[][]) => rows.map((r) => r.map(cell).join(',')).join('\r\n');

/** RFC-4180 style parser (quotes, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let f = '';
  let q = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"' && src[i + 1] === '"') {
        f += '"';
        i++;
      } else if (ch === '"') {
        q = false;
      } else {
        f += ch;
      }
    } else if (ch === '"') {
      q = true;
    } else if (ch === ',') {
      row.push(f);
      f = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(f);
      rows.push(row);
      row = [];
      f = '';
    } else {
      f += ch;
    }
  }
  if (f || row.length) {
    row.push(f);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/* ------------------------------------------------------------------ */
/* Files                                                                */
/* ------------------------------------------------------------------ */

async function shareText(filename: string, content: string, mimeType: string) {
  const file = new File(Paths.cache, filename);
  if (file.exists) file.delete();
  file.create();
  await file.write(mimeType === 'text/csv' ? `\uFEFF${content}` : content); // BOM → Excel reads ₹ correctly
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: filename, UTI: mimeType === 'text/csv' ? 'public.comma-separated-values-text' : 'public.json' });
  }
  return file.uri;
}

async function pickText(types: string[]): Promise<string | null> {
  const res = await DocumentPicker.getDocumentAsync({ type: types, copyToCacheDirectory: true, multiple: false });
  if (res.canceled || !res.assets?.length) return null;
  return new File(res.assets[0].uri).text();
}

const stamp = () => dayjs().format('YYYY-MM-DD_HHmm');

/* ------------------------------------------------------------------ */
/* Exports                                                              */
/* ------------------------------------------------------------------ */

export const CSV_HEADER = ['Date', 'Time', 'Type', 'Amount', 'Category', 'Account', 'To Account', 'Merchant', 'Note', 'Payment Mode', 'Source', 'Entry ID', 'Linked movement'];

/** Transactions as a table (header row first): the same columns as the CSV export. */
export async function transactionTable(db: SQLiteDatabase, filter: TxnFilter = {}): Promise<(string | number)[][]> {
  const rows = await listTxns(db, filter);
  return [
    CSV_HEADER,
    ...rows.map((t) => [
      dayjs(t.date).format('YYYY-MM-DD'),
      dayjs(t.date).format('HH:mm'),
      t.type,
      t.amount,
      t.category_name ?? '',
      t.account_name ?? '',
      t.to_account_name ?? '',
      t.merchant ?? '',
      t.note ?? '',
      paymentModeLabel(t.lending_id && (t.account_type === 'cash' || t.to_account_type === 'cash') ? 'cash' : t.payment_mode),
      t.source,
      t.id,
      t.lending_id ? (t.id === 'lend-' + t.lending_id ? 'Lent' : 'Repaid') : '',
    ]),
  ];
}

export async function exportTransactionsCsv(db: SQLiteDatabase, filter: TxnFilter = {}, label = 'all') {
  const table = await transactionTable(db, filter);
  await shareText(`transactions_${label}_${stamp()}.csv`, toCsv(table), 'text/csv');
  return table.length - 1;
}

export async function monthlyReportTable(db: SQLiteDatabase, months: number, period: Period, startDay: number) {
  const cycles = trendPeriods(period, months, startDay);
  const [totals, activity] = await Promise.all([
    Promise.all(cycles.map(p => summary(db, p.from, p.to))),
    activityTotals(db, cycles),
  ]);
  const out = [['Month', 'Income', 'Expense', 'Savings', 'Savings Rate %', 'From', 'Through',
    'Card charges (includes card EMIs)', 'Card repayments', 'EMIs paid', 'EMI principal', 'EMI interest', 'EMI unsplit',
    'Pocket added', 'Pocket withdrawn', 'Lent from Pocket', 'Returned to Pocket', 'Card credits recorded as income']];
  cycles.forEach((p, i) => {
    const { income: inc, expense: exp } = totals[i];
    const a = activity[i];
    out.push([p.start.format('MMM YYYY'), inc.toFixed(2), exp.toFixed(2), (inc - exp).toFixed(2),
      inc > 0 ? (((inc - exp) / inc) * 100).toFixed(1) : '', p.start.format('YYYY-MM-DD'), dayjs(p.to - 1).format('YYYY-MM-DD'),
      ...[a.purchases, a.repayments, a.emi, a.principal, a.interest, a.unsplit,
        a.pocketIn, a.pocketOut, a.lent, a.returned, a.credits].map(value => value.toFixed(2))]);
  });
  return out;
}

export async function exportMonthlyReportCsv(db: SQLiteDatabase, months = 12, period?: Period, startDay = getSettings().monthStartDay) {
  const out = await monthlyReportTable(db, months, period ?? monthPeriod(dayjs(), startDay), startDay);
  await shareText(`monthly_report_${stamp()}.csv`, toCsv(out), 'text/csv');
}

/** Category-wise comparison of two periods. */
export async function exportCompareCsv(db: SQLiteDatabase, a: Period, b: Period) {
  const [ca, cb] = await Promise.all([categoryTotals(db, a.from, a.to), categoryTotals(db, b.from, b.to)]);
  const names = Array.from(new Set([...ca.map((c) => c.name), ...cb.map((c) => c.name)]));
  const out: unknown[][] = [['Category', a.label, b.label, 'Difference', 'Change %']];
  for (const n of names) {
    const x = ca.find((c) => c.name === n)?.total ?? 0;
    const y = cb.find((c) => c.name === n)?.total ?? 0;
    out.push([n, x.toFixed(2), y.toFixed(2), (y - x).toFixed(2), x > 0 ? (((y - x) / x) * 100).toFixed(1) : '']);
  }
  const tx = ca.reduce((s, c) => s + c.total, 0);
  const ty = cb.reduce((s, c) => s + c.total, 0);
  out.push(['TOTAL', tx.toFixed(2), ty.toFixed(2), (ty - tx).toFixed(2), tx > 0 ? (((ty - tx) / tx) * 100).toFixed(1) : '']);
  const [first, second] = await activityTotals(db, [a, b]);
  out.push([], ['Activity details (amounts can overlap)', a.label, b.label, 'Difference', 'Change %']);
  for (const [key, label] of activityFields) {
    const x = first[key], y = second[key];
    out.push([label, x.toFixed(2), y.toFixed(2), (y - x).toFixed(2), x > 0 ? (((y - x) / x) * 100).toFixed(1) : '']);
  }
  await shareText(`compare_${a.short}_vs_${b.short}.csv`.replace(/\s/g, ''), toCsv(out), 'text/csv');
}

export async function shareCsvTemplate() {
  const sample = [
    CSV_HEADER,
    [dayjs().format('YYYY-MM-DD'), '13:30', 'expense', '250', 'Food & Dining', 'Cash', '', 'Hotel Saravana', 'Lunch', 'Cash', 'manual', '', ''],
    [dayjs().format('YYYY-MM-DD'), '10:00', 'income', '45000', 'Salary', 'IOB ••0327', '', 'Company', 'Dec salary', 'Net banking', 'manual', '', ''],
  ];
  await shareText('money_manager_template.csv', toCsv(sample), 'text/csv');
}

/* ------------------------------------------------------------------ */
/* CSV import                                                           */
/* ------------------------------------------------------------------ */

const DATE_FORMATS = ['YYYY-MM-DDTHH:mm:ss.SSSZ', 'YYYY-MM-DD HH:mm:ss', 'YYYY-MM-DD HH:mm', 'YYYY-MM-DD', 'DD-MM-YYYY HH:mm', 'DD-MM-YYYY', 'DD/MM/YYYY HH:mm', 'DD/MM/YYYY', 'D MMM YYYY', 'DD MMM YYYY', 'MM/DD/YYYY'];

const MODE_MAP: Record<string, PaymentMode> = { upi: 'upi', card: 'card', 'net banking': 'netbanking', netbanking: 'netbanking', cash: 'cash' };

export type CsvImportResult = { added: number; skipped: number; errors: string[] };

/**
 * Imports our own export format, or any CSV whose header has at least
 * Date + Amount (+ optional Type / Debit / Credit / Category / Account / Note …).
 */
/**
 * A CSV file: importing the same file again adds nothing, and rows that are already in the app
 * (e.g. re-importing your own export) are counted as existing instead of added twice.
 */
export async function importTransactionsCsvText(db: SQLiteDatabase, text: string): Promise<CsvImportResult & { existing: number }> {
  return importTransactionRows(db, parseCsv(text), { idPrefix: 'csv-', matchExisting: true });
}

/**
 * Imports a table (first row = headers). With `idPrefix` each row gets a stable id
 * from its content, so importing the same sheet again never adds duplicates, and
 * rows the user deleted in the app (tombstones) are not brought back.
 */
export async function importTransactionRows(
  db: SQLiteDatabase,
  rows: string[][],
  opts: { idPrefix?: string; source?: TxnSource; matchExisting?: boolean } = {},
): Promise<CsvImportResult & { existing: number }> {
  const res: CsvImportResult & { existing: number } = { added: 0, skipped: 0, errors: [], existing: 0 };
  if (rows.length < 2) return { ...res, errors: ['File has no data rows'] };

  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => head.findIndex((h) => names.some((n) => h === n || h.includes(n)));
  const iDate = col('date');
  const iId = head.indexOf('entry id');
  const iMovement = head.indexOf('linked movement');
  const iTime = col('time');
  const iType = col('type');
  const iAmount = head.findIndex((h) => h === 'amount' || h === 'amt');
  const iDebit = col('debit', 'withdrawal');
  const iCredit = col('credit', 'deposit');
  const iCat = col('category');
  const iAcc = head.findIndex((h) => h === 'account');
  const iToAcc = col('to account');
  const iMerchant = col('merchant', 'payee', 'description', 'narration', 'particulars');
  const iNote = col('note', 'remarks', 'memo');
  const iMode = col('payment mode', 'mode');
  if (iDate < 0 || (iAmount < 0 && iDebit < 0 && iCredit < 0)) return { ...res, errors: ['Need at least Date and Amount (or Debit/Credit) columns'] };

  const accounts = await listAccounts(db, true);
  const accByName = new Map(accounts.map((a) => [a.name.toLowerCase(), a.id]));
  const cashNames = new Set(accounts.filter(a => a.type === 'cash').map(a => a.name.toLowerCase()));
  if (!accByName.has('cash')) cashNames.add('cash');
  const ambiguous = new Set(accounts.filter(a => accByName.get(a.name.toLowerCase()) !== a.id).map(a => a.name.toLowerCase()));
  const accountId = async (name: string) => {
    const k = name.trim().toLowerCase();
    if (!k) return null;
    if (!accByName.has(k)) accByName.set(k, await saveAccount(db, { name: name.trim(), type: k === 'cash' ? 'cash' : 'bank' }));
    return accByName.get(k)!;
  };
  const catCache = new Map<string, string>();
  const categoryId = async (name: string, type: 'expense' | 'income') => {
    const k = `${type}:${name.trim().toLowerCase()}`;
    if (!name.trim()) return null;
    if (!catCache.has(k)) {
      const found = await findCategoryByName(db, name.trim(), type);
      catCache.set(k, found?.id ?? (await saveCategory(db, { name: name.trim(), type, icon: 'tag', color: '#64748B' })));
    }
    return catCache.get(k)!;
  };
  const num = (s: string | undefined) => {
    const v = parseFloat((s ?? '').replace(/[₹,\s]|rs\.?|inr/gi, ''));
    return isFinite(v) ? v : 0;
  };

  const signedAmounts = iAmount >= 0 && rows.slice(1).some((row) => num(row[iAmount]) < 0);
  const seen = new Map<string, number>();
  // app entries already matched to a row of this file (each one matches one row only)
  const claimed = new Set<string>();

  await write(db, async () => {
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      try {
        const dateStr = `${row[iDate] ?? ''}${iTime >= 0 && row[iTime] ? ` ${row[iTime]}` : ''}`.trim();
        const d = dayjs(dateStr, DATE_FORMATS, true);
        if (!d.isValid()) throw new Error(`bad date or time "${dateStr}"`);

        let type: TxnType;
        let amount: number;
        if (iAmount >= 0) {
          amount = num(row[iAmount]);
          const t = iType >= 0 ? (row[iType] ?? '').trim().toLowerCase() : '';
          if (t) type = t.startsWith('inc') || t === 'credit' || t === 'cr' ? 'income' : t.startsWith('trans') ? 'transfer' : 'expense';
          // No type column: signed amounts (bank style) → negative = expense, positive = income.
          else type = signedAmounts && amount > 0 ? 'income' : 'expense';
        } else {
          const dr = num(row[iDebit]);
          const cr = num(row[iCredit]);
          type = cr > 0 ? 'income' : 'expense';
          amount = cr > 0 ? cr : dr;
        }
        amount = Math.abs(amount);
        if (!amount) {
          res.skipped++;
          continue;
        }
        const originalId = row[iId]?.trim();
        const from = row[iAcc]?.trim().toLowerCase() ?? '';
        const to = row[iToAcc]?.trim().toLowerCase() ?? '';
        if (originalId && opts.matchExisting && await txnExists(db, originalId)) {
          claimed.add(originalId);
          res.existing++;
          continue;
        }
        if (ambiguous.has(from) || ambiguous.has(to)) throw new Error('Several accounts have that name');
        // Exported lending legs are balance movements. JSON backup carries the reminder itself.
        const linked = originalId && ((row[iMovement] === 'Lent' && from && !to) || (row[iMovement] === 'Repaid' && !from && to));
        if (type === 'transfer' && !linked && (!from || !to || from === to)) throw new Error('A transfer needs two different accounts');
        let id: string | undefined;
        if (opts.idPrefix) {
          const key = originalId && opts.matchExisting ? 'entry-' + hashString(originalId) : hashString(row.map((c) => (c ?? '').trim()).join('\u0001'));
          // two identical rows in one file (two teas, same minute) are two spends: number the repeats
          const n = seen.get(key) ?? 0;
          seen.set(key, n + 1);
          id = `${opts.idPrefix}${key}${n ? `-${n}` : ''}`;
          if ((await txnExists(db, id)) || (await isTombstoned(db, id))) {
            claimed.add(id);
            res.existing++;
            continue;
          }
        }
        if (opts.matchExisting && !originalId) {
          // same type + amount + minute (+ merchant) already in the app, not from this file → it is that entry
          const minute = d.startOf('minute').valueOf();
          const merchant = iMerchant >= 0 ? (row[iMerchant] ?? '').slice(0, 60).trim().toLowerCase() : '';
          const twin = await db.getFirstAsync<{ id: string }>(
            `SELECT id FROM transactions WHERE type = ? AND ABS(amount - ?) < 0.005 AND date >= ? AND date < ?
               AND (? = '' OR lower(COALESCE(merchant,'')) = ?)
               AND (? = '' OR account_id = ?) AND (? = '' OR to_account_id = ?)
               AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
            [type, amount, minute, minute + 60000, merchant, merchant, from, accByName.get(from) ?? null, to, accByName.get(to) ?? null, JSON.stringify([...claimed])],
          );
          if (twin) {
            claimed.add(twin.id);
            res.existing++;
            continue;
          }
        }
        const mode = MODE_MAP[(row[iMode] ?? '').trim().toLowerCase()] ?? 'other';
        const fromCash = cashNames.has(from);
        const saved = await saveTxn(
          db,
          {
            id,
            type,
            amount,
            date: d.valueOf(),
            category_id: type === 'transfer' || iCat < 0 ? null : await categoryId(row[iCat] ?? '', type),
            account_id: iAcc >= 0 ? await accountId(row[iAcc] ?? '') : null,
            to_account_id: type === 'transfer' && iToAcc >= 0 ? await accountId(row[iToAcc] ?? '') : null,
            merchant: iMerchant >= 0 ? row[iMerchant]?.slice(0, 60) : null,
            note: iNote >= 0 ? row[iNote] : null,
            payment_mode: fromCash ? 'cash' : mode,
            cash_review_mode: fromCash && type !== 'transfer' && mode !== 'cash' && mode !== 'other' ? mode : null,
            source: opts.source ?? 'manual',
          },
          { silent: true },
        );
        claimed.add(saved);
        res.added++;
      } catch (e) {
        res.skipped++;
        if (res.errors.length < 5) res.errors.push(`Row ${r + 1}: ${(e as Error).message}`);
      }
    }
  });
  bumpData();
  return res;
}

export async function pickAndImportCsv(db: SQLiteDatabase): Promise<(CsvImportResult & { existing: number }) | null> {
  const text = await pickText(['text/csv', 'text/comma-separated-values', 'application/vnd.ms-excel', 'text/plain', '*/*']);
  if (text == null) return null;
  return importTransactionsCsvText(db, text);
}

/* ------------------------------------------------------------------ */
/* Full JSON backup (local only)                                        */
/* ------------------------------------------------------------------ */

export async function shareBackup(db: SQLiteDatabase) {
  const data = await exportAll(db);
  await shareText(`money_manager_backup_${stamp()}.json`, JSON.stringify(data), 'application/json');
}

export async function pickAndRestoreBackup(db: SQLiteDatabase) {
  const text = await pickText(['application/json', 'text/plain', '*/*']);
  if (text == null) return false;
  await restoreBackup(db, JSON.parse(text));
  return true;
}
