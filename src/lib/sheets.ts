/**
 * Google Sheets sync without a backend.
 *
 * Two kinds of link work:
 *  1. Apps Script web-app URL (https://script.google.com/macros/s/…/exec) — the
 *     "developer link". The user pastes SHEET_SCRIPT into the sheet (Extensions →
 *     Apps Script) and deploys it. The app then SENDS its data (Transactions,
 *     Monthly, Accounts, Categories tabs) and READS new rows the user typed in the
 *     "Add from sheet" tab.
 *  2. A normal sheet link shared as "Anyone with the link" — read only: rows of
 *     that tab are imported as transactions (CSV export URL).
 *
 * Rows get stable ids from their content, so refreshing never duplicates them.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import dayjs from 'dayjs';
import { listAccounts, monthlyTotals, categoryTotals } from '@/db/repo';
import { getSettings } from '@/store/settings';
import { importTransactionRows, parseCsv, transactionTable, CSV_HEADER } from './csv';

export type SheetLinkKind = 'script' | 'sheet' | 'invalid' | 'empty';

export const SHEET_TAB_IN = 'Add from sheet';

export function sheetLinkKind(url: string): SheetLinkKind {
  const u = url.trim();
  if (!u) return 'empty';
  if (/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/(exec|dev)/.test(u)) return 'script';
  if (/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/.test(u)) return 'sheet';
  return 'invalid';
}

/** Normal sheet link → CSV export URL of the same tab (gid). */
export function sheetCsvUrl(url: string) {
  const id = url.match(/\/spreadsheets\/d\/([\w-]+)/)?.[1];
  const gid = url.match(/[#&?]gid=(\d+)/)?.[1] ?? '0';
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`;
}

/** Paste into Extensions → Apps Script of the sheet, then Deploy → Web app (Anyone). */
export const SHEET_SCRIPT = `// Money Manager ↔ Google Sheets
// 1) Paste this in Extensions → Apps Script, Save.
// 2) Deploy → New deployment → type "Web app" → Execute as: Me → Who has access: Anyone → Deploy.
// 3) Copy the Web app URL (…/exec) into the app.
const SECRET = ''; // optional: same text as "Secret" in the app

function doPost(e) {
  const body = JSON.parse(e.postData.contents);
  if (SECRET && body.secret !== SECRET) return out({ ok: false, error: 'Wrong secret' });
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(body.sheets || {}).forEach(function (name) {
    const rows = body.sheets[name];
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    sh.clearContents();
    if (rows.length) sh.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
    sh.setFrozenRows(1);
  });
  ensureInputTab(ss);
  return out({ ok: true, at: new Date().toISOString() });
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (SECRET && p.secret !== SECRET) return out({ ok: false, error: 'Wrong secret' });
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ensureInputTab(ss);
  const rows = sh.getDataRange().getDisplayValues();
  return out({ ok: true, rows: rows });
}

function ensureInputTab(ss) {
  let sh = ss.getSheetByName('${SHEET_TAB_IN}');
  if (!sh) {
    sh = ss.insertSheet('${SHEET_TAB_IN}');
    sh.getRange(1, 1, 1, 7).setValues([['Date', 'Type', 'Amount', 'Category', 'Account', 'Merchant', 'Note']]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function out(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
`;

export type SheetSyncResult = { sent: boolean; added: number; existing: number; skipped: number; errors: string[] };

async function readJson(res: Response) {
  const text = await res.text();
  try {
    return JSON.parse(text) as { ok?: boolean; error?: string; rows?: string[][]; at?: string };
  } catch {
    if (/<html/i.test(text)) throw new Error('Google returned a web page: check the script is deployed with access "Anyone".');
    throw new Error('Unexpected reply from Google');
  }
}

async function buildSheets(db: SQLiteDatabase) {
  const txns = await transactionTable(db);
  const from = dayjs().startOf('month').subtract(11, 'month');
  const months = await monthlyTotals(db, from.valueOf(), dayjs().endOf('month').valueOf());
  const byMonth = new Map(months.map((m) => [m.month, m]));
  const monthly: (string | number)[][] = [['Month', 'Income', 'Expense', 'Savings']];
  for (let i = 0; i < 12; i++) {
    const m = from.add(i, 'month');
    const r = byMonth.get(m.format('YYYY-MM'));
    monthly.push([m.format('MMM YYYY'), r?.income ?? 0, r?.expense ?? 0, (r?.income ?? 0) - (r?.expense ?? 0)]);
  }
  const accounts: (string | number)[][] = [['Account', 'Type', 'Bank', 'Last digits', 'Balance'], ...(await listAccounts(db)).map((a) => [a.name, a.type, a.bank ?? '', a.last4 ?? '', Math.round(a.balance * 100) / 100])];
  const cats = await categoryTotals(db, dayjs().startOf('month').valueOf(), dayjs().endOf('month').valueOf());
  const categories: (string | number)[][] = [['Category (this month)', 'Spent', 'Transactions'], ...cats.map((c) => [c.name, c.total, c.count])];
  return { Transactions: txns, Monthly: monthly, Accounts: accounts, Categories: categories, Updated: [['Last update'], [dayjs().format('YYYY-MM-DD HH:mm')]] };
}

/** Sheet cells may arrive as ISO dates: make them "YYYY-MM-DD HH:mm" / "HH:mm" for the importer. */
const normaliseCell = (v: unknown) => {
  const s = String(v ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    const d = dayjs(s);
    return d.year() < 1901 ? d.format('HH:mm') : d.format('YYYY-MM-DD HH:mm');
  }
  return s;
};

/** One sync: send (script links) then pull new rows. Throws with a readable message. */
export async function syncSheet(db: SQLiteDatabase, opts: { send?: boolean; pull?: boolean } = {}): Promise<SheetSyncResult> {
  const s = getSettings();
  const url = s.sheetUrl.trim();
  const kind = sheetLinkKind(url);
  if (kind === 'empty') throw new Error('Paste your Google Sheet link first');
  if (kind === 'invalid') throw new Error('This is not a Google Sheets or Apps Script link');
  const send = (opts.send ?? s.sheetSend) && kind === 'script';
  const pull = opts.pull ?? s.sheetPull;
  const result: SheetSyncResult = { sent: false, added: 0, existing: 0, skipped: 0, errors: [] };

  if (send) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ secret: s.sheetSecret, sheets: await buildSheets(db) }),
    });
    const json = await readJson(res);
    if (!json.ok) throw new Error(json.error ?? 'Sheet did not accept the data');
    result.sent = true;
  }

  if (pull) {
    let rows: string[][];
    if (kind === 'script') {
      const res = await fetch(`${url}${url.includes('?') ? '&' : '?'}secret=${encodeURIComponent(s.sheetSecret)}`);
      const json = await readJson(res);
      if (!json.ok) throw new Error(json.error ?? 'Could not read the sheet');
      rows = (json.rows ?? []).map((r) => r.map(normaliseCell));
    } else {
      const res = await fetch(sheetCsvUrl(url));
      const text = await res.text();
      if (!res.ok || /<html/i.test(text.slice(0, 200))) throw new Error('Cannot read the sheet: share it as "Anyone with the link can view".');
      rows = parseCsv(text).map((r) => r.map(normaliseCell));
    }
    rows = rows.filter((r) => r.some((c) => c.trim()));
    if (rows.length > 1) {
      const r = await importTransactionRows(db, rows, { idPrefix: 'sheet-', source: 'sheet' });
      result.added = r.added;
      result.existing = r.existing;
      result.skipped = r.skipped;
      result.errors = r.errors;
    }
  }
  return result;
}

/** Template header for people typing rows by hand. */
export const SHEET_INPUT_HEADER = ['Date', 'Type', 'Amount', 'Category', 'Account', 'Merchant', 'Note'];
export const EXPORT_HEADER = CSV_HEADER;

export const describeSync = (r: SheetSyncResult) =>
  [r.sent ? 'Sent to sheet' : null, `${r.added} new row${r.added === 1 ? '' : 's'} added`, r.existing ? `${r.existing} already in app` : null, r.skipped ? `${r.skipped} skipped` : null]
    .filter(Boolean)
    .join(' · ');

let running = false;

/** Sync + remember the outcome in settings (shown on the Sheets screen). Returns null if a sync is already running. */
export async function runSheetSync(db: SQLiteDatabase, opts: { send?: boolean; pull?: boolean } = {}) {
  if (running) return null;
  running = true;
  const s = getSettings();
  try {
    const r = await syncSheet(db, opts);
    await s.set(db, 'sheetLastSync', Date.now());
    await s.set(db, 'sheetLastStatus', describeSync(r) + (r.errors.length ? ` — ${r.errors[0]}` : ''));
    await s.set(db, 'sheetLastOk', true);
    return r;
  } catch (e) {
    await s.set(db, 'sheetLastSync', Date.now());
    await s.set(db, 'sheetLastStatus', (e as Error).message);
    await s.set(db, 'sheetLastOk', false);
    throw e;
  } finally {
    running = false;
  }
}

/** Is an automatic refresh due now? */
export function sheetSyncDue(now = Date.now()) {
  const s = getSettings();
  return s.sheetIntervalMin > 0 && sheetLinkKind(s.sheetUrl) !== 'empty' && sheetLinkKind(s.sheetUrl) !== 'invalid' && now - s.sheetLastSync >= s.sheetIntervalMin * 60_000;
}
