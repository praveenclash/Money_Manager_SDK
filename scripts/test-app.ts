// Integration tests for the data layer, CSV / Google Sheets import and the theme.
// Run: npm run test:app   (node --import ./scripts/register-ts.mjs scripts/test-app.ts)
import { existsSync } from 'node:fs';
import dayjs from 'dayjs';
import { closingAt, dueAt, loadCards, saveCardSettings } from '../src/lib/creditCard.ts';
import { openTestDb } from './shims/test-db.ts';
import { DEFAULT_EXPENSE_CATEGORIES, DEFAULT_INCOME_CATEGORIES, DEFAULT_SUBCATEGORIES, migrateDb, SCHEMA_V1, seedDefaults } from '../src/db/schema.ts';
import {
  addToGoal,
  deleteAccountWith,
  deleteCategoryWith,
  deleteGoal,
  deleteTxn,
  exportAll,
  importAll,
  insertSms,
  smsExists,
  listAccounts,
  addNotification,
  listNotifications,
  unreadNotificationCount,
  markNotificationRead,
  markAllNotificationsRead,
  deleteNotification,
  clearNotifications,
  deleteNotifications,
  lendingRows,
  repaymentCandidates,
  receiveLendingTxn,
  setBalanceFromSms,
  updateAccountSmsBalance,
  listPayees,
  listCategories,
  listGoals,
  listTxns,
  saveAccount,
  saveCategory,
  saveGoal,
  saveOrder,
  saveTxn,
  getTxn,
  listSms,
  findSmsTwins,
  upsertRule,
  normMerchant,
  saveBudget,
  listBudgets,
  usageCounts,
  summary,
  categoryTotals,
  dailyTotals,
  monthlyTotals,
  saveRecurring,
  saveLending,
  listLendings,
  receiveLending,
  reopenLending,
  deleteLending,
  lendingSummary,
  findSmsMatches,
  linkSmsToTxn,
  resetAll,
  wipeAll,
  findLendTwins,
  unlinkRepayment,
  findBackTwins,
  findBillTwins,
  findTransferTwins,
  smsEntriesToTransfer,
  listPocket,
  savePocket,
  deletePocket,
  pocketSummary,
  listRecurring,
  billRemindAt,
  deleteRecurring,
  listBillPayments,
  addAttachment,
  listAttachments,
  listAllAttachments,
  deleteAttachment,
  pruneAttachments,
} from '../src/db/repo.ts';
import { pressKey } from '../src/lib/calcKeys.ts';
import { isExactPayee, rankPayees } from '../src/lib/payees.ts';
import { isOwnBackup, smsScanAfterRestore } from '../src/lib/driveSync.ts';
import { backupDue, describePlan, lastSlot, nextSlot, type BackupPlan } from '../src/lib/backupSchedule.ts';
import { importTransactionRows, importTransactionsCsvText, parseCsv, toCsv, transactionTable } from '../src/lib/csv.ts';
import { advanceDate, emiNextDate, markRecurringPaid, processDueRecurring, refreshOverdueReminders, saveBill, skipRecurring, syncBillReminder } from '../src/lib/recurring.ts';
import { effectiveRate, emiDueDate, emiFor, emisDueBy, emiSchedule, loanInfo, loanStatus, outstandingAfter, rateForEmi, tenureText } from '../src/lib/emi.ts';
import { compactMoney, formatMoney, roundMoney } from '../src/lib/format.ts';
import { sheetCsvUrl, sheetLinkKind, syncSheet, sheetSyncDue } from '../src/lib/sheets.ts';
import { useSettings } from '../src/store/settings.ts';
import { isSaverOn, saverActive, setPhoneSaver } from '../src/store/battery.ts';
import { ACCENTS, buildTheme, luminance, mix, type AccentKey, type BarStyle, type BodyStyle, type FooterStyle } from '../src/theme/index.ts';
import { evalAmount } from '../src/lib/calc.ts';
import { guessCategory } from '../src/lib/categorize.ts';
import { cancelOldCardReminders, captureNotification, checkBudgetAlerts, notifySmsImport, overdueRemindTimes, smsImportMessage, syncNotificationList } from '../src/lib/notify.ts';
import { personIn } from '../src/lib/lendMatch.ts';
import type { Recurring } from '../src/db/types.ts';
import { acceptAllPending, acceptPendingSms, applyBankRepayments, linkPendingSms, markUpcomingPaid, processSmsBatch, scanSince, type ImportResult, type SmsDraft } from '../src/lib/smsImport.ts';
// @ts-expect-error plain JS shim
import { scheduled, sent, setPermission } from './shims/expo-notifications.mjs';

type DB = Parameters<typeof migrateDb>[0];
let failed = 0;
let passed = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else failed++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const ok = (name: string, cond: boolean) => eq(name, cond, true);
const section = (s: string) => console.log(`\n# ${s}`);
const assertRejects = async (name: string, fn: () => Promise<unknown>) => {
  try {
    await fn();
    eq(name, 'resolved', 'rejected');
  } catch {
    eq(name, 'rejected', 'rejected');
  }
};

const emptyRes = (): ImportResult => ({ scanned: 0, added: 0, pending: 0, upcoming: 0, ignored: 0, duplicates: 0, matched: 0, addedTxns: [], matchedTxns: [], repaid: 0, repaidTxns: [] });

async function freshDb() {
  const db = openTestDb() as unknown as DB;
  await migrateDb(db);
  await useSettings.getState().load(db);
  return db;
}

async function main() {
  section('migration');
  {
    const db = await freshDb();
    const subTotal = Object.values(DEFAULT_SUBCATEGORIES).reduce((n, l) => n + l.length, 0);
    eq('fresh db is v19', (await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version, 19);
    ok('notifications.deleted_at exists', (await db.getAllAsync<{ name: string }>('PRAGMA table_info(notifications)')).some((c) => c.name === 'deleted_at'));
    ok('notifications table exists', !!(await db.getFirstAsync("SELECT 1 FROM sqlite_master WHERE name='notifications'")));
    eq('accounts get SMS-balance columns', (await db.getAllAsync<{ name: string }>('PRAGMA table_info(accounts)')).filter((c) => ['sms_balance_hash', 'balance_from_sms'].includes(c.name)).length, 2);
    ok('sms_hash index exists', !!(await db.getFirstAsync("SELECT 1 FROM sqlite_master WHERE name='idx_txn_sms_hash'")));
    ok('lendings table exists', !!(await db.getFirstAsync(`SELECT 1 FROM sqlite_master WHERE name='lendings'`)));
    eq(`default categories seeded (27 + ${subTotal} sub-categories)`, (await listCategories(db)).length, 27 + subTotal);
    eq('cash account seeded', (await listAccounts(db)).map((a) => a.name), ['Cash']);
    ok('goals table exists', !!(await db.getFirstAsync("SELECT 1 FROM sqlite_master WHERE name='goals'")));

    const old = openTestDb() as unknown as DB;
    await old.execAsync(SCHEMA_V1);
    await seedDefaults(old);
    await old.execAsync('PRAGMA user_version = 1');
    await migrateDb(old);
    eq('v1 → v19 upgrade', (await old.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version, 19);
    ok('upgrade adds transactions.recurring_id', (await old.getAllAsync<{ name: string }>('PRAGMA table_info(transactions)')).some((c) => c.name === 'recurring_id'));
    ok('upgrade adds the pocket savings table', (await old.getAllAsync<{ name: string }>('PRAGMA table_info(pocket)')).some((c) => c.name === 'person'));
    const rcols = (await old.getAllAsync<{ name: string }>('PRAGMA table_info(recurring)')).map((c) => c.name);
    ok('upgrade adds the EMI columns', ['kind', 'loan_amount', 'interest_rate', 'tenure_months', 'paid_count', 'first_due', 'remind_minute'].every((n) => rcols.includes(n)));
    ok('upgrade adds recurring.due_day', (await old.getAllAsync<{ name: string }>('PRAGMA table_info(recurring)')).some((c) => c.name === 'due_day'));
    ok('upgrade adds the attachments table', (await old.getAllAsync<{ name: string }>('PRAGMA table_info(attachments)')).some((c) => c.name === 'txn_id'));
    ok('upgrade adds transactions.lending_id', (await old.getAllAsync<{ name: string }>('PRAGMA table_info(transactions)')).some((c) => c.name === 'lending_id'));
    eq('upgrade adds EMI types under EMI & Loans', (await old.getFirstAsync<{ n: number }>("SELECT COUNT(*) n FROM categories c JOIN categories p ON p.id = c.parent_id WHERE p.name = 'EMI & Loans'"))?.n, 9);
    eq('accounts.sort added on upgrade', (await listAccounts(old))[0].sort, 0);
    await migrateDb(old);
    ok('migrate twice is safe', true);

    // a v3 user: had only EMI types and deleted Bike EMI
    const v3 = await freshDb();
    await v3.runAsync("DELETE FROM categories WHERE parent_id IS NOT NULL AND parent_id <> (SELECT id FROM categories WHERE name = 'EMI & Loans')");
    await v3.runAsync("DELETE FROM categories WHERE name = 'Bike EMI'");
    await v3.execAsync('PRAGMA user_version = 3');
    await migrateDb(v3);
    const after = await listCategories(v3);
    const kids = (p: string) => after.filter((c) => c.parent_id === after.find((x) => x.name === p && !x.parent_id)?.id).map((c) => c.name);
    eq('v3 → v4 adds options to other categories', kids('Food & Dining'), ['Restaurant', 'Food Delivery', 'Bakery & Sweets', 'Street Food']);
    ok('…income ones too', kids('Salary').length >= 3);
    ok('…but does not bring back a deleted EMI type', !after.some((c) => c.name === 'Bike EMI'));
    eq('…sub-categories take the parent colour', after.find((c) => c.name === 'Petrol')?.color, after.find((c) => c.name === 'Fuel')?.color);
  }

  section('sub-categories for every category');
  {
    const db = await freshDb();
    const all = await listCategories(db);
    for (const [name, , ] of [...DEFAULT_EXPENSE_CATEGORIES, ...DEFAULT_INCOME_CATEGORIES]) {
      const p = all.find((c) => c.name === name && !c.parent_id);
      const n = all.filter((c) => c.parent_id === p?.id).length;
      if (n < 3) ok(`${name} has at least 3 options (has ${n})`, false);
    }
    ok('every default category has at least 3 options', [...DEFAULT_EXPENSE_CATEGORIES, ...DEFAULT_INCOME_CATEGORIES].every(([name]) => all.filter((c) => c.parent_id === all.find((x) => x.name === name && !x.parent_id)?.id).length >= 3));
    const names = all.map((c) => `${c.type}:${c.name.toLowerCase()}`);
    eq('no duplicate names', names.length - new Set(names).size, 0);
    const own = await saveCategory(db, { name: 'Tiffin', type: 'expense', parent_id: all.find((c) => c.name === 'Food & Dining')!.id });
    eq('user adds an option (+ Add)', (await listCategories(db)).find((c) => c.id === own)?.parent_id, all.find((c) => c.name === 'Food & Dining')!.id);
  }

  section('sub-categories (EMI types)');
  {
    const db = await freshDb();
    const all = await listCategories(db, 'expense');
    const emiCat = all.find((c) => c.name === 'EMI & Loans')!;
    const bike = all.find((c) => c.name === 'Bike EMI')!;
    const mobile = all.find((c) => c.name === 'Mobile EMI')!;
    eq('Bike / Mobile EMI sit under EMI & Loans', [bike.parent_id, mobile.parent_id], [emiCat.id, emiCat.id]);
    await saveBudget(db, emiCat.id, 10000);
    const now = Date.now();
    await saveTxn(db, { type: 'expense', amount: 2500, category_id: bike.id, date: now });
    await saveTxn(db, { type: 'expense', amount: 1500, category_id: mobile.id, date: now });
    await saveTxn(db, { type: 'expense', amount: 300, category_id: emiCat.id, date: now });
    const b = (await listBudgets(db, now - 1000, now + 1000)).find((x) => x.category_id === emiCat.id);
    eq('EMI & Loans budget counts its sub-categories', b?.spent, 4300);
    await saveCategory(db, { id: bike.id, name: 'Bike EMI (Pulsar)', type: 'expense', icon: bike.icon, color: bike.color });
    eq('rename keeps the parent', (await listCategories(db, 'expense')).find((c) => c.id === bike.id)?.parent_id, emiCat.id);
    const own = await saveCategory(db, { name: 'Laptop EMI', type: 'expense', parent_id: emiCat.id });
    eq('user can add their own EMI type', (await listCategories(db, 'expense')).find((c) => c.id === own)?.parent_id, emiCat.id);
    await saveCategory(db, { id: own, name: 'Laptop EMI', type: 'expense', parent_id: null });
    eq('…and make it a main category', (await listCategories(db, 'expense')).find((c) => c.id === own)?.parent_id, null);
    await deleteCategoryWith(db, emiCat.id, { kind: 'detach' });
    const after = await listCategories(db, 'expense');
    ok('deleting the parent keeps its sub-categories as main ones', after.some((c) => c.id === mobile.id && c.parent_id === null));
    eq('their transactions keep their EMI type', (await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM transactions WHERE category_id = ?', [mobile.id]))?.n, 1);

    const db2 = await freshDb();
    const cats = await listCategories(db2);
    const name = async (body: string) => {
      const id = await guessCategory(db2, cats, 'expense', undefined, body);
      return cats.find((c) => c.id === id)?.name;
    };
    eq('SMS: two wheeler loan EMI → Bike EMI', await name('Your two wheeler loan EMI of Rs 2,500 is debited from a/c XX27'), 'Bike EMI');
    eq('SMS: EMI for mobile → Mobile EMI', await name('EMI of Rs 1,499 for your mobile purchase on Bajaj Finserv is due'), 'Mobile EMI');
    eq('SMS: home loan instalment → Home Loan', await name('Home loan instalment Rs 18,000 debited. PNB Housing'), 'Home Loan');
    eq('SMS: plain EMI (no kind) → EMI & Loans', await name('Rs 999 debited from Ac XX27 towards EMI'), 'EMI & Loans');
    eq('SMS: airtel recharge is not an EMI', await name('Rs 299 recharge on your Airtel mobile successful'), 'Mobile & DTH');
  }

  section('accounts: delete / move / reorder');
  {
    const db = await freshDb();
    const cash = (await listAccounts(db))[0].id;
    const a = await saveAccount(db, { name: 'IOB', type: 'bank', opening_balance: 1000 });
    const b = await saveAccount(db, { name: 'HDFC', type: 'bank', opening_balance: 500 });
    await saveTxn(db, { type: 'expense', amount: 200, account_id: a, date: Date.now() });
    await saveTxn(db, { type: 'income', amount: 300, account_id: a, date: Date.now() });
    await saveTxn(db, { type: 'transfer', amount: 100, account_id: a, to_account_id: b, date: Date.now() });
    const usage = await usageCounts(db);
    eq('usage counts transfers on both sides', [usage.accounts.get(a), usage.accounts.get(b)], [3, 1]);
    const bal = async (id: string) => (await listAccounts(db, true)).find((x) => x.id === id)?.balance;
    eq('IOB balance 1000-200+300-100', await bal(a), 1000);
    eq('HDFC balance 500+100', await bal(b), 600);

    await deleteAccountWith(db, a, { kind: 'move', to: b });
    eq('moved account deleted', (await listAccounts(db, true)).some((x) => x.id === a), false);
    eq('self-transfer removed after move', (await listTxns(db, {})).filter((x) => x.type === 'transfer').length, 0);
    eq('moved txns now on HDFC', (await listTxns(db, {})).every((x) => x.account_id === b), true);
    eq('HDFC balance after merge (500-200+300)', await bal(b), 600);

    const c = await saveAccount(db, { name: 'Card', type: 'card' });
    await saveTxn(db, { type: 'expense', amount: 50, account_id: c, date: Date.now() });
    await deleteAccountWith(db, c, { kind: 'detach' });
    eq('detach keeps txn without account', (await listTxns(db, {})).filter((x) => x.amount === 50).map((x) => x.account_id), [null]);

    const w = await saveAccount(db, { name: 'Wallet', type: 'wallet' });
    await saveTxn(db, { type: 'expense', amount: 77, account_id: w, date: Date.now() });
    await deleteAccountWith(db, w, { kind: 'deleteTxns' });
    eq('deleteTxns removes its txns', (await listTxns(db, {})).some((x) => x.amount === 77), false);

    await saveOrder(db, 'accounts', [b, cash]);
    eq('reorder accounts', (await listAccounts(db)).map((x) => x.name), ['HDFC', 'Cash']);
  }

  section('categories: delete / move / archive');
  {
    const db = await freshDb();
    const cats = await listCategories(db, 'expense');
    const food = cats.find((c) => c.name.startsWith('Food'))!;
    const others = cats.find((c) => c.name === 'Others')!;
    const pet = await saveCategory(db, { name: 'Pets', type: 'expense', icon: 'paw', color: '#CA8A04' });
    await saveTxn(db, { type: 'expense', amount: 120, category_id: pet, date: Date.now() });
    await saveTxn(db, { type: 'expense', amount: 80, category_id: pet, date: Date.now() });
    await upsertRule(db, 'PETSHOP', pet);
    await upsertRule(db, 'SWIGGY', food.id);
    await saveBudget(db, pet, 1000);
    eq('usage total', (await usageCounts(db)).categories.get(pet), { n: 2, total: 200 });

    await deleteCategoryWith(db, pet, { kind: 'move', to: others.id });
    eq('category gone', (await listCategories(db, 'expense', true)).some((c) => c.id === pet), false);
    eq('txns moved to Others', (await listTxns(db, {})).every((x) => x.category_id === others.id), true);
    eq('rule moved', (await db.getFirstAsync<{ category_id: string }>("SELECT category_id FROM merchant_rules WHERE pattern = ?", [normMerchant('PETSHOP')]))?.category_id, others.id);
    eq('budget removed', (await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM budgets'))?.n, 0);

    const toy = await saveCategory(db, { name: 'Toys', type: 'expense' });
    await saveTxn(db, { type: 'expense', amount: 9, category_id: toy, date: Date.now() });
    await deleteCategoryWith(db, toy, { kind: 'detach' });
    eq('detach → uncategorised', (await listTxns(db, {})).find((x) => x.amount === 9)?.category_id, null);

    const gym = await saveCategory(db, { name: 'Gym', type: 'expense' });
    await saveTxn(db, { type: 'expense', amount: 11, category_id: gym, date: Date.now() });
    await deleteCategoryWith(db, gym, { kind: 'deleteTxns' });
    eq('deleteTxns removes them', (await listTxns(db, {})).some((x) => x.amount === 11), false);
  }

  section('goals');
  {
    const db = await freshDb();
    const g = await saveGoal(db, { name: 'Phone', target: 30000, saved: 1000 });
    await addToGoal(db, g, 4000);
    eq('add money', (await listGoals(db))[0].saved, 5000);
    await assertRejects('overdraw rejected', () => addToGoal(db, g, -999999));
    eq('rejected withdrawal preserves savings', (await listGoals(db))[0].saved, 5000);
    await saveGoal(db, { ...(await listGoals(db))[0], archived: 1 });
    eq('archived hidden by default', (await listGoals(db)).length, 0);
    eq('archived listed with flag', (await listGoals(db, true)).length, 1);
    await deleteGoal(db, g);
    eq('delete goal', (await listGoals(db, true)).length, 0);
  }

  section('sheet rows: dedupe + tombstones');
  {
    const db = await freshDb();
    const rows = parseCsv('Date,Type,Amount,Category,Account,Merchant,Note\n2026-12-20,expense,250,Food & Dining,Cash,Swiggy,\n2026-12-21,income,5000,Salary,Cash,,Dec\n2026-12-22,expense,abc,Food & Dining,Cash,Bad,');
    const r1 = await importTransactionRows(db, rows, { idPrefix: 'sheet-', source: 'sheet' });
    eq('first import', [r1.added, r1.existing, r1.skipped], [2, 0, 1]);
    const r2 = await importTransactionRows(db, rows, { idPrefix: 'sheet-', source: 'sheet' });
    eq('second import adds nothing', [r2.added, r2.existing], [0, 2]);
    const swiggy = (await listTxns(db, {})).find((x) => x.merchant === 'Swiggy')!;
    eq('source is sheet', swiggy.source, 'sheet');
    await deleteTxn(db, swiggy.id);
    const r3 = await importTransactionRows(db, rows, { idPrefix: 'sheet-', source: 'sheet' });
    eq('deleted row is not re-added', [r3.added, r3.existing], [0, 2]);
    eq('category matched existing', (await listTxns(db, {})).find((x) => x.amount === 5000)?.category_name, 'Salary');
  }

  section('google sheets link + sync (mocked network)');
  {
    eq('script link', sheetLinkKind('https://script.google.com/macros/s/AKfy_123-x/exec'), 'script');
    eq('sheet link', sheetLinkKind('https://docs.google.com/spreadsheets/d/1AbC-d_E/edit#gid=42'), 'sheet');
    eq('other link', sheetLinkKind('https://example.com'), 'invalid');
    eq('empty', sheetLinkKind('  '), 'empty');
    eq('csv url keeps gid', sheetCsvUrl('https://docs.google.com/spreadsheets/d/1AbC-d_E/edit#gid=42'), 'https://docs.google.com/spreadsheets/d/1AbC-d_E/export?format=csv&gid=42');

    const db = await freshDb();
    await saveTxn(db, { type: 'expense', amount: 99, date: Date.now(), merchant: 'Tea' });
    const sent: unknown[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        sent.push(JSON.parse(init.body!));
        return new Response(JSON.stringify({ ok: true }));
      }
      if (String(url).includes('script.google.com'))
        return new Response(JSON.stringify({ ok: true, rows: [['Date', 'Type', 'Amount', 'Merchant'], ['2026-12-23T10:30:00.000Z', 'expense', '40', 'Auto']] }));
      return new Response('Date,Amount,Merchant\n23/12/2026,15,Juice\n');
    }) as typeof fetch;
    try {
      await useSettings.getState().set(db, 'sheetUrl', 'https://script.google.com/macros/s/AKfy/exec');
      await useSettings.getState().set(db, 'sheetSecret', 's3');
      const r = await syncSheet(db);
      eq('script: sent + pulled', [r.sent, r.added], [true, 1]);
      const body = sent[0] as { secret: string; sheets: Record<string, unknown[][]> };
      eq('secret sent', body.secret, 's3');
      eq('tabs sent', Object.keys(body.sheets), ['Transactions', 'Monthly', 'Accounts', 'Categories', 'Updated']);
      eq('transactions tab has header + row', body.sheets.Transactions.length, 2);
      eq('ISO date from sheet parsed', (await listTxns(db, {})).some((x) => x.merchant === 'Auto'), true);
      eq('script: second sync adds nothing', (await syncSheet(db)).added, 0);

      await useSettings.getState().set(db, 'sheetUrl', 'https://docs.google.com/spreadsheets/d/XYZ/edit#gid=0');
      const r2 = await syncSheet(db);
      eq('sheet link: read only, pulled', [r2.sent, r2.added], [false, 1]);

      await useSettings.getState().set(db, 'sheetIntervalMin', 30);
      await useSettings.getState().set(db, 'sheetLastSync', Date.now() - 31 * 60_000);
      eq('auto refresh due after interval', sheetSyncDue(), true);
      await useSettings.getState().set(db, 'sheetLastSync', Date.now());
      eq('not due right after a sync', sheetSyncDue(), false);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  section('backup keeps login / device settings');
  {
    const db = await freshDb();
    await useSettings.getState().set(db, 'authUser', { id: '1', name: 'Me', givenName: 'Me', email: 'me@x', photo: null });
    await useSettings.getState().set(db, 'currency', '$');
    await saveGoal(db, { name: 'Trip', target: 100 });
    const backup = await exportAll(db);
    ok('backup has no authUser', !JSON.stringify(backup).includes('me@x'));
    ok('backup has goals', (backup.data.goals as unknown[]).length === 1);
    await useSettings.getState().set(db, 'currency', '€');
    await importAll(db, backup as never);
    await useSettings.getState().load(db);
    eq('restore brings currency back', useSettings.getState().currency, '$');
    eq('restore keeps login', useSettings.getState().authUser?.email, 'me@x');
  }

  section('theme: every combination gives valid colours');
  {
    const hex = /^#[0-9a-f]{6}$/i;
    const color = /^(#[0-9a-f]{6}([0-9a-f]{2})?|rgba?\([^)]+\))$/i;
    const accents: AccentKey[] = [...(Object.keys(ACCENTS) as AccentKey[]), 'custom'];
    const bodies: BodyStyle[] = ['soft', 'glow', 'plain', 'tint', 'custom'];
    const headers: BarStyle[] = ['glass', 'gradient', 'solid', 'custom'];
    const footers: FooterStyle[] = ['glass', 'accent', 'dark', 'custom'];
    let bad = 0;
    let combos = 0;
    for (const dark of [false, true])
      for (const accent of accents)
        for (const bodyStyle of bodies)
          for (const headerStyle of headers)
            for (const footerStyle of footers) {
              combos++;
              const t = buildTheme(dark, accent, { bodyStyle, headerStyle, footerStyle, accentColor: '#FFEE00', bodyColor: '#123456', headerColor: '#0EA5E9', footerColor: '#FFFFFF' });
              const all = [t.bg, t.primary, t.primarySoft, t.card, t.text, ...t.gradient, ...t.heroColors, ...t.glow, t.navBar.fg, t.tabBar.fg, t.tabBar.pill, ...(t.navBar.colors ?? []), ...(t.tabBar.colors ?? [])];
              if (!all.every((c) => color.test(c)) || !hex.test(t.bg) || !hex.test(t.primary)) bad++;
            }
    eq(`all ${combos} theme combinations valid`, bad, 0);
    const light = buildTheme(false, 'custom', { accentColor: '#FFEE00' });
    ok('very light custom accent is darkened for light mode', luminance(light.primary) < luminance('#FFEE00'));
    const dk = buildTheme(true, 'custom', { accentColor: '#050505' });
    ok('very dark custom accent is lifted for dark mode', luminance(dk.primary) > luminance('#050505'));
    eq('white footer gets dark icons', buildTheme(false, 'teal', { footerStyle: 'custom', footerColor: '#FFFFFF' }).tabBar.fg, '#0B1020');
    eq('body tint stays light in light mode', luminance(buildTheme(false, 'teal', { bodyStyle: 'custom', bodyColor: '#000080' }).bg) >= 0.4, true);
    eq('body tint stays dark in dark mode', luminance(buildTheme(true, 'teal', { bodyStyle: 'custom', bodyColor: '#FFFF00', bodyStrength: 'strong' }).bg) <= 0.06, true);
    {
      let worst = 0;
      let checked = 0;
      for (const dark of [false, true])
        for (const bodyStrength of ['light', 'medium', 'strong'] as const)
          for (const bodyColor of ['#000080', '#FFFF00', '#E11D48', '#000000', '#FFFFFF', '#14B8A6']) {
            const bg = buildTheme(dark, 'teal', { bodyStyle: 'custom', bodyColor, bodyStrength }).bg;
            const text = buildTheme(dark, 'teal').text;
            const [a, b] = [luminance(bg), luminance(text)].sort((x, y) => y - x);
            worst = Math.max(worst, 1 / ((a + 0.05) / (b + 0.05)));
            checked++;
          }
      ok(`text stays readable on all ${checked} body colour / strength combos (contrast ≥ 7)`, 1 / worst >= 7);
      const st = (k: 'light' | 'medium' | 'strong') => luminance(buildTheme(false, 'teal', { bodyStyle: 'custom', bodyColor: '#E11D48', bodyStrength: k }).bg);
      ok('stronger = more colour (light > medium > strong lightness)', st('light') > st('medium') && st('medium') > st('strong'));
    }
    eq('glow levels', [buildTheme(false, 'teal', { bodyStyle: 'plain' }).glowLevel, buildTheme(false, 'teal', { bodyStyle: 'soft' }).glowLevel, buildTheme(false, 'teal', { bodyStyle: 'glow' }).glowLevel], [0, 1, 3]);
    eq('mix halfway', mix('#000000', '#FFFFFF', 0.5), '#808080');
  }

  section('SMS import notifications');
  {
    const emptyResult = emptyRes;
    useSettings.setState({ smsNotify: true, currency: 'INR' });
    const one = { ...emptyResult(), added: 1, addedTxns: [{ id: 't1', amount: 390, type: 'expense', merchant: 'Swiggy' }] };
    ok('notifies one import', await notifySmsImport(one));
    const first = sent.at(-1).content;
    ok('title has amount and merchant', /Spent .*390.* · Swiggy/.test(first.title));
    eq('tap opens that entry', first.data.url, '/transaction/t1');
    const many = { ...emptyResult(), added: 5, pending: 2, addedTxns: [1, 2, 3, 4, 5].map((n) => ({ amount: n * 100, type: n === 2 ? 'income' : 'expense' })) };
    await notifySmsImport(many);
    const m = sent.at(-1).content;
    eq('summary title', m.title, '5 transactions added from SMS');
    eq('…tap opens Activity', m.data.url, '/transactions');
    ok('summary lists 3 + more + review', m.body.split('\n').length === 5 && m.body.includes('+2 more') && m.body.includes('Credited') && m.body.includes('2 more waiting for review'));
    await notifySmsImport({ ...emptyResult(), pending: 1 });
    eq('review only', sent.at(-1).content.title, 'Bank SMS waiting for review');
    eq('…tap opens the SMS review screen', sent.at(-1).content.data.url, '/sms');
    const before = sent.length;
    eq('nothing new → no notification', await notifySmsImport(emptyResult()), false);
    useSettings.setState({ smsNotify: false });
    eq('setting off → no notification', await notifySmsImport(one), false);
    useSettings.setState({ smsNotify: true });
    setPermission({ granted: false, canAskAgain: false });
    eq('no permission → falls back (false)', await notifySmsImport(one), false);
    setPermission({ granted: true, canAskAgain: true });
    eq('nothing sent in those cases', sent.length, before);
  }

  section('SMS vs manual entry: no duplicates');
  {
    const db = await freshDb();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: true, currency: 'INR' });
    const D = new Date('2026-12-21T10:00:00+05:30').getTime();
    const H = 60 * 60 * 1000;
    const tea = { id: 's1', address: 'JX-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee We chai for Rs. 20.00 on 2026-12-21, ref 535612345678. If not done, SMS BLOCKUPI to 9444394443.-IOB', date: D };
    const count = async () => (await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM transactions'))!.n;

    const manual = await saveTxn(db, { type: 'expense', amount: 20, date: D - 2 * H, payment_mode: 'upi', note: 'tea' });
    let r = await processSmsBatch(db, [tea]);
    eq('SMS after manual entry → matched, not added', [r.matched, r.added, await count()], [1, 0, 1]);
    const linked = await getTxn(db, manual);
    ok('manual entry now linked to the SMS', !!linked?.sms_hash);
    ok('empty fields filled from SMS (account, merchant)', !!linked?.account_id && /chai/i.test(linked?.merchant ?? ''));
    eq('manual note kept', linked?.note, 'tea');
    eq('SMS row points to the manual entry', (await db.getFirstAsync<{ txn_id: string }>("SELECT txn_id FROM sms_messages WHERE status = 'imported'"))?.txn_id, manual);

    r = await processSmsBatch(db, [tea]);
    eq('same SMS again → duplicate, nothing added', [r.duplicates, await count()], [1, 1]);

    r = await processSmsBatch(db, [{ ...tea, id: 's2', body: tea.body.replace('535612345678', '535699999999'), date: D + 3 * H }]);
    eq('second tea of same amount (no free manual entry) → added', [r.added, r.matched, await count()], [1, 0, 2]);

    await saveTxn(db, { type: 'expense', amount: 250, date: D, payment_mode: 'cash' });
    const zomato = { id: 's3', address: 'AD-HDFCBK-S', body: 'Sent Rs.250.00 From HDFC Bank A/C *4321 To ZOMATO On 21/12/26 Ref 435678901234 Not You? Call 18002586161/SMS BLOCK UPI to 7308080808', date: D };
    r = await processSmsBatch(db, [zomato]);
    eq('cash entry is never matched to a bank SMS', [r.added, r.matched], [1, 0]);

    await saveTxn(db, { type: 'expense', amount: 120, date: D - 5 * 24 * H, payment_mode: 'upi' });
    r = await processSmsBatch(db, [{ id: 's4', address: 'VM-SBIUPI-S', body: 'Dear UPI user A/C X9876 debited by 120.0 on date 22Dec26 trf to RAJU TEA STALL Refno 435512345678. If not u? call 1800111109. -SBI', date: D }]);
    eq('entry 5 days away is not matched', [r.added, r.matched], [1, 0]);

    const a1 = await saveTxn(db, { type: 'expense', amount: 1499, date: D - H, merchant: 'Amazon', payment_mode: 'card' });
    await saveTxn(db, { type: 'expense', amount: 1499, date: D + H, merchant: 'Shoes', payment_mode: 'card' });
    const amazon = { id: 's5', address: 'AX-ICICIT-S', body: 'INR 1,499.00 spent using ICICI Bank Card XX5566 on 20-Dec-26 on AMAZON PAY. Avl Limit: INR 48,501.00. If not you, call 1800 2662.', date: D };
    const before = await count();
    r = await processSmsBatch(db, [amazon]);
    eq('two possible entries → Review, not added', [r.pending, r.added, r.matched, await count()], [1, 0, 0, before]);
    let pend = await listSms(db, ['pending']);
    eq('pending SMS lists both choices', (JSON.parse(pend[0].parsed!) as SmsDraft).dupOf?.length, 2);
    const all = await acceptAllPending(db, pend);
    eq('"Add all" leaves possible duplicates for the user', [all.added, all.skipped, await count()], [0, 1, before]);
    await linkPendingSms(db, pend[0], a1);
    eq('user picks one → linked, nothing added', [await count(), (await getTxn(db, a1))?.sms_hash, (await listSms(db, ['pending'])).length], [before, pend[0].id, 0]);
    await assertRejects('cannot link an entry twice', () => linkPendingSms(db, { ...pend[0], id: 'other' }, a1));

    useSettings.setState({ smsAutoImport: false });
    const credit = { id: 's6', address: 'JK-IOBCHN-S', body: 'Rs.390.00 Credited to SB-xxx0327 AcBal:1111.00 CLRBal: 1122.80 [NEFT-UTIB-AXISCN1575357793-SWIGGY LIM-/CUST/ SWI ] ERAL on 22-12-2026 21:31:56.IOB.', date: D };
    r = await processSmsBatch(db, [credit]);
    eq('review mode: SMS waits', r.pending, 1);
    const inc = await saveTxn(db, { type: 'income', amount: 390, date: D + H, note: 'refund' });
    pend = await listSms(db, ['pending']);
    const acc = await acceptPendingSms(db, pend[0]);
    eq('accepting after a manual entry links instead of adding', [acc.linked, acc.id], [true, inc]);
    useSettings.setState({ smsAutoImport: true });

    const twins = await findSmsTwins(db, { type: 'expense', amount: 20, date: D });
    eq('new manual ₹20 → warns about the 2 SMS entries', twins.length, 2);
    eq('no warning for another amount', (await findSmsTwins(db, { type: 'expense', amount: 21, date: D })).length, 0);

    await notifySmsImport({ ...emptyRes(), matched: 1, matchedTxns: [{ amount: 20, type: 'expense', merchant: 'We chai' }] });
    ok('notification says it matched', /^Matched your entry: Spent .*20.* · We chai/.test(sent.at(-1).content.title));
  
    // The usual case: no bank account set up yet, so a manual UPI entry is saved on the default Cash account.
    const cashAcc = (await listAccounts(db)).find((x) => x.type === 'cash')!;
    const cashBefore = cashAcc.balance;
    const petrol = await saveTxn(db, { type: 'expense', amount: 500, account_id: cashAcc.id, date: D + 5 * H, payment_mode: 'upi', merchant: 'Petrol' });
    const n0 = await count();
    r = await processSmsBatch(db, [{ id: 's7', address: 'JX-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee HP PETROL for Rs. 500.00 on 2026-12-21, ref 535600000007. If not done, SMS BLOCKUPI to 9444394443.-IOB', date: D + 6 * H }]);
    eq('late SMS for a UPI entry left on Cash → matched, no duplicate', [r.matched, r.added, await count()], [1, 0, n0]);
    const moved = await getTxn(db, petrol);
    ok('…entry moved to the bank account from the SMS', !!moved?.account_id && moved.account_id !== cashAcc.id);
    eq('…cash balance not reduced by a UPI spend', (await listAccounts(db)).find((x) => x.id === cashAcc.id)!.balance, cashBefore);
    eq('…merchant you typed is kept', moved?.merchant, 'Petrol');

    const cashTea = await saveTxn(db, { type: 'expense', amount: 30, account_id: cashAcc.id, date: D + 7 * H, payment_mode: 'cash' });
    r = await processSmsBatch(db, [{ id: 's8', address: 'JX-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee X for Rs. 30.00 on 2026-12-21, ref 535600000008. If not done, SMS BLOCKUPI to 9444394443.-IOB', date: D + 7 * H }]);
    eq('real cash spend (mode Cash) is still never matched', [r.matched, r.added, (await getTxn(db, cashTea))?.sms_hash ?? null], [0, 1, null]);
  }

  section('money maths: totals, balances, reports');
  {
    const db = await freshDb();
    const cats = await listCategories(db);
    const cat = (n: string) => cats.find((c) => c.name === n)!.id;
    const cash = (await listAccounts(db))[0].id;
    const bank = await saveAccount(db, { name: 'IOB Savings', type: 'bank', opening_balance: 10000 });
    const card = await saveAccount(db, { name: 'HDFC Card', type: 'card', opening_balance: 0 });
    const at = (s: string) => dayjs(s).valueOf();
    const nov = { from: at('2026-11-01 00:00'), to: at('2026-12-01 00:00') };
    // November
    await saveTxn(db, { type: 'income', amount: 50000, category_id: cat('Monthly Salary'), account_id: bank, date: at('2026-11-01 09:00') });
    await saveTxn(db, { type: 'expense', amount: 1234.5, category_id: cat('Petrol'), account_id: bank, date: at('2026-11-05 10:00') });
    await saveTxn(db, { type: 'expense', amount: 500, category_id: cat('Fuel'), account_id: cash, date: at('2026-11-06 10:00') });
    await saveTxn(db, { type: 'expense', amount: 0.1, category_id: cat('Tea & Snacks'), account_id: cash, date: at('2026-11-07 10:00') });
    await saveTxn(db, { type: 'expense', amount: 0.2, category_id: cat('Tea & Coffee'), account_id: cash, date: at('2026-11-07 11:00') });
    await saveTxn(db, { type: 'transfer', amount: 2000, account_id: bank, to_account_id: cash, date: at('2026-11-08 10:00') });
    await saveTxn(db, { type: 'expense', amount: 99.99, category_id: cat('Shopping'), account_id: card, date: at('2026-11-09 10:00') });
    await saveTxn(db, { type: 'expense', amount: 10, category_id: cat('Snacks'), account_id: cash, date: at('2026-11-01 00:00') }); // first ms of Nov: in
    // outside November
    await saveTxn(db, { type: 'expense', amount: 300, category_id: cat('Groceries'), account_id: bank, date: at('2026-10-31 23:59') });
    await saveTxn(db, { type: 'expense', amount: 700, category_id: cat('Groceries'), account_id: bank, date: at('2026-12-01 00:00') }); // first ms of Dec: out

    const s = await summary(db, nov.from, nov.to);
    eq('Nov income', s.income, 50000);
    eq('Nov expense = 1234.5 + 500 + 0.1 + 0.2 + 99.99 + 10 (transfer not counted)', roundMoney(s.expense), 1844.79);
    eq('Nov saved (income − expense)', roundMoney(s.income - s.expense), 48155.21);
    eq('Nov count (incl. transfer)', s.count, 8);
    eq('month edges: 1 Nov 00:00 in, 1 Dec 00:00 out', (await listTxns(db, { ...nov, type: 'expense' })).length, 6);

    const accs = await listAccounts(db);
    const bal = (id: string) => roundMoney(accs.find((a) => a.id === id)!.balance);
    eq('bank = 10000 + 50000 − 1234.5 − 2000 − 300 − 700', bal(bank), 55765.5);
    eq('cash = −500 − 0.1 − 0.2 + 2000 − 10', bal(cash), 1489.7);
    eq('card = −99.99', bal(card), -99.99);
    eq('total balance = opening + all income − all expense (transfer changes nothing)', roundMoney(accs.reduce((n, a) => n + a.balance, 0)), roundMoney(10000 + 50000 - 1844.79 - 300 - 700));

    const ct = await categoryTotals(db, nov.from, nov.to);
    const byName = Object.fromEntries(ct.map((c) => [c.name, roundMoney(c.total)]));
    eq('report: Fuel includes Petrol (sub-category)', byName.Fuel, 1734.5);
    eq('report: Tea & Snacks includes Tea & Coffee + Snacks', byName['Tea & Snacks'], 10.3);
    ok('report: no separate Petrol / Snacks slices', !('Petrol' in byName) && !('Snacks' in byName));
    eq('report slices add up to the expense total', roundMoney(ct.reduce((n, c) => n + c.total, 0)), 1844.79);
    eq('income report rolls up too', (await categoryTotals(db, nov.from, nov.to, 'income')).map((c) => [c.name, c.total]), [['Salary', 50000]]);
    eq('Activity filter "Fuel" shows Fuel + Petrol', (await listTxns(db, { ...nov, categoryId: cat('Fuel') })).length, 2);
    eq('Activity filter "Petrol" shows only Petrol', (await listTxns(db, { ...nov, categoryId: cat('Petrol') })).length, 1);
    await saveBudget(db, cat('Fuel'), 2000);
    eq('Fuel budget spent = report Fuel', (await listBudgets(db, nov.from, nov.to)).find((b) => b.category_id === cat('Fuel'))?.spent, 1734.5);
    eq('daily totals add up', roundMoney((await dailyTotals(db, nov.from, nov.to)).reduce((n, d) => n + d.expense, 0)), 1844.79);
    eq('monthly totals Oct / Nov / Dec', (await monthlyTotals(db, at('2026-10-01'), at('2027-01-01'))).map((m) => [m.month, roundMoney(m.expense)]), [['2026-10', 300], ['2026-11', 1844.79], ['2026-12', 700]]);
    const rows = await listTxns(db, nov);
    eq('Activity "Net" (row sum) = summary net', roundMoney(rows.reduce((n, r) => n + (r.type === 'income' ? r.amount : r.type === 'expense' ? -r.amount : 0), 0)), 48155.21);

    const odd = await saveTxn(db, { type: 'expense', amount: 120.456, date: at('2026-11-20 10:00') });
    eq('amounts are kept to paise', (await getTxn(db, odd))?.amount, 120.46);
    eq('negative amount from a form is stored positive', (await getTxn(db, await saveTxn(db, { type: 'expense', amount: -50, date: at('2026-11-20 11:00') })))?.amount, 50);
    eq('display: float sums', [formatMoney(0.1 + 0.2), formatMoney(100.00000000000001), formatMoney(-0.0000001), formatMoney(1234567.5)], ['₹0.30', '₹100', '₹0', '₹12,34,567.50']);
    eq('display: compact', [compactMoney(99950), compactMoney(150000), compactMoney(-2500)], ['₹100K', '₹1.5L', '-₹2.5K']);
  }

  section('no duplicate entries: bills, CSV, backup');
  {
    const db = await freshDb();
    const count = async (where = '1=1') => (await db.getFirstAsync<{ n: number }>(`SELECT COUNT(*) n FROM transactions WHERE ${where}`))!.n;
    const start = dayjs().subtract(2, 'month').subtract(1, 'day').valueOf();
    const rid = await saveRecurring(db, { title: 'Netflix', amount: 199, type: 'expense', frequency: 'monthly', next_date: start, auto_add: 1, active: 1 });
    const [a, b] = await Promise.all([processDueRecurring(db), processDueRecurring(db)]);
    eq('bill run twice at once (app open + pull-to-refresh) → added once', [a, b, await count("source = 'recurring'")], [3, 3, 3]);
    eq('running again adds nothing', [await processDueRecurring(db), await count("source = 'recurring'")], [0, 3]);
    await db.runAsync('UPDATE recurring SET next_date = ? WHERE id = ?', [start, rid]); // app closed before the bill moved on
    eq('a run cut short does not add the bills again', [await processDueRecurring(db), await count("source = 'recurring'")], [0, 3]);
    const first = await db.getFirstAsync<{ id: string }>("SELECT id FROM transactions WHERE source = 'recurring' ORDER BY date LIMIT 1");
    await deleteTxn(db, first!.id);
    await db.runAsync('UPDATE recurring SET next_date = ? WHERE id = ?', [start, rid]);
    await processDueRecurring(db);
    eq('a bill entry you deleted does not come back', await count("source = 'recurring'"), 2);

    await saveTxn(db, { type: 'expense', amount: 250, merchant: 'Raju Tea Stall', date: dayjs('2026-11-10 08:15').valueOf() });
    await saveTxn(db, { type: 'income', amount: 1500.5, merchant: 'Refund', date: dayjs('2026-11-11 18:40').valueOf() });
    const own = toCsv(await transactionTable(db));
    const before = await count();
    const r0 = await importTransactionsCsvText(db, own);
    eq('re-importing your own CSV export adds nothing', [r0.added, r0.existing, await count()], [0, before, before]);
    const file = 'Date,Time,Type,Amount,Merchant\n2026-11-12,09:00,expense,40,Tea\n2026-11-12,09:00,expense,40,Tea\n2026-11-13,13:00,expense,180.75,Lunch\n';
    const r1 = await importTransactionsCsvText(db, file);
    eq('new CSV: two identical rows are two spends', [r1.added, await count()], [3, before + 3]);
    const r2 = await importTransactionsCsvText(db, file);
    eq('same CSV again adds nothing', [r2.added, r2.existing, await count()], [0, 3, before + 3]);

    const backup = await exportAll(db);
    const n = await count();
    await importAll(db, backup as never);
    await importAll(db, backup as never);
    eq('restoring the same backup twice keeps the same entries', await count(), n);
  }

  section('font style');
  {
    // fonts.ts require()s the .ttf files; in Node just hand back the path.
    (globalThis as { require?: unknown }).require = (p: string) => p;
    const { FONT_OPTIONS, applyFont, familyFor, toWeight, useFontStore } = await import('../src/theme/fonts.ts');
    const { loaded, control } = await import('./shims/expo-font.mjs');
    eq('weights map to bundled files', ['bold', '300', 500, '650', '900', undefined, 'normal'].map(toWeight), [700, 400, 500, 600, 800, 400, 400]);
    eq('family names', [familyFor('inter', '800'), familyFor('dmsans', 600), familyFor('system', '700')], ['Inter_800ExtraBold', 'DMSans_600SemiBold', undefined]);

    for (const o of FONT_OPTIONS.filter((x) => x.key !== 'system')) {
      ok(`${o.label} loads`, await applyFont(o.key));
      const fams = Object.keys(loaded).filter((k) => k.startsWith(familyFor(o.key, 400)!.split('_')[0] + '_'));
      const files = fams.map((k) => String(loaded[k as keyof typeof loaded]));
      ok(`${o.label}: 5 weights, each family name = its .ttf file`, fams.length === 5 && files.every((p, i) => p.endsWith(`/${fams[i]}.ttf`) && existsSync(`node_modules/${p}`)));
    }
    eq('app now draws with the last one', useFontStore.getState().active, 'outfit');

    control.delayMs = 30;
    const slow = applyFont('poppins');
    control.delayMs = 0;
    await applyFont('nunito');
    await slow;
    eq('fast taps: the last font wins even if an earlier load ends later', useFontStore.getState().active, 'nunito');

    control.fail = true;
    eq('failed load reports false', await applyFont('inter'), false);
    control.fail = false;
    eq('…and keeps the current font', useFontStore.getState().active, 'nunito');
    await applyFont('system');
    eq('system font', useFontStore.getState().active, 'system');
    eq('settings defaults', [useSettings.getState().fontStyle, useSettings.getState().textSize], ['system', 'default']);
  }

  section('money reminders: lend 2k from 10k, get it back, balances stay right');
  {
    const db = await freshDb();
    const cash = (await listAccounts(db))[0].id;
    const bank = await saveAccount(db, { name: 'IOB', type: 'bank', opening_balance: 10000 });
    const bal = async (id: string) => (await listAccounts(db)).find((a) => a.id === id)!.balance;
    const total = async () => roundMoney((await listAccounts(db)).reduce((s, a) => s + a.balance, 0));
    const day = dayjs('2026-12-10T12:00:00').valueOf();
    const p = { from: dayjs('2026-12-01').valueOf(), to: dayjs('2027-01-01').valueOf() };

    eq('start: bank 10,000', await bal(bank), 10000);
    const id = await saveLending(db, { person: 'Ravi', amount: 2000, account_id: bank, note: 'bike repair', lent_on: day, remind_at: day + 7 * 864e5 });
    eq('lend 2,000 → bank 8,000', await bal(bank), 8000);
    eq('…total balance 8,000 (money in hand)', await total(), 8000);
    eq('…to collect 2,000 from 1 person', (await lendingSummary(db, day)).due, 2000);
    const s1 = await summary(db, p.from, p.to);
    eq('…not counted as expense or income', [s1.income, s1.expense], [0, 0]);
    eq('…one Activity row: Lent to Ravi', (await listTxns(db)).map((x) => [x.type, x.merchant, x.amount, x.lending_id]), [['transfer', 'Ravi', 2000, id]]);

    eq('edit amount to 2,500 → bank 7,500 (no second row)', (await saveLending(db, { id, person: 'Ravi', amount: 2500, account_id: bank, lent_on: day, remind_at: null }), await bal(bank)), 7500);
    eq('…still one lent-out row', (await listTxns(db)).length, 1);

    eq('part payment 1,000 → 1,500 still due', await receiveLending(db, id, 1000, bank, day + 864e5), 1500);
    eq('…bank 8,500', await bal(bank), 8500);
    eq('got back more than due → only the due part counted', await receiveLending(db, id, 9999, bank, day + 2 * 864e5), 0);
    eq('…bank back to 10,000', await bal(bank), 10000);
    ok('…marked paid back', !!(await listLendings(db))[0].settled_at);
    eq('…nothing to collect', (await lendingSummary(db)).due, 0);
    const s2 = await summary(db, p.from, p.to);
    eq('…reports still untouched', [s2.income, s2.expense], [0, 0]);
    eq('paying again does nothing', await receiveLending(db, id, 100, bank), 0);
    eq('…bank still 10,000', await bal(bank), 10000);

    await reopenLending(db, id);
    eq('undo paid back → due again, bank 7,500', [(await lendingSummary(db)).due, await bal(bank)], [2500, 7500]);

    // a money-back row deleted from Activity: the reminder follows
    await receiveLending(db, id, 500, cash);
    const backRow = (await listTxns(db)).find((x) => x.lending_id === id && !x.account_id)!;
    eq('got 500 in cash → cash +500', await bal(cash), 500);
    await deleteTxn(db, backRow.id);
    eq('delete that row in Activity → 2,500 due again, cash 0', [(await listLendings(db))[0].returned, await bal(cash)], [0, 0]);

    // SMS: the bank debit alert for the lending links to it instead of adding an expense
    const m = await findSmsMatches(db, { type: 'expense', amount: 2500, date: day + 3600e3, account_id: bank });
    eq('bank debit SMS matches the lent-out row', m.map((x) => x.id), [`lend-${id}`]);
    ok('…link keeps it a lending row', await linkSmsToTxn(db, m[0].id, 'sms-lend-1', { account_id: bank, merchant: 'UPI/RAVI', category_id: null }));
    const linked = (await listTxns(db)).find((x) => x.id === `lend-${id}`)!;
    eq('…merchant and account unchanged', [linked.merchant, linked.account_id, linked.type], ['Ravi', bank, 'transfer']);
    await receiveLending(db, id, 2500, bank, day + 5 * 864e5);
    const credit = await findSmsMatches(db, { type: 'income', amount: 2500, date: day + 5 * 864e5, account_id: bank });
    eq('bank credit SMS matches the money-back row', credit.length, 1);
    ok('…link does not change where the money went', (await linkSmsToTxn(db, credit[0].id, 'sms-lend-2', { account_id: bank }), (await getTxn(db, credit[0].id))!.account_id === null));
    eq('…bank 10,000 after SMS links', await bal(bank), 10000);

    // just a note: balances never touched
    const note = await saveLending(db, { person: 'Kumar', amount: 700, account_id: null, lent_on: day, remind_at: null });
    eq('note-only lending: no row, bank unchanged', [(await listTxns(db)).filter((x) => x.lending_id === note).length, await bal(bank)], [0, 10000]);
    eq('…but to collect 700', (await lendingSummary(db)).due, 700);

    // delete reminder: balances as if it never happened
    const id2 = await saveLending(db, { person: 'Anu', amount: 1200, account_id: bank, lent_on: day, remind_at: null });
    await receiveLending(db, id2, 200, bank);
    await deleteLending(db, id2);
    eq('delete reminder → its rows gone, bank 10,000', [(await listTxns(db)).filter((x) => x.lending_id === id2).length, await bal(bank)], [0, 10000]);

    const backup = await exportAll(db);
    ok('backup includes lendings', Array.isArray((backup.data as Record<string, unknown[]>).lendings) && (backup.data as Record<string, unknown[]>).lendings.length === 2);
    await wipeAll(db);
    eq('delete all transactions also clears reminders', (await listLendings(db)).length, 0);
  }

  section('money back: a friend pays back part of a money reminder (bank SMS)');
  {
    eq('names: "Sasi Kumar" in the UPI credit', personIn('Sasi Kumar', 'from SASI KUMAR-romansasi001-1@okicici(UPI Ref'), true);
    eq('…"Sasi" is not "Sasikala"', personIn('Sasi', 'from SASIKALA-x@okaxis'), false);
    eq('…titles ignored ("Mr. Ravi" ↔ RAVI)', personIn('Mr. Ravi', 'credited from RAVI'), true);
    eq('…every word must be there', personIn('Sasi Kumar', 'from SASI-x@ybl'), false);

    const db = await freshDb();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, currency: '₹', lendSkipped: [] });
    const D1 = dayjs('2026-12-24T15:50:00').valueOf();
    const D2 = dayjs('2026-12-25T15:41:28').valueOf();
    const gave = { id: 'g1', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee SASI KUMAR for Rs. 100.00 on 2026-12-24, ref 672427567690.If not you, report to your bank immediately-IOB.', date: D1 };
    const back80 = { id: 'g2', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.80.00 on 2026-12-25 15:41:28.180  from SASI KUMAR-romansasi001-1@okicici(UPI Ref no 635994968012)- IOB', date: D2 };
    await processSmsBatch(db, [gave]);
    const spent = (await listTxns(db))[0];
    const iob = spent.account_id!;
    const lid = await saveLending(db, { person: 'Sasi Kumar', amount: 100, account_id: iob, lent_on: spent.date, remind_at: D1 + 7 * 864e5, from_txn_id: spent.id });
    const bal = async () => (await listAccounts(db)).find((a) => a.id === iob)!.balance;
    const before = await bal();

    const r = await processSmsBatch(db, [back80]);
    eq('₹80 credit from Sasi Kumar → money back, not income', [r.repaid, r.added, r.repaidTxns[0]?.person, r.repaidTxns[0]?.left], [1, 0, 'Sasi Kumar', 20]);
    const l1 = (await listLendings(db))[0];
    eq('…reminder: got 80, 20 still due, still open', [l1.returned, l1.amount - l1.returned, l1.settled_at], [80, 20, null]);
    eq('…bank balance +80', (await bal()) - before, 80);
    const p = { from: dayjs('2026-12-01').valueOf(), to: dayjs('2027-01-01').valueOf() };
    eq('…reports: no income, no expense', [(await summary(db, p.from, p.to)).income, (await summary(db, p.from, p.to)).expense], [0, 0]);
    const tl = (await lendingRows(db)).filter((x) => x.lending_id === lid);
    eq('…timeline: gave 100 (SMS), got back 80 (SMS) into IOB', tl.map((x) => [x.amount, !!x.sms_hash, x.account_id ? 'out' : 'back', x.to_account_id === iob || x.account_id === iob]), [[100, true, 'out', true], [80, true, 'back', true]]);
    eq('…same SMS again → nothing twice', [(await processSmsBatch(db, [back80])).duplicates, (await lendingRows(db)).length], [1, 2]);
    const msg = smsImportMessage(r, '₹');
    eq('…notification: "Got ₹80 back from Sasi Kumar" → Money reminders', [msg?.title, msg?.body, msg?.url], ['Got ₹80 back from Sasi Kumar', '₹20 still due · counted on Money reminders.', '/lent']);

    const ravi = await processSmsBatch(db, [{ id: 'g3', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.15.00 on 2026-12-25 16:00:00.000  from RAVI K-ravik@ybl(UPI Ref no 635994968013)- IOB', date: D2 + 1000 }]);
    eq('credit from someone else → income', [ravi.added, ravi.repaid], [1, 0]);
    const tooMuch = await processSmsBatch(db, [{ id: 'g4', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.50.00 on 2026-12-25 17:00:00.000  from SASI KUMAR-romansasi001-1@okicici(UPI Ref no 635994968014)- IOB', date: D2 + 2000 }]);
    eq('Sasi sends 50 but only 20 is due → income (may be for something else)', [tooMuch.added, tooMuch.repaid], [1, 0]);
    const rest = await processSmsBatch(db, [{ id: 'g5', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.20.00 on 2026-12-26 10:00:00.000  from SASI KUMAR-romansasi001-1@okicici(UPI Ref no 635994968015)- IOB', date: D2 + 864e5 }]);
    eq('last ₹20 → paid back in full', [rest.repaid, rest.repaidTxns[0]?.left, !!(await listLendings(db))[0].settled_at], [1, 0, true]);
    eq('…notification says so', smsImportMessage(rest, '₹')?.body, 'Sasi Kumar paid back in full 🎉');

    // an income added before the reminder existed (old data): suggested, then linked by hand
    const db2 = await freshDb();
    const T0 = dayjs('2026-12-20T10:00:00').valueOf();
    await processSmsBatch(db2, [{ id: 'm1', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.300.00 on 2026-12-22 09:00:00.000  from MAL RAJ-malraj@okaxis(UPI Ref no 635994968016)- IOB', date: T0 + 2 * 864e5 }]);
    const inc = (await listTxns(db2))[0];
    eq('old credit was added as income', inc.type, 'income');
    const mal = await saveLending(db2, { person: 'Mal raj', amount: 700, account_id: inc.account_id, lent_on: T0, remind_at: null });
    let c = await repaymentCandidates(db2);
    eq('…suggested as money back for Mal raj', c.map((x) => [x.lending_id, x.txn.id]), [[mal, inc.id]]);
    eq('…"Not this" hides it', (await repaymentCandidates(db2, [`${mal}:${inc.id}`])).length, 0);
    const res = await receiveLendingTxn(db2, mal, inc.amount, inc.account_id, inc.date, { fromTxnId: inc.id });
    eq('…linked: 400 still due, income gone', [res.left, !!(await getTxn(db2, inc.id))], [400, false]);
    const back = (await lendingRows(db2)).find((x) => x.to_account_id);
    eq('…money-back row keeps date, account and the SMS', [back?.date, back?.to_account_id, !!back?.sms_hash, back?.source], [inc.date, inc.account_id, true, 'sms']);
    c = await repaymentCandidates(db2);
    eq('…no more suggestion', c.length, 0);
    eq('…its SMS read again → nothing twice', (await processSmsBatch(db2, [{ id: 'm1', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.300.00 on 2026-12-22 09:00:00.000  from MAL RAJ-malraj@okaxis(UPI Ref no 635994968016)- IOB', date: T0 + 2 * 864e5 }])).duplicates, 1);
    // an income cannot be counted twice
    eq('…linking the same income again does nothing', (await receiveLendingTxn(db2, mal, 300, null, Date.now(), { fromTxnId: inc.id })).left, 400);
  }

  section('money back read before the reminder was made (26 Dec bug: 100 sent, 80 back, still showed 100)');
  {
    eq('names: "Sasikumar" ↔ "SASI KUMAR"', personIn('Sasikumar', 'from SASI KUMAR-romansasi001-1@okicici(UPI Ref'), true);
    eq('…"Sasi Kumar" ↔ "SASIKUMAR"', personIn('Sasi Kumar', 'from SASIKUMAR-x@ybl'), true);
    eq('…"Arun" is not in "KARUNAKARAN"', personIn('Arun', 'from KARUNAKARAN-k@ybl'), false);
    eq('…"Sasikala" is not "SASI KUMAR"', personIn('Sasikala', 'from SASI KUMAR-x@ybl'), false);

    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, currency: '₹', lendSkipped: [] });
    const D1 = dayjs('2026-12-24T15:50:00').valueOf();
    const D2 = dayjs('2026-12-25T15:41:28').valueOf();
    const gave = { id: 'n1', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee SASI KUMAR for Rs. 100.00 on 2026-12-24, ref 672427567690.If not you, report to your bank immediately-IOB.', date: D1 };
    const back80 = { id: 'n2', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.80.00 on 2026-12-25 15:41:28.180  from SASI KUMAR-romansasi001-1@okicici(UPI Ref no 635994968012)- IOB', date: D2 };

    // reset / new install: one sync reads both SMS, then "Move to Money reminders" on the ₹100 expense
    const db = await freshDb();
    const first = await processSmsBatch(db, [gave, back80]);
    eq('one sync, no reminder yet: ₹100 expense + ₹80 income', [first.added, first.repaid], [2, 0]);
    const spent = (await listTxns(db)).find((x) => x.type === 'expense')!;
    const iob = spent.account_id!;
    const bal = async () => (await listAccounts(db)).find((a) => a.id === iob)!.balance;
    const before = await bal();
    const lid = await saveLending(db, { person: spent.merchant!, amount: 100, account_id: iob, lent_on: spent.date, remind_at: null, from_txn_id: spent.id });
    const auto = await applyBankRepayments(db);
    eq('reminder made from the ₹100 → the ₹80 credit is counted, 20 still due', auto.map((x) => [x.lendingId, x.amount, x.left]), [[lid, 80, 20]]);
    const l = (await listLendings(db))[0];
    eq('…reminder: got 80 of 100', [l.returned, l.amount - l.returned, l.settled_at], [80, 20, null]);
    eq('…timeline: gave 100 on 24 Dec, got back 80 on 25 Dec, both bank SMS', (await lendingRows(db)).map((x) => [x.amount, x.date, !!x.sms_hash]), [[100, D1, true], [80, D2, true]]);
    eq('…the ₹80 is no longer income, balance unchanged', [(await listTxns(db)).filter((x) => x.type === 'income').length, await bal()], [0, before]);
    eq('…the credit SMS now opens the money back', (await db.getFirstAsync<{ txn_id: string }>("SELECT txn_id FROM sms_messages WHERE body LIKE '%Rs.80.00%'"))?.txn_id, auto[0].id);
    eq('…next sync: nothing twice', [(await processSmsBatch(db, [gave, back80])).repaid, (await lendingRows(db)).length], [0, 2]);

    // reminder typed on Money reminders days later ("Given on" = that day): the ₹100 SMS entry is found by name
    const db2 = await freshDb();
    await processSmsBatch(db2, [gave, back80]);
    const D3 = dayjs('2026-12-28T11:00:00').valueOf();
    const twins = await findLendTwins(db2, { person: 'Sasi', amount: 100, date: D3 });
    eq('reminder typed 4 days later: the ₹100 bank SMS to Sasi Kumar is offered', twins.map((x) => [x.amount, x.date, x.merchant]), [[100, D1, 'Sasi Kumar']]);
    eq('…another amount: nothing', (await findLendTwins(db2, { person: 'Sasi', amount: 150, date: D3 })).length, 0);
    eq('…someone else, days away: nothing', (await findLendTwins(db2, { person: 'Ravi', amount: 100, date: D3 })).length, 0);
    eq('…Cash left picked: the SMS naming Sasi is still offered', (await findLendTwins(db2, { person: 'Sasi Kumar', amount: 100, date: D1, namedOnly: true })).length, 1);
    eq('…Cash picked, someone else: not offered (even on the same day)', (await findLendTwins(db2, { person: 'Ravi', amount: 100, date: D1, namedOnly: true })).length, 0);
    await saveLending(db2, { person: 'Sasi', amount: 100, account_id: twins[0].account_id, lent_on: twins[0].date, remind_at: null, from_txn_id: twins[0].id });
    const sync = await processSmsBatch(db2, []);
    eq('…"Use that entry", next sync counts the ₹80', [sync.repaid, sync.repaidTxns[0]?.left, (await listLendings(db2))[0].returned], [1, 20, 80]);
    eq('…notification: "Got ₹80 back from Sasi"', smsImportMessage(sync, '₹')?.title, 'Got ₹80 back from Sasi');
    eq('…the ₹100 left the account once', (await listTxns(db2)).filter((x) => x.amount === 100).map((x) => x.type), ['transfer']);

    // "Not this", hand-typed incomes, the timeline undo
    const db3 = await freshDb();
    await processSmsBatch(db3, [gave, back80]);
    const smsInc = (await listTxns(db3)).find((x) => x.type === 'income')!;
    const acc3 = smsInc.account_id!;
    const hand = await saveTxn(db3, { type: 'income', amount: 10, account_id: acc3, date: D2 + 60e3, merchant: 'Sasi Kumar' });
    const l3 = await saveLending(db3, { person: 'Sasi Kumar', amount: 100, account_id: null, lent_on: D1, remind_at: null });
    useSettings.setState({ lendSkipped: [`${l3}:${smsInc.id}`] });
    eq('said "Not this" before → not counted', (await applyBankRepayments(db3)).length, 0);
    useSettings.setState({ lendSkipped: [] });
    const a3 = await applyBankRepayments(db3);
    eq('bank-SMS credit counted; a hand-typed income stays a suggestion', [a3.map((x) => x.amount), (await repaymentCandidates(db3)).map((c) => c.txn.id)], [[80], [hand]]);
    const u = await unlinkRepayment(db3, a3[0].id!);
    const inc3 = await getTxn(db3, a3[0].id!);
    eq('timeline "Not this": the ₹80 is income again in IOB, 100 due', [u?.keptId, inc3?.type, inc3?.account_id, inc3?.lending_id, (await listLendings(db3))[0].returned], [a3[0].id, 'income', acc3, null, 0]);
    useSettings.setState({ lendSkipped: [`${l3}:${u!.keptId}`] });
    eq('…not matched to it again on the next sync', (await processSmsBatch(db3, [])).repaid, 0);
    eq('…an entry that is not money back: nothing', await unlinkRepayment(db3, hand), null);

    // review mode: accepting the credit counts it on the reminder
    const db4 = await freshDb();
    useSettings.setState({ smsAutoImport: false, lendSkipped: [] });
    await saveLending(db4, { person: 'Sasi Kumar', amount: 100, account_id: null, lent_on: D1, remind_at: null });
    const r4 = await processSmsBatch(db4, [back80]);
    eq('review mode: the ₹80 credit waits', [r4.pending, r4.repaid], [1, 0]);
    const acc4 = await acceptPendingSms(db4, (await listSms(db4, ['pending']))[0]);
    eq('…"Add" → money back, 20 due, no income', [acc4.repaid?.amount, acc4.repaid?.left, (await listTxns(db4)).filter((x) => x.type === 'income').length], [80, 20, 0]);
    eq('…its SMS is linked to the money back', (await listSms(db4, ['imported']))[0]?.txn_id, acc4.id);
    useSettings.setState({ smsAutoImport: true });
  }

  section('bills & receipts (attachments)');
  {
    const db = await freshDb();
    const acc = await saveAccount(db, { name: 'IOB', type: 'bank' });
    const food = (await listCategories(db, 'expense'))[0].id;
    const t1 = await saveTxn(db, { type: 'expense', amount: 250, account_id: acc, category_id: food, merchant: 'Zomato', date: dayjs('2026-12-20').valueOf() });
    const t2 = await saveTxn(db, { type: 'income', amount: 900, account_id: acc, date: dayjs('2026-12-22').valueOf() });
    const att = (id: string, txn: string, kind: 'image' | 'pdf' | 'csv' | 'file', name: string) =>
      addAttachment(db, { id, txn_id: txn, name, mime: null, kind, size: 1000, path: `${id}.x`, created_at: Number(id.slice(1)) });
    await att('a1', t1, 'image', 'bill.jpg');
    await att('a2', t1, 'pdf', 'invoice.pdf');
    await att('a3', t2, 'csv', 'salary.csv');
    eq('entry lists its files', (await listAttachments(db, t1)).map((a) => a.name), ['bill.jpg', 'invoice.pdf']);
    const all = await listAllAttachments(db);
    eq('Bills & receipts: all files with their entry, newest entry first', all.map((a) => [a.name, a.type, a.amount, a.merchant]), [
      ['salary.csv', 'income', 900, null],
      ['bill.jpg', 'expense', 250, 'Zomato'],
      ['invoice.pdf', 'expense', 250, 'Zomato'],
    ]);
    eq('Activity rows know how many files', (await listTxns(db)).map((x) => [x.amount, x.files]), [[900, 1], [250, 2]]);
    eq('delete one file → its name back (file is removed by the caller)', [await deleteAttachment(db, 'a2'), (await listAttachments(db, t1)).length], ['a2.x', 1]);
    await deleteTxn(db, t2);
    eq('delete the entry → its files go', (await listAllAttachments(db)).map((a) => a.id), ['a1']);
    // an income that becomes money back keeps its bill
    const lid = await saveLending(db, { person: 'Ravi', amount: 500, account_id: acc, lent_on: dayjs('2026-12-01').valueOf(), remind_at: null });
    const inc = await saveTxn(db, { type: 'income', amount: 200, account_id: acc, date: dayjs('2026-12-23').valueOf(), merchant: 'Ravi' });
    await att('a4', inc, 'image', 'gpay.jpg');
    const back = await receiveLendingTxn(db, lid, 200, acc, Date.now(), { fromTxnId: inc });
    eq('…income moved onto a money reminder: the file follows', (await listAttachments(db, back.txnId!)).map((a) => a.id), ['a4']);
    // an expense moved to Money reminders keeps its bill
    const lent = await saveTxn(db, { type: 'expense', amount: 300, account_id: acc, category_id: food, date: dayjs('2026-12-24').valueOf() });
    await att('a5', lent, 'pdf', 'upi.pdf');
    const lid2 = await saveLending(db, { person: 'Kumar', amount: 300, account_id: acc, lent_on: dayjs('2026-12-24').valueOf(), remind_at: null, from_txn_id: lent });
    eq('…expense moved to Money reminders: the file follows', (await listAttachments(db, `lend-${lid2}`)).map((a) => a.id), ['a5']);
    await db.runAsync("INSERT INTO attachments (id, txn_id, name, mime, kind, size, path, created_at) VALUES ('orphan', 'gone', 'x.jpg', NULL, 'image', 1, 'orphan.jpg', 1)");
    const keep = await pruneAttachments(db);
    eq('sweep: rows without an entry go, the rest are kept', [...keep].sort(), ['a1.x', 'a4.x', 'a5.x']);
    await wipeAll(db);
    eq('delete all transactions also clears files', (await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM attachments'))?.n, 0);
  }

  section('other banks: a USD card spend waits in Review for the rupee amount');
  {
    const db = await freshDb();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, lendSkipped: [] });
    const r = await processSmsBatch(db, [
      { id: 'u1', address: 'JM-ICICIT-S', body: 'USD 12.50 spent using ICICI Bank Card XX7004 on 03-Dec-26 on SAMPLE APP. Avl Limit: INR 95,899.53.', date: dayjs('2026-12-03T10:00').valueOf() },
      { id: 'u2', address: 'JD-KOTAKB-S', body: 'Sent Rs.75.00 from Kotak Bank AC X4410 to teashop@ybl on 20-12-26.UPI Ref 600011112222.', date: dayjs('2026-12-20T10:00').valueOf() },
    ]);
    eq('USD spend → Review, the rupee one is added', [r.pending, r.added], [1, 1]);
    const p = (await listSms(db, ['pending']))[0];
    const d = JSON.parse(p.parsed ?? '{}') as SmsDraft;
    eq('…note asks for the ₹ amount', [d.currency, d.note], ['USD', 'USD 12.5 · change to the ₹ amount']);
    eq('…"Add all" leaves it for the user', (await acceptAllPending(db, [p])).skipped, 1);
  }

  section('money reminders keep the balance equal to the bank (27 Dec)');
  {
    // the bank: 1000, gave Sasi 100 by UPI, got 80 back → 980
    const T1 = dayjs('2026-12-26T15:00').valueOf();
    const T2 = dayjs('2026-12-26T18:00').valueOf();
    const debit = { id: 'bd', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee SASI KUMAR for Rs. 100.00 on 2026-12-26, ref 672427567690.If not you, report to your bank immediately-IOB.', date: T1 };
    const credit = { id: 'bc', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.80.00 on 2026-12-26 18:00:00.000  from SASI KUMAR-romansasi001-1@okicici(UPI Ref no 635994968012)- IOB', date: T2 };
    const creditNoName = { id: 'bn', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.80.00 on 2026-12-26 18:00:00.000 by UPI ref no 635994968013 -IOB', date: T2 };
    const setup = async () => {
      const db = await freshDb();
      useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, lendSkipped: [] });
      const iob = await saveAccount(db, { name: 'IOB', type: 'bank', last4: '27', opening_balance: 1000 });
      const cash = await saveAccount(db, { name: 'Cash', type: 'cash', opening_balance: 500 });
      const bal = async () => Object.fromEntries((await listAccounts(db)).map((a) => [a.name, a.balance]));
      return { db, iob, cash, bal };
    };
    const fromSms = async (db: DB, iob: string) => {
      await processSmsBatch(db, [debit]);
      const spent = (await listTxns(db))[0];
      return saveLending(db, { person: 'Sasi Kumar', amount: 100, account_id: iob, lent_on: spent.date, remind_at: null, from_txn_id: spent.id });
    };

    let s = await setup();
    let lid = await fromSms(s.db, s.iob);
    await processSmsBatch(s.db, [creditNoName]);
    const tw = await findBackTwins(s.db, (await listLendings(s.db))[0], 80);
    eq('"Got it back ₹80" after a credit SMS with no name: that income is offered', tw.map((x) => [x.amount, x.sms_hash != null]), [[80, true]]);
    await receiveLendingTxn(s.db, lid, 80, tw[0].account_id, tw[0].date, { fromTxnId: tw[0].id });
    eq('…"Use that entry": IOB 980 (not 1060), 20 due', [(await s.bal()).IOB, (await listLendings(s.db))[0].amount - (await listLendings(s.db))[0].returned], [980, 20]);
    eq('…not offered again', (await findBackTwins(s.db, (await listLendings(s.db))[0], 80)).length, 0);

    s = await setup();
    lid = await fromSms(s.db, s.iob);
    await processSmsBatch(s.db, [credit]);
    eq('reminder from bank SMS, paid back by bank SMS: IOB 980', (await s.bal()).IOB, 980);
    eq('…"Delete reminder" keeps both bank SMS entries', (await deleteLending(s.db, lid)).kept, 2);
    eq('…IOB still 980, as expense 100 + income 80', [(await s.bal()).IOB, (await listTxns(s.db)).map((x) => [x.type, x.amount, x.lending_id ?? null]).sort()], [980, [['expense', 100, null], ['income', 80, null]]]);
    eq('…the SMS stay linked (not read again)', (await processSmsBatch(s.db, [debit, credit])).duplicates, 2);
    const hand = await saveLending(s.db, { person: 'Ravi', amount: 300, account_id: s.cash, lent_on: T1, remind_at: null });
    await receiveLending(s.db, hand, 100, s.cash, T2);
    eq('…a reminder typed by hand is still removed fully', [(await deleteLending(s.db, hand)).kept, (await s.bal()).Cash], [0, 500]);

    s = await setup();
    await saveLending(s.db, { person: 'Sasi Kumar', amount: 100, account_id: s.cash, lent_on: T1 - 60e3, remind_at: null });
    const r1 = await processSmsBatch(s.db, [debit]);
    eq('reminder left on Cash, the UPI debit SMS read later: linked, moved to IOB', [r1.matched, r1.added, (await s.bal()).Cash, (await s.bal()).IOB], [1, 0, 500, 900]);
    eq('…the reminder now says IOB', (await listLendings(s.db))[0].account_id, s.iob);

    s = await setup();
    lid = await fromSms(s.db, s.iob);
    await receiveLending(s.db, lid, 80, s.cash, T2 - 60e3);
    const r2 = await processSmsBatch(s.db, [credit]);
    eq('"Got it back" into Cash, then the bank credit SMS: linked, moved to IOB', [r2.matched, (await s.bal()).Cash, (await s.bal()).IOB], [1, 500, 980]);

    s = await setup();
    lid = await fromSms(s.db, s.iob);
    await saveLending(s.db, { id: lid, person: 'Sasi Kumar', amount: 150, account_id: s.cash, lent_on: T1, remind_at: null });
    const l = (await listLendings(s.db))[0];
    eq('edit a bank-SMS reminder to 150 on Cash: to collect 150, the bank entry stays 100 on IOB', [l.amount, l.account_id, (await s.bal()).IOB, (await s.bal()).Cash], [150, s.iob, 900, 500]);
    await saveLending(s.db, { id: lid, person: 'Sasi Kumar', amount: 150, account_id: null, lent_on: T1, remind_at: null });
    eq('…"Just a note" picked: the bank entry is not removed', (await s.bal()).IOB, 900);
  }

  section('own transfers and card bills match the bank');
  {
    const T = dayjs('2026-12-26T15:00').valueOf();
    const setup = async () => {
      const db = await freshDb();
      useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, lendSkipped: [] });
      const iob = await saveAccount(db, { name: 'IOB', type: 'bank', last4: '27', opening_balance: 1000 });
      const sbi = await saveAccount(db, { name: 'SBI', type: 'bank', last4: '9876', opening_balance: 1000 });
      const card = await saveAccount(db, { name: 'ICICI Card', type: 'card', last4: '5566', opening_balance: 0 });
      const bal = async () => Object.fromEntries((await listAccounts(db)).map((a) => [a.name, a.balance]));
      return { db, iob, sbi, card, bal };
    };
    const out = { id: 'to1', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee PRAVEEN for Rs. 500.00 on 2026-12-26, ref 672427567611.-IOB', date: T + 60e3 };
    // the credit SMS does not name who sent it, so the two are not merged on their own
    const inn = { id: 'to2', address: 'VM-SBIUPI-S', body: 'Dear UPI user A/C X9876 credited by 500.0 on date 26Dec26 Refno 435512345611. -SBI', date: T + 90e3 };

    let s = await setup();
    await saveTxn(s.db, { type: 'transfer', amount: 500, account_id: s.iob, to_account_id: s.sbi, date: T, payment_mode: 'upi' });
    const r = await processSmsBatch(s.db, [out, inn]);
    eq('transfer IOB → SBI typed by hand, then both SMS: both linked, IOB 500 / SBI 1500', [r.matched, r.added, (await s.bal()).IOB, (await s.bal()).SBI], [2, 0, 500, 1500]);

    s = await setup();
    await processSmsBatch(s.db, [out, inn]);
    const tw = await findTransferTwins(s.db, { amount: 500, date: T, from: s.iob, to: s.sbi });
    eq('SMS first, then the transfer typed: both entries offered', [tw.out?.type, tw.in?.type], ['expense', 'income']);
    await smsEntriesToTransfer(s.db, { outId: tw.out?.id, inId: tw.in?.id, from: s.iob, to: s.sbi });
    eq('…"Use those entries": one transfer, IOB 500 / SBI 1500, no expense / income', [(await listTxns(s.db)).map((x) => x.type), (await s.bal()).IOB, (await s.bal()).SBI], [['transfer'], 500, 1500]);
    eq('…both SMS stay linked (re-scan adds nothing)', [(await processSmsBatch(s.db, [out, inn])).duplicates], [2]);

    s = await setup();
    await processSmsBatch(s.db, [
      { id: 'cc1', address: 'AX-ICICIT-S', body: 'INR 300.00 spent using ICICI Bank Card XX5566 on 20-Dec-26 on AMAZON PAY. Avl Limit: INR 48,501.00.', date: T },
      { id: 'cc2', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for Rs. 300.00 on 2026-12-26 towards ICICI Credit Card XX5566 payment, ref 672427567612.-IOB', date: T + 864e5 },
    ]);
    const p = { from: dayjs('2026-12-01').valueOf(), to: dayjs('2027-01-01').valueOf() };
    eq('card spend 300, card bill 300 paid from IOB: card back to 0, IOB 700', [(await s.bal())['ICICI Card'], (await s.bal()).IOB], [0, 700]);
    eq('…reports count the spend once (300, not 600)', (await summary(s.db, p.from, p.to)).expense, 300);
    const receipt = { id: 'issuer', address: 'AD-ICICIT-S', body: 'Payment of Rs 300.00 has been received on your ICICI Bank Credit Card XX5566 through Bharat Bill Payment System.', date: T + 864e5 };
    eq('issuer confirmation matched to bank transfer', (await processSmsBatch(s.db, [receipt])).cardNotices, 1);
    eq('no second payment to review', (await loadCards(s.db, T + 2 * 864e5))[0].receipts.length, 0);
    eq('same issuer SMS is skipped', (await processSmsBatch(s.db, [receipt])).duplicates, 1);
    const cc = await setup();
    const at = (d: string) => dayjs(d).valueOf();
    const ledger = async (d: string) => (await loadCards(cc.db, at(d)))[0];
    const split = async (d: string) => {
      const x = await ledger(d);
      return [x.overdue, x.payable, x.unbilled, x.available];
    };
    await saveCardSettings(cc.db, cc.card, 7, 27, 100000, true);
    await saveTxn(cc.db, { type: 'expense', account_id: cc.card, amount: 20000, date: at('2027-01-07T19:00') });
    await saveTxn(cc.db, { type: 'expense', account_id: cc.card, amount: 6000, date: at('2027-01-08') });
    eq('closing day included', await split('2027-01-07T23:59'), [0, 0, 20000, 80000]);
    eq('new cycle separated', await split('2027-01-08'), [0, 20000, 6000, 74000]);
    const bill = { id: 'bill', address: 'AD-ICICIT-S', body: 'Your ICICI Credit Card XX5566 statement has been generated. Total amount due Rs.20,000. Minimum due Rs.1,000. Due date 27-Jan-2027.', date: at('2027-01-07T21:00') };
    eq('statement SMS detected', (await processSmsBatch(cc.db, [bill])).cardNotices, 1);
    const st = (await ledger('2027-01-09')).statements[0];
    eq('statement total, minimum, due', [st.reported?.amount, st.reported?.minimum, dayjs(st.due).date()], [20000, 1000, 27]);
    await processSmsBatch(cc.db, [{ ...receipt, date: at('2027-01-20'), body: receipt.body.replace('300.00', '15,000.00') }]);
    eq('issuer alone waits for account', (await ledger('2027-01-21')).receipts.length, 1);
    const pay = (amount: number, date: string) => saveTxn(cc.db, { type: 'transfer', amount, account_id: cc.iob, to_account_id: cc.card, date: at(date) });
    await pay(15000, '2027-01-20');
    eq('partial payment on due day', await split('2027-01-27T23:59'), [0, 5000, 6000, 89000]);
    eq('after due day', await split('2027-01-28'), [5000, 0, 6000, 89000]);
    eq('overdue never counted twice', await split('2027-02-08'), [5000, 6000, 0, 89000]);
    await pay(6000, '2027-02-09');
    eq('oldest bill first', await split('2027-02-10'), [0, 5000, 0, 95000]);
    const extra = await pay(7000, '2027-02-11');
    eq('advance credit', (await ledger('2027-02-12')).advance, 2000);
    await deleteTxn(cc.db, extra);
    eq('deleted payment opens the bill again', await split('2027-02-12'), [0, 5000, 0, 95000]);
    await saveTxn(cc.db, { type: 'income', account_id: cc.card, amount: 500, merchant: 'Refund', date: at('2027-02-13') });
    eq('card refund reduces debt', await split('2027-02-14'), [0, 4500, 0, 95500]);
    await pay(5000, '2027-02-15');
    await saveTxn(cc.db, { type: 'expense', account_id: cc.card, amount: 900, date: at('2027-02-16') });
    eq('later spending uses advance first', await split('2027-02-17'), [0, 0, 400, 99600]);
    const restored = await freshDb();
    await importAll(restored, await exportAll(cc.db));
    const afterRestore = (await loadCards(restored, at('2027-02-12')))[0];
    eq('card settings, allocations and statements survive restore', [afterRestore.card.credit_limit, afterRestore.payable, afterRestore.statements[1].reported?.minimum], [100000, 5000, 1000]);
    eq('month end and next month due', dayjs(dueAt(closingAt(at('2028-02-01'), 31), 5)).format('YYYY-MM-DD'), '2028-03-05');
    const s2 = await setup();
    await deleteAccountWith(s2.db, s2.card, { kind: 'deleteTxns' });
    await processSmsBatch(s2.db, [{ id: 'cc3', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for Rs. 300.00 on 2026-12-26 towards ICICI Credit Card XX5566 payment, ref 672427567614.-IOB', date: T }]);
    eq('…no card account tracked: the bill stays an expense', (await listTxns(s2.db)).map((x) => x.type), ['expense']);
  }

  section('bank SMS pays a bill / EMI, own transfers become one transfer');
  {
    const fresh2 = async () => {
      const db = await freshDb();
      useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, lendSkipped: [] });
      return db;
    };
    let db = await fresh2();
    await saveAccount(db, { name: 'ICICI', type: 'bank', last4: '710', opening_balance: 50000 });
    const first = dayjs('2026-01-10T09:00').valueOf();
    await saveBill(db, { kind: 'emi', title: 'Bike loan', amount: 5000, type: 'expense', frequency: 'monthly', first_due: first, tenure_months: 24, paid_count: 11, next_date: emiNextDate(first, 11) });
    await processSmsBatch(db, [{ id: 'n1', address: 'JM-ICICIT-S', body: 'ICICI Bank Acc XX710 debited Rs. 5,000.00 on 10-Dec-26 InfoNACH*EDELWEISS FINANCE LOAN EMI.Avl Bal Rs. 45,000.00.', date: dayjs('2026-12-10T08:00').valueOf() }]);
    let b = (await listRecurring(db))[0];
    eq('EMI NACH debit SMS on the due date: EMI 12 paid, next 10 Jan (no Mark paid tap)', [b.paid_count, dayjs(b.next_date).format('YYYY-MM-DD'), (await listTxns(db)).length], [12, '2027-01-10', 1]);
    eq('…"Mark paid" for January on 12 Dec does not offer the December SMS entry again', (await findBillTwins(db, b, dayjs('2026-12-12T10:00').valueOf())).length, 0);
    eq('…the SMS entry gets the bill category and name', (await listTxns(db))[0].merchant != null, true);

    db = await fresh2();
    const due = dayjs('2026-12-10T09:00').valueOf();
    await saveBill(db, { kind: 'emi', title: 'Bike loan', amount: 5000, type: 'expense', frequency: 'monthly', next_date: due, tenure_months: 12, paid_count: 3, first_due: dayjs('2026-09-10T09:00').valueOf() });
    await processSmsBatch(db, [{ id: 'z1', address: 'AD-HDFCBK-S', body: 'Sent Rs.5000.00 From HDFC Bank A/C *4321 To RAVI KUMAR On 09/12/26 Ref 435678901277', date: due - 864e5 }]);
    eq('…₹5000 to a friend near the EMI date: EMI not marked paid', (await listRecurring(db))[0].paid_count, 3);
    await saveBill(db, { title: 'Netflix', amount: 199, type: 'expense', frequency: 'monthly', next_date: dayjs('2026-12-24T09:00').valueOf() });
    await processSmsBatch(db, [{ id: 'z2', address: 'AD-HDFCBK-S', body: 'Sent Rs.199.00 From HDFC Bank A/C *4321 To NETFLIX On 24/12/26 Ref 435678901278', date: dayjs('2026-12-24T07:00').valueOf() }]);
    eq('…a bill named in the SMS (Netflix) is marked paid', dayjs((await listRecurring(db)).find((x) => x.title === 'Netflix')!.next_date).format('YYYY-MM-DD'), '2027-01-24');

    db = await fresh2();
    await saveAccount(db, { name: 'IOB', type: 'bank', last4: '27', opening_balance: 1000 });
    await saveAccount(db, { name: 'SBI', type: 'bank', last4: '9876', opening_balance: 1000 });
    const T = dayjs('2026-12-26T15:00').valueOf();
    const r = await processSmsBatch(db, [
      { id: 's1', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee PRAVEEN for Rs. 500.00 on 2026-12-26, ref 672427567621.-IOB', date: T },
      { id: 's2', address: 'VM-SBIUPI-S', body: 'Dear UPI user A/C X9876 credited by 500.0 on date 26Dec26 trf from PRAVEEN Refno 435512345621. -SBI', date: T + 40e3 },
    ]);
    const p = { from: dayjs('2026-12-01').valueOf(), to: dayjs('2027-01-01').valueOf() };
    const bal = async () => Object.fromEntries((await listAccounts(db)).map((a) => [a.name, a.balance]));
    eq('own UPI transfer not typed (debit to PRAVEEN, credit from PRAVEEN): one transfer', [(await listTxns(db)).map((x) => x.type), r.added, r.matched], [['transfer'], 1, 0]);
    const note = smsImportMessage(r, '₹');
    eq('…notification: "Moved between your accounts", opens the transfer', [note?.title, note?.url], ['Moved between your accounts ₹500', `/transaction/${(await listTxns(db))[0].id}`]);
    eq('…reports: no spend, no income; IOB 500 / SBI 1500', [(await summary(db, p.from, p.to)).expense, (await summary(db, p.from, p.to)).income, (await bal()).IOB, (await bal()).SBI], [0, 0, 500, 1500]);
    await processSmsBatch(db, [
      { id: 's3', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee RAVI for Rs. 200.00 on 2026-12-26, ref 672427567622.-IOB', date: T + 600e3 },
      { id: 's4', address: 'VM-SBIUPI-S', body: 'Dear UPI user A/C X9876 credited by 200.0 on date 26Dec26 trf from KUMAR Refno 435512345622. -SBI', date: T + 620e3 },
    ]);
    eq('…different people, same amount: not merged', (await listTxns(db)).filter((x) => x.amount === 200).map((x) => x.type).sort(), ['expense', 'income']);

    db = await fresh2();
    const f3 = dayjs('2026-01-10T09:00').valueOf();
    await saveBill(db, { kind: 'emi', title: 'Car loan', amount: 9000, type: 'expense', frequency: 'monthly', first_due: f3, tenure_months: 60, paid_count: 11, next_date: emiNextDate(f3, 11), loan_amount: 400000, interest_rate: 9.5, remind_minute: 630 });
    const bk = await exportAll(db);
    const db2 = await fresh2();
    await importAll(db2, bk);
    const rb = (await listRecurring(db2))[0];
    eq('backup → restore keeps the EMI details', [rb.kind, rb.tenure_months, rb.paid_count, rb.loan_amount, rb.interest_rate, rb.remind_minute], ['emi', 60, 11, 400000, 9.5, 630]);
  }

  section('loop pass 1–2: account delete, restore + re-read, transfer balance order');
  {
    const fresh3 = async () => {
      const db = await freshDb();
      useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, lendSkipped: [] });
      return db;
    };
    const total = async (db: DB) => (await listAccounts(db)).reduce((s, a) => s + a.balance, 0);
    const T = dayjs('2026-12-20T15:00').valueOf();

    let db = await fresh3();
    const oldB = await saveAccount(db, { name: 'Old bank', type: 'bank', opening_balance: 1000 });
    const newB = await saveAccount(db, { name: 'New bank', type: 'bank', opening_balance: 1000 });
    const lid = await saveLending(db, { person: 'Ravi', amount: 300, account_id: oldB, lent_on: T, remind_at: null });
    await deleteAccountWith(db, oldB, { kind: 'move', to: newB });
    const before = await total(db);
    await saveLending(db, { id: lid, person: 'Ravi', amount: 300, account_id: (await listLendings(db))[0].account_id, lent_on: T, remind_at: null });
    eq('account deleted (moved), then its money reminder edited: reminder on New bank, total unchanged', [(await listLendings(db))[0].account_id, await total(db)], [newB, before]);

    db = await fresh3();
    await saveAccount(db, { name: 'IOB', type: 'bank', last4: '27', opening_balance: 1000 });
    await saveAccount(db, { name: 'SBI', type: 'bank', last4: '9876', opening_balance: 1000 });
    const sms = [
      { id: 'x1', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee PRAVEEN for Rs. 500.00 on 2026-12-20, ref 672427567631.-IOB', date: T },
      { id: 'x2', address: 'VM-SBIUPI-S', body: 'Dear UPI user A/C X9876 credited by 500.0 on date 20Dec26 trf from PRAVEEN Refno 435512345631. -SBI', date: T + 40e3 },
      { id: 'x3', address: 'AD-HDFCBK-S', body: 'Sent Rs.99.00 From HDFC Bank A/C *4321 To SPAMSHOP On 20/12/26 Ref 435678901231', date: T + 90e3 },
    ];
    await processSmsBatch(db, sms);
    await deleteTxn(db, (await listTxns(db)).find((x) => x.amount === 99)!.id);
    const want = (await listTxns(db)).map((x) => `${x.type}:${x.amount}`).sort();
    const bk = JSON.parse(JSON.stringify(await exportAll(db)));
    ok('backup keeps the SMS log without the SMS text', Array.isArray(bk.data.sms_messages) && bk.data.sms_messages.length === 3 && bk.data.sms_messages.every((s: { body: string }) => s.body === ''));
    const phone2 = await fresh3();
    await importAll(phone2, bk);
    await processSmsBatch(phone2, sms);
    eq('restore on a new phone + read all SMS again: the deleted ₹99 does not come back', (await listTxns(phone2)).map((x) => `${x.type}:${x.amount}`).sort(), want);

    for (const order of ['credit first', 'debit first']) {
      db = await fresh3();
      await saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: 0 });
      await saveAccount(db, { name: 'SBI', type: 'bank', last4: '9876', opening_balance: 0 });
      const debit = { id: 'd', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXXXXX0327 is debited for Rs.500.00 on 20-12-2026 trf to PRAVEEN. Avl Bal Rs.4,500.00 -IOB', date: order === 'credit first' ? T + 30e3 : T };
      const credit = { id: 'c', address: 'VM-SBIUPI-S', body: 'Dear UPI user A/C X9876 credited by 500.0 on date 20Dec26 trf from PRAVEEN Refno 435512345641. Avl Bal Rs 2,500.00 -SBI', date: order === 'credit first' ? T : T + 30e3 };
      const rr = await processSmsBatch(db, order === 'credit first' ? [credit, debit] : [debit, credit]);
      eq(`…(${order}) notification opens the transfer that is there`, smsImportMessage(rr, '₹')?.url, `/transaction/${(await listTxns(db))[0].id}`);
      const b = Object.fromEntries((await listAccounts(db)).map((a) => [a.name, a.balance]));
      eq(`own transfer, both SMS with balance (${order}): IOB 4500, SBI 2500`, [b.IOB, b.SBI], [4500, 2500]);
    }

    db = await fresh3();
    await saveAccount(db, { name: 'IOB', type: 'bank', last4: '27', opening_balance: 1000 });
    await saveLending(db, { person: 'Ravi Kumar', amount: 100, account_id: null, lent_on: T - 10 * 864e5, remind_at: null });
    await saveLending(db, { person: 'Ravi Kumar', amount: 500, account_id: null, lent_on: T - 2 * 864e5, remind_at: null });
    await processSmsBatch(db, [{ id: 'r', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.400.00 on 2026-12-20 15:00:00.000  from RAVI KUMAR-ravik@okaxis(UPI Ref no 635994968041)- IOB', date: T }]);
    eq('₹400 back from Ravi with 100 and 500 due: counted on the 500 one', (await listLendings(db)).map((l) => `${l.amount}:${l.returned}`).sort(), ['100:0', '500:400']);

    db = await fresh3();
    await processSmsBatch(db, [
      { id: 'a', address: 'AX-ICICIT-S', body: 'INR 300.00 spent using ICICI Bank Card XX5566 on 20-Dec-26 on AMAZON PAY. Avl Limit: INR 48,501.00.', date: T },
      { id: 'b', address: 'ATMSBI', body: 'Dear Customer, transaction number 1234 for Rs.383.00 by SBI Debit Card 4410 done at merchant on 13Sep25 at 21:38:26. Your updated available balance is Rs.4500.', date: T + 1000 },
      { id: 'c', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for Rs. 300.00 on 2026-12-26 towards ICICI Credit Card XX5566 payment, ref 672427567612.-IOB', date: T + 2000 },
    ]);
    eq(
      'accounts made from SMS: credit card = card, debit card = bank (with its balance), card-bill payer = bank',
      (await listAccounts(db)).filter((a) => a.name !== 'Cash').map((a) => `${a.name}=${a.type}:${a.balance}`),
      ['ICICI Bank ••5566=card:0', 'SBI ••4410=bank:4500', 'IOB ••27=bank:-300'],
    );
  }

  section('money back taken off a reminder is not moved onto another one by itself');
  {
    const db = await freshDb();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, lendSkipped: [] });
    await saveAccount(db, { name: 'IOB', type: 'bank', last4: '27', opening_balance: 1000 });
    const T = dayjs('2026-12-10T10:00').valueOf();
    const a = await saveLending(db, { person: 'Gokul Nath', amount: 300, account_id: null, lent_on: T - 5 * 864e5, remind_at: null });
    const b = await saveLending(db, { person: 'Gokul Nath', amount: 500, account_id: null, lent_on: T - 864e5, remind_at: null });
    await processSmsBatch(db, [{ id: 'g1', address: 'JK-IOBCHN-S', body: 'Your a/c no. XXXXX27 is credited by Rs.200.00 on 2026-12-10 10:00:00.000  from GOKUL NATH-gokul@okaxis(UPI Ref no 635994968091)- IOB', date: T }]);
    eq('₹200 back counted on the older reminder', (await listLendings(db)).find((l) => l.id === a)?.returned, 200);
    const { incomeIds } = await deleteLending(db, a);
    // as the Money reminders screen does after Delete
    useSettings.setState({ lendSkipped: incomeIds.map((x) => `*:${x}`) });
    await processSmsBatch(db, []);
    eq('…older reminder deleted: the ₹200 stays income, not moved onto the other one', [(await listLendings(db)).find((l) => l.id === b)?.returned, (await listTxns(db)).map((x) => x.type)], [0, ['income']]);
    eq('…still offered as "Money back?" on the other one', (await repaymentCandidates(db, useSettings.getState().lendSkipped)).map((c) => c.lending_id), [b]);
  }

  section('review mode (auto-add off): accepting an SMS does the same follow-ups');
  {
    const fresh4 = async () => {
      const db = await freshDb();
      useSettings.setState({ smsEnabled: true, smsAutoImport: false, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, lendSkipped: [] });
      return db;
    };
    const acceptAll = async (db: DB) => {
      for (const m of (await listSms(db, ['pending'])).reverse()) await acceptPendingSms(db, m);
    };
    const T = dayjs('2026-12-10T08:00').valueOf();
    let db = await fresh4();
    await saveAccount(db, { name: 'ICICI', type: 'bank', last4: '710', opening_balance: 50000 });
    const first = dayjs('2026-01-10T09:00').valueOf();
    await saveBill(db, { kind: 'emi', title: 'Bike loan', amount: 5000, type: 'expense', frequency: 'monthly', first_due: first, tenure_months: 24, paid_count: 11, next_date: emiNextDate(first, 11) });
    await processSmsBatch(db, [{ id: 'n1', address: 'JM-ICICIT-S', body: 'ICICI Bank Acc XX710 debited Rs. 5,000.00 on 10-Dec-26 InfoNACH*EDELWEISS FINANCE LOAN EMI.Avl Bal Rs. 45,000.00.', date: T }]);
    await acceptAll(db);
    eq('accept the EMI SMS → EMI 12 paid', (await listRecurring(db))[0].paid_count, 12);

    db = await fresh4();
    await saveAccount(db, { name: 'IOB', type: 'bank', last4: '27', opening_balance: 1000 });
    await saveAccount(db, { name: 'SBI', type: 'bank', last4: '9876', opening_balance: 1000 });
    await processSmsBatch(db, [
      { id: 's1', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee PRAVEEN for Rs. 500.00 on 2026-12-10, ref 672427567651.-IOB', date: T },
      { id: 's2', address: 'VM-SBIUPI-S', body: 'Dear UPI user A/C X9876 credited by 500.0 on date 10Dec26 trf from PRAVEEN Refno 435512345651. -SBI', date: T + 40e3 },
    ]);
    await acceptAll(db);
    eq('accept both own-transfer SMS → one transfer', (await listTxns(db)).map((x) => x.type), ['transfer']);

    db = await fresh4();
    await processSmsBatch(db, [{ id: 'u1', address: 'BV-IOBCHN-S', body: 'UPI AutoPay Alert: 139.00 will be deducted from your a/c XXXXX27 on 24-12-2026 towards NETFLIX for mandate UMN xyz. -IOB', date: dayjs('2026-12-22T10:00').valueOf() }]);
    await processSmsBatch(db, [{ id: 'u2', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee NETFLIX for Rs. 139.00 on 2026-12-24, ref 600012345679.-IOB', date: dayjs('2026-12-24T06:00').valueOf() }]);
    await acceptAll(db);
    eq('accept the debit SMS → its auto-debit alert closes', (await listSms(db, ['upcoming'])).length, 0);
  }

  section('pocket savings: its own pot, never in the balance');
  {
    const db = await freshDb();
    const bank = await saveAccount(db, { name: 'IOB', type: 'bank', opening_balance: 10000 });
    await saveTxn(db, { type: 'expense', amount: 200, account_id: bank, date: dayjs('2026-12-20').valueOf() });
    const balBefore = (await listAccounts(db)).reduce((s, a) => s + a.balance, 0);
    const p = { from: dayjs('2026-12-01').valueOf(), to: dayjs('2027-01-01').valueOf() };
    const repBefore = await summary(db, p.from, p.to);
    const a1 = await savePocket(db, { kind: 'in', amount: 2000, person: 'Amma', note: 'Pongal', date: dayjs('2026-12-10').valueOf() });
    await savePocket(db, { kind: 'in', amount: 500, person: ' amma ', date: dayjs('2026-12-15').valueOf() });
    await savePocket(db, { kind: 'in', amount: 1000, person: 'Appa', date: dayjs('2026-12-18').valueOf() });
    await savePocket(db, { kind: 'out', amount: 300, person: 'Books', date: dayjs('2026-12-22').valueOf() });
    const s = await pocketSummary(db);
    eq('pocket: got 3500, took out 300, 3200 left', [s.got, s.tookOut, s.total], [3500, 300, 3200]);
    eq('…who gave: Amma 2500 (2 times, any spelling), Appa 1000', s.byPerson.map((x) => [x.person.toLowerCase(), x.amount, x.count]), [['amma', 2500, 2], ['appa', 1000, 1]]);
    eq('…timeline newest first', (await listPocket(db)).map((e) => `${e.kind}:${e.amount}`), ['out:300', 'in:1000', 'in:500', 'in:2000']);
    eq('…balances, net worth and reports are not touched', [(await listAccounts(db)).reduce((q, a) => q + a.balance, 0), await summary(db, p.from, p.to)], [balBefore, repBefore]);
    await savePocket(db, { id: a1, kind: 'in', amount: 2500, person: 'Amma', note: 'Pongal', date: dayjs('2026-12-10').valueOf() });
    eq('…edit an entry', (await pocketSummary(db)).total, 3700);
    await deletePocket(db, a1);
    eq('…delete an entry', [(await pocketSummary(db)).total, (await listPocket(db)).length], [1200, 3]);
    const bk = JSON.parse(JSON.stringify(await exportAll(db)));
    ok('…in the backup', Array.isArray(bk.data.pocket) && bk.data.pocket.length === 3);
    const db2 = await freshDb();
    await importAll(db2, bk);
    eq('…restored on a new phone', (await pocketSummary(db2)).total, 1200);
    await resetAll(db2);
    eq('…Reset app clears it', (await listPocket(db2)).length, 0);

    // the "Add to my main balance" toggle
    const db3 = await freshDb();
    const cash = await saveAccount(db3, { name: 'Wallet', type: 'cash', opening_balance: 0 });
    const iob = await saveAccount(db3, { name: 'IOB', type: 'bank', opening_balance: 1000 });
    const bal = async (id: string) => (await listAccounts(db3)).find((a) => a.id === id)!.balance;
    const when = dayjs('2026-12-20T10:00').valueOf();
    const kept = await savePocket(db3, { kind: 'in', amount: 1000, person: 'Amma', date: when });
    const loan = { person: 'Ravi', amount: 400, account_id: null, lent_on: when, remind_at: when + 864e5 };
    const withdrawal = await savePocket(db3, { kind: 'out', amount: 400, date: when });
    const loanId = await saveLending(db3, { ...loan, pocket: { replaceId: withdrawal } });
    eq('Pocket withdrawal becomes a reminder once', [(await pocketSummary(db3)).total, (await listLendings(db3))[0].remind_at, (await listTxns(db3)).length], [600, loan.remind_at, 0]);
    await saveLending(db3, { ...loan, id: loanId, amount: 500 });
    eq('editing the reminder updates the withdrawal', (await pocketSummary(db3)).total, 500);
    await receiveLending(db3, loanId, 200, null);
    eq('part returned to Pocket', (await pocketSummary(db3)).total, 700);
    await receiveLending(db3, loanId, 300, iob);
    eq('rest returned to bank only', [(await pocketSummary(db3)).total, await bal(iob)], [700, 1300]);
    await reopenLending(db3, loanId);
    eq('undo both repayments', [(await pocketSummary(db3)).total, await bal(iob)], [500, 1000]);
    await receiveLending(db3, loanId, 500, null);
    eq('full return restores Pocket', (await pocketSummary(db3)).total, 1000);
    await deleteLending(db3, loanId);
    eq('delete clears linked entries', (await listPocket(db3)).map(e => e.id), [kept]);
    const merged = await savePocket(db3, { kind: 'in', amount: 2000, person: 'Appa', note: 'Diwali', date: when + 1000, account_id: iob });
    let s3 = await pocketSummary(db3);
    eq('toggle ON: Appa ₹2000 goes into IOB (3000), kept aside stays 1000', [await bal(iob), s3.total, s3.inBalance], [3000, 1000, 2000]);
    const tx = await getTxn(db3, `pocket-${merged}`);
    eq('…an income in Activity / reports (Gift Received, from Appa)', [tx?.type, tx?.amount, tx?.merchant, (await summary(db3, p.from, p.to)).income], ['income', 2000, 'Appa', 2000]);
    eq('…who gave counts both', s3.byPerson.map((x) => [x.person, x.amount]), [['Appa', 2000], ['Amma', 1000]]);
    await savePocket(db3, { id: merged, kind: 'in', amount: 2000, person: 'Appa', date: when + 1000, account_id: null });
    s3 = await pocketSummary(db3);
    eq('…toggled OFF later: out of IOB (1000) and the income gone, kept aside 3000', [await bal(iob), await getTxn(db3, `pocket-${merged}`), s3.total], [1000, null, 3000]);
    await savePocket(db3, { id: kept, kind: 'in', amount: 1000, person: 'Amma', date: when, account_id: cash });
    eq('…toggled ON for the other one, into Wallet', [await bal(cash), (await pocketSummary(db3)).total], [1000, 2000]);
    await deleteTxn(db3, `pocket-${kept}`);
    eq('…deleted in Activity: the pocket entry goes too', [(await listPocket(db3)).map((e) => e.id), await bal(cash)], [[merged], 0]);
    const out = await savePocket(db3, { kind: 'out', amount: 500, person: 'Books', date: when + 2000, account_id: iob });
    eq('…"Took out" with the toggle ON is an expense from IOB', [(await getTxn(db3, `pocket-${out}`))?.type, await bal(iob)], ['expense', 500]);
    await deletePocket(db3, out);
    eq('…delete the entry: its expense goes, IOB back to 1000', [await getTxn(db3, `pocket-${out}`), await bal(iob)], [null, 1000]);
    const m2 = await savePocket(db3, { kind: 'in', amount: 300, person: 'Uncle', date: when + 3000, account_id: cash });
    await deleteAccountWith(db3, cash, { kind: 'move', to: iob });
    eq('…its account deleted (moved to IOB): entry + income follow', [(await listPocket(db3)).find((e) => e.id === m2)?.account_id, await bal(iob)], [iob, 1300]);
  }

  section('loan EMI: maths');
  {
    eq('₹1,00,000 at 10% for 12 months → EMI 8,791.59', emiFor(100000, 10, 12), 8791.59);
    eq('0% → loan / months', emiFor(36000, 0, 36), 1000);
    eq('rate worked out from the EMI', rateForEmi(100000, 8791.59, 12), 10);
    eq('nothing left after the last EMI', outstandingAfter(100000, 10, 8791.59, 12), 0);
    eq('principal left after 6 EMIs', outstandingAfter(100000, 10, 8791.59, 6), 51244.56);
    const li = loanInfo({ emi: 8791.59, months: 12, paid: 4, principal: 100000, yearlyRate: 10 });
    eq('card: total cost, interest, done / left, paid, still to pay', [li.totalCost, li.totalInterest, li.paid, li.left, li.paidSoFar, li.remaining], [105499.08, 5499.08, 4, 8, 35166.36, 70332.72]);
    eq('tenure text', [tenureText(36), tenureText(18), tenureText(12), tenureText(7)], ['3 years', '1 year 6 months', '1 year', '7 months']);
    eq('EMIs due till today from the first EMI date', [emisDueBy(dayjs('2026-01-05').valueOf(), dayjs('2026-12-27').valueOf()), emisDueBy(dayjs('2026-01-28').valueOf(), dayjs('2026-12-27').valueOf())], [12, 11]);
    eq('next EMI date keeps the day (31st)', dayjs(emiNextDate(dayjs('2026-01-31T09:00').valueOf(), 1)).format('YYYY-MM-DD'), '2026-02-28');
    eq('…and goes back to the 31st', dayjs(emiNextDate(dayjs('2026-01-31T09:00').valueOf(), 2)).format('YYYY-MM-DD'), '2026-03-31');
    eq('reminder at the time picked: 1 day before at 10:30 AM', dayjs(billRemindAt(dayjs('2027-01-05T09:00').valueOf(), 1, 630)).format('YYYY-MM-DD HH:mm'), '2027-01-04 10:30');
    eq('…default 9:00 AM', dayjs(billRemindAt(dayjs('2027-01-05T00:00').valueOf(), 0, null)).format('HH:mm'), '09:00');
  }

  section('loan EMI: reminders, mark paid, close');
  {
    const db = await freshDb();
    const acc = await saveAccount(db, { name: 'HDFC', type: 'bank' });
    const first = dayjs('2025-01-05T09:00').valueOf();
    const id = await saveBill(db, { kind: 'emi', title: 'Bike loan', amount: 3000, type: 'expense', account_id: acc, frequency: 'monthly', first_due: first, tenure_months: 24, paid_count: 22, next_date: emiNextDate(first, 22), loan_amount: 60000, interest_rate: 18, remind_minute: 630 });
    let b = (await listRecurring(db)).find((x) => x.id === id)!;
    eq('saved: next EMI = 23rd one (Nov 2026), due day 5, 10:30 reminder', [dayjs(b.next_date).format('YYYY-MM-DD'), b.due_day, b.remind_minute, b.paid_count, b.kind], ['2026-11-05', 5, 630, 22, 'emi']);
    let r = await markRecurringPaid(db, b, dayjs('2026-11-05T10:00').valueOf());
    b = (await listRecurring(db)).find((x) => x.id === id)!;
    eq('mark paid → 23 of 24, next 5 Dec', [r.paid, r.closed, dayjs(b.next_date).format('YYYY-MM-DD')], [23, false, '2026-12-05']);
    eq('…expense added with "EMI 23 of 24"', (await listTxns(db)).map((x) => [x.amount, x.note]), [[3000, 'Bike loan · EMI 23 of 24']]);
    r = await markRecurringPaid(db, b, dayjs('2026-12-05T10:00').valueOf());
    b = (await listRecurring(db)).find((x) => x.id === id)!;
    eq('last EMI → loan closed, no more reminders', [r.paid, r.closed, b.active], [24, true, 0]);

    // auto-add EMI: catches up the months passed, stops at the tenure
    const db2 = await freshDb();
    const f2 = dayjs().subtract(5, 'month').startOf('day').hour(9).valueOf();
    const id2 = await saveBill(db2, { kind: 'emi', title: 'Mobile EMI', amount: 1500, type: 'expense', frequency: 'monthly', first_due: f2, tenure_months: 3, paid_count: 0, next_date: f2, auto_add: 1 });
    await processDueRecurring(db2);
    const b2 = (await listRecurring(db2)).find((x) => x.id === id2)!;
    eq('auto-add EMI 5 months late, 3-month loan: 3 added, closed', [(await listTxns(db2)).length, b2.paid_count, b2.active], [3, 3, 0]);

    // bill paid, its bank SMS already in Activity: use it, not twice
    const db3 = await freshDb();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false });
    const due = dayjs('2026-12-24T09:00').valueOf();
    await processSmsBatch(db3, [{ id: 'nf', address: 'AD-HDFCBK-S', body: 'Sent Rs.199.00 From HDFC Bank A/C *4321 To NETFLIX On 24/12/26 Ref 435678901299', date: due + 3600e3 }]);
    const ent = (await listCategories(db3, 'expense')).find((c) => c.name === 'Entertainment' || c.name === 'Subscriptions')?.id ?? null;
    const bid = await saveBill(db3, { title: 'Netflix', amount: 199, type: 'expense', frequency: 'monthly', next_date: due, category_id: ent });
    const bill = (await listRecurring(db3)).find((x) => x.id === bid)!;
    const twins = await findBillTwins(db3, bill, dayjs('2026-12-26').valueOf());
    eq('Mark paid: the ₹199 bank SMS entry is offered', twins.map((x) => x.amount), [199]);
    await markRecurringPaid(db3, bill, dayjs('2026-12-26').valueOf(), { fromTxnId: twins[0].id });
    eq('…"Use that entry": still one entry, with the bill category', [(await listTxns(db3)).length, (await getTxn(db3, twins[0].id))?.category_id], [1, ent]);
    // auto-add bill on a date its bank SMS already covers: not added again
    const db4 = await freshDb();
    const d4 = dayjs().subtract(1, 'day').startOf('day').hour(9).valueOf();
    await processSmsBatch(db4, [{ id: 'nf2', address: 'AD-HDFCBK-S', body: `Sent Rs.199.00 From HDFC Bank A/C *4321 To NETFLIX On ${dayjs(d4).format('DD/MM/YY')} Ref 435678901298`, date: d4 + 3600e3 }]);
    await saveBill(db4, { title: 'Netflix', amount: 199, type: 'expense', frequency: 'monthly', next_date: d4, auto_add: 1 });
    eq('auto-add bill whose bank SMS is in Activity: not added twice', [await processDueRecurring(db4), (await listTxns(db4)).length], [0, 1]);
  }

  section('loan EMI: schedule, bought on, down payment');
  {
    eq('EMI dates keep the day: 31 Jan → 28 Feb → 31 Mar', [1, 2].map((i) => dayjs(emiDueDate(dayjs('2026-01-31T09:00').valueOf(), i)).format('YYYY-MM-DD HH:mm')), ['2026-02-28 09:00', '2026-03-31 09:00']);
    const rows = emiSchedule({ emi: 8791.59, months: 12, firstDue: dayjs('2026-01-05T09:00').valueOf(), principal: 100000, yearlyRate: 10 });
    const sum = (k: 'principal' | 'interest') => Math.round(rows.reduce((n, x) => n + (x[k] ?? 0), 0) * 100) / 100;
    eq('schedule: 12 rows, principal adds up to the loan, ends at 0', [rows.length, sum('principal'), rows[11].balance], [12, 100000, 0]);
    ok(`…interest adds up to the total interest (${sum('interest')} ≈ 5499.08)`, Math.abs(sum('interest') - 5499.08) < 1);
    eq('…first EMI: interest ₹833.33 + principal ₹7,958.26', [rows[0].interest, rows[0].principal], [833.33, 7958.26]);
    ok('…principal left after 6 EMIs matches (± ₹1)', Math.abs((rows[5].balance ?? 0) - outstandingAfter(100000, 10, 8791.59, 6)) < 1);
    eq('…EMI dates month by month', rows.slice(0, 3).map((x) => dayjs(x.due).format('YYYY-MM-DD')), ['2026-01-05', '2026-02-05', '2026-03-05']);
    eq('no loan amount: dates and EMIs only', emiSchedule({ emi: 1500, months: 2, firstDue: dayjs('2026-01-05').valueOf() }).map((x) => [x.n, x.emi, x.interest, x.balance]), [[1, 1500, null, null], [2, 1500, null, null]]);
    const li = loanInfo({ emi: 3180, months: 36, paid: 0, principal: 100000, yearlyRate: 9, down: 25000 });
    eq('bike: price = loan + down payment; total cost = down + all EMIs', [li.price, li.down, li.totalCost, li.totalPay], [125000, 25000, 114480, 139480]);
    eq('no down payment: total cost = all EMIs', [loanInfo({ emi: 3180, months: 36, paid: 0 }).totalPay, loanInfo({ emi: 3180, months: 36, paid: 0 }).price], [114480, null]);
  }

  section('loan EMI card = schedule (no mismatch)');
  {
    const first = dayjs('2026-01-05T09:00').valueOf();
    // card numbers (loanInfo) against the month-by-month schedule, after every EMI
    const check = (name: string, l: { emi: number; months: number; principal: number; rate: number | null }) => {
      const rows = emiSchedule({ emi: l.emi, months: l.months, firstDue: first, principal: l.principal, yearlyRate: l.rate });
      const sum = (k: 'principal' | 'interest', upto = rows.length) => rows.slice(0, upto).reduce((n, x) => n + (x[k] ?? 0), 0);
      const bad: string[] = [];
      const all = loanInfo({ emi: l.emi, months: l.months, paid: 0, principal: l.principal, yearlyRate: l.rate });
      if (Math.abs(sum('principal') - l.principal) > 0.05) bad.push(`principal sum ${sum('principal')}`);
      if (Math.abs(sum('interest') - all.totalInterest) > 0.05) bad.push(`interest ${sum('interest')} vs card ${all.totalInterest}`);
      const last = rows[rows.length - 1];
      if (Math.abs((last.principal ?? 0) + (last.interest ?? 0) - l.emi) > 0.05) bad.push(`last EMI P+I ${(last.principal ?? 0) + (last.interest ?? 0)}`);
      if (rows.some((x) => (x.interest ?? 0) < 0 || (x.principal ?? 0) < 0)) bad.push('negative part');
      for (let paid = 1; paid <= l.months; paid++) {
        const li = loanInfo({ emi: l.emi, months: l.months, paid, principal: l.principal, yearlyRate: l.rate });
        const left = paid >= l.months ? 0 : rows[paid - 1].balance;
        if (li.outstanding !== left) bad.push(`left after ${paid}: card ${li.outstanding} schedule ${left}`);
        if (Math.abs((li.interestPaid ?? 0) - sum('interest', paid)) > 0.05) bad.push(`interest paid after ${paid}`);
        if (bad.length > 3) break;
      }
      eq(name, bad, []);
    };
    check('rate + worked-out EMI', { emi: emiFor(100000, 9, 36), months: 36, principal: 100000, rate: 9 });
    check('bank EMI above the rate (insurance in it)', { emi: 3500, months: 36, principal: 100000, rate: 9 });
    check('bank EMI below the rate', { emi: 3200, months: 36, principal: 100000, rate: 12 });
    check('no rate (worked out from the EMI)', { emi: 3500, months: 36, principal: 100000, rate: null });
    check('0% no-cost EMI', { emi: 1000, months: 36, principal: 36000, rate: 0 });
    check('home loan 20 years', { emi: emiFor(3000000, 8.5, 240), months: 240, principal: 3000000, rate: 8.5 });
    eq('stated rate kept when it gives the EMI; else the EMI\'s own rate', [effectiveRate(100000, emiFor(100000, 9, 36), 36, 9), Math.round(effectiveRate(100000, 3500, 36, 9) * 100) / 100], [9, 15.68]);
    const li = loanInfo({ emi: 3500, months: 36, paid: 0, principal: 100000, yearlyRate: 9 });
    eq('card shows the EMI\'s rate and says it differs', [li.rate, li.rateDiffers, loanInfo({ emi: emiFor(100000, 9, 36), months: 36, paid: 0, principal: 100000, yearlyRate: 9 }).rateDiffers], [15.68, true, false]);
    // random loans: the card and the schedule always agree
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    let bad = 0;
    for (let i = 0; i < 300; i++) {
      const principal = Math.round(10000 + rnd() * 990000);
      const months = 3 + Math.floor(rnd() * 117);
      const rate = Math.round(rnd() * 3000) / 100;
      const emi = Math.round(emiFor(principal, rate, months) * (1 + (rnd() < 0.5 ? 0 : rnd() * 0.2)) * 100) / 100;
      const rows = emiSchedule({ emi, months, firstDue: first, principal, yearlyRate: rate });
      const paid = Math.floor(rnd() * months);
      const card = loanInfo({ emi, months, paid, principal, yearlyRate: rate });
      const total = rows.reduce((n, x) => n + (x.interest ?? 0), 0);
      const ok1 = Math.abs(total - card.totalInterest) <= 0.05 && card.outstanding === (paid ? rows[paid - 1].balance : principal) && rows[months - 1].balance === 0;
      if (!ok1) bad++;
    }
    eq('300 random loans: card total interest / principal left = schedule', bad, 0);
  }

  section('loan EMI card status');
  {
    const first = dayjs('2026-01-05T09:00').valueOf();
    const loan = (paid: number, active = 1) => ({ tenure_months: 12, paid_count: paid, first_due: first, next_date: emiDueDate(first, paid), active });
    const st = (paid: number, now: string, active = 1) => {
      const x = loanStatus(loan(paid, active), dayjs(now).valueOf());
      return [x.state, x.overdue, x.nextN, x.next ? dayjs(x.next).format('YYYY-MM-DD') : null];
    };
    eq('on time: active, next EMI 4 on 5 Apr', st(3, '2026-03-20'), ['active', 0, 4, '2026-04-05']);
    eq('due date passed, not marked paid: overdue 1', st(3, '2026-04-06'), ['overdue', 1, 4, '2026-04-05']);
    eq('two months missed: overdue 2', st(3, '2026-05-06'), ['overdue', 2, 4, '2026-04-05']);
    eq('all paid: closed', st(12, '2027-06-01'), ['closed', 0, null, null]);
    eq('turned off: paused, no overdue', st(3, '2026-05-06', 0), ['paused', 0, 4, '2026-04-05']);
    eq('ends on the last EMI date', dayjs(loanStatus(loan(0), first).end!).format('YYYY-MM-DD'), '2026-12-05');
  }

  section('bill / EMI payments are linked to their entries');
  {
    const db = await freshDb();
    const acc = await saveAccount(db, { name: 'IOB', type: 'bank' });
    const first = dayjs('2026-01-05T09:00').valueOf();
    const id = await saveBill(db, {
      kind: 'emi', title: 'Bike loan', amount: 3180, type: 'expense', account_id: acc, frequency: 'monthly', first_due: first, tenure_months: 3, paid_count: 1,
      next_date: emiNextDate(first, 1), loan_amount: 9000, interest_rate: 9, bought_on: dayjs('2025-12-10T09:00').valueOf(), down_payment: 2000,
    });
    const bill = async () => (await listRecurring(db)).find((x) => x.id === id)!;
    eq('bought on + down payment saved', [dayjs((await bill()).bought_on!).format('YYYY-MM-DD'), (await bill()).down_payment], ['2025-12-10', 2000]);
    await markRecurringPaid(db, await bill(), dayjs('2026-02-05T10:00').valueOf());
    let pays = await listBillPayments(db, id);
    eq('Mark paid → its entry is linked to the EMI (account shown)', [pays.length, pays[0].account_name, (await getTxn(db, pays[0].id))?.recurring_id], [1, 'IOB', id]);
    const t1 = (await getTxn(db, pays[0].id))!;
    await saveTxn(db, { ...t1, note: 'Feb EMI', recurring_id: undefined });
    eq('editing that entry keeps the link', (await getTxn(db, t1.id))?.recurring_id, id);
    await markRecurringPaid(db, await bill(), dayjs('2026-03-05T10:00').valueOf());
    eq('last EMI → closed', [(await bill()).paid_count, (await bill()).active], [3, 0]);
    pays = await listBillPayments(db, id);
    eq('deleting an EMI entry returns its EMI', await deleteTxn(db, pays[1].id), id);
    const b = await bill();
    eq('…that EMI is due again: 2 of 3 paid, next 5 Mar, loan open again', [b.paid_count, dayjs(b.next_date).format('YYYY-MM-DD'), b.active], [2, '2026-03-05', 1]);
    await syncBillReminder(db, id);
    await syncBillReminder(db, null);
    const plain = await saveTxn(db, { type: 'expense', amount: 50, date: Date.now() });
    eq('deleting a plain entry returns null', await deleteTxn(db, plain), null);
    await deleteRecurring(db, id);
    eq('deleting the EMI keeps its entries in Activity, unlinked', [(await getTxn(db, pays[0].id))?.recurring_id ?? null, (await listTxns(db)).length], [null, 1]);

    // auto-add EMI: linked; an auto-added EMI you delete stays unpaid
    const db2 = await freshDb();
    const f2 = dayjs().subtract(2, 'month').subtract(1, 'day').startOf('day').hour(9).valueOf();
    const id2 = await saveBill(db2, { kind: 'emi', title: 'Mobile EMI', amount: 1500, type: 'expense', frequency: 'monthly', first_due: f2, tenure_months: 6, paid_count: 0, next_date: f2, auto_add: 1, bought_on: dayjs(f2).subtract(1, 'month').valueOf(), down_payment: 3000 });
    await processDueRecurring(db2);
    const bill2 = async () => (await listRecurring(db2)).find((x) => x.id === id2)!;
    const p2 = await listBillPayments(db2, id2);
    eq('auto-added EMIs are linked', [p2.length, (await bill2()).paid_count], [3, 3]);
    await deleteTxn(db2, p2[2].id);
    await processDueRecurring(db2);
    eq('a deleted auto-added EMI stays unpaid (the next run does not count it again)', [(await bill2()).paid_count, (await listBillPayments(db2, id2)).length, (await bill2()).next_date], [2, 2, p2[2].date]);
    await markRecurringPaid(db2, await bill2(), Date.now());
    eq('…Mark paid counts it', [(await bill2()).paid_count, (await listBillPayments(db2, id2)).length], [3, 3]);

    // backup → restore keeps the links and the EMI details
    const db2b = await freshDb();
    await importAll(db2b, JSON.parse(JSON.stringify(await exportAll(db2))));
    const rb = (await listRecurring(db2b)).find((x) => x.id === id2)!;
    eq('backup → restore keeps payment links, bought on, down payment', [(await listBillPayments(db2b, id2)).length, rb.bought_on, rb.down_payment], [3, (await bill2()).bought_on, 3000]);

    // v13 → v14: payments made before get linked (auto-added rows + Mark paid entries)
    await db2.runAsync('UPDATE transactions SET recurring_id = NULL');
    await db2.execAsync('PRAGMA user_version = 13');
    await migrateDb(db2);
    eq('v13 → v14 links the EMI entries made before', (await listBillPayments(db2, id2)).length, 3);

    // bank SMS: "Use that entry" links it; a linked entry is not offered again
    const db3 = await freshDb();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false });
    const due = dayjs('2026-12-24T09:00').valueOf();
    await processSmsBatch(db3, [{ id: 'nf', address: 'AD-HDFCBK-S', body: 'Sent Rs.199.00 From HDFC Bank A/C *4321 To NETFLIX On 24/12/26 Ref 435678901299', date: due + 3600e3 }]);
    const bid = await saveBill(db3, { title: 'Netflix', amount: 199, type: 'expense', frequency: 'monthly', next_date: due });
    const nb = (await listRecurring(db3)).find((x) => x.id === bid)!;
    const tw = await findBillTwins(db3, nb, dayjs('2026-12-26').valueOf());
    await markRecurringPaid(db3, nb, dayjs('2026-12-26').valueOf(), { fromTxnId: tw[0].id });
    eq('"Use that entry" links the bank SMS entry to the bill', (await getTxn(db3, tw[0].id))?.recurring_id, bid);
    eq('…a linked entry is not offered again', (await findBillTwins(db3, nb, dayjs('2026-12-26').valueOf())).length, 0);
    eq('deleting that payment: Netflix is due again on 24 Dec', [await deleteTxn(db3, tw[0].id), dayjs((await listRecurring(db3)).find((x) => x.id === bid)!.next_date).format('YYYY-MM-DD')], [bid, '2026-12-24']);
    const rent = await saveBill(db3, { title: 'Rent', amount: 8000, type: 'expense', frequency: 'monthly', next_date: dayjs('2027-01-01T09:00').valueOf() });
    const oldRent = await saveTxn(db3, { type: 'expense', amount: 8000, date: dayjs('2026-06-01T09:00').valueOf(), recurring_id: rent });
    eq('deleting an old rent payment does not move the bill', [await deleteTxn(db3, oldRent), dayjs((await listRecurring(db3)).find((x) => x.id === rent)!.next_date).format('YYYY-MM-DD')], [null, '2027-01-01']);

    // EMI NACH debit SMS on the due date: marked paid and linked
    const db4 = await freshDb();
    const f4 = dayjs('2025-12-10T09:00').valueOf();
    const id4 = await saveBill(db4, { kind: 'emi', title: 'Bike loan', amount: 5000, type: 'expense', frequency: 'monthly', first_due: f4, tenure_months: 24, paid_count: 12, next_date: emiNextDate(f4, 12) });
    await processSmsBatch(db4, [{ id: 'n4', address: 'JM-ICICIT-S', body: 'ICICI Bank Acc XX710 debited Rs. 5,000.00 on 10-Dec-26 InfoNACH*EDELWEISS FINANCE LOAN EMI.Avl Bal Rs. 45,000.00.', date: dayjs('2026-12-10T08:00').valueOf() }]);
    const p4 = await listBillPayments(db4, id4);
    eq('EMI debit SMS: marked paid and its entry linked', [(await listRecurring(db4)).find((x) => x.id === id4)!.paid_count, p4.length, !!p4[0]?.sms_hash], [13, 1, true]);
    await deleteTxn(db4, p4[0].id);
    eq('…deleting it: EMI 13 due again', (await listRecurring(db4)).find((x) => x.id === id4)!.paid_count, 12);
  }

  section('EMI overdue: a reminder every day until it is marked paid');
  {
    const fmtT = (ms: number) => dayjs(ms).format('YYYY-MM-DD HH:mm');
    const due = dayjs('2026-12-05T09:00').valueOf();
    eq('repeats start the day after the due date, at the reminder time, 7 days', overdueRemindTimes(due, 600, dayjs('2026-12-01T12:00').valueOf()).map(fmtT), [
      '2026-12-06 10:00', '2026-12-07 10:00', '2026-12-08 10:00', '2026-12-09 10:00', '2026-12-10 10:00', '2026-12-11 10:00', '2026-12-12 10:00',
    ]);
    eq('already late: from today at the reminder time…', fmtT(overdueRemindTimes(due, 600, dayjs('2026-12-20T08:00').valueOf())[0]), '2026-12-20 10:00');
    eq('…or tomorrow when today\'s time has passed', fmtT(overdueRemindTimes(due, 600, dayjs('2026-12-20T11:00').valueOf())[0]), '2026-12-21 10:00');

    setPermission({ granted: true, canAskAgain: true });
    const db = await freshDb();
    const ids = (x: { notification_id: string | null }) => (x.notification_id ?? '').split(',').filter(Boolean);
    const req = (id: string) => scheduled.get(id) as { content: { title: string; body: string }; trigger: { date: Date } };
    const bill = async (id: string) => (await listRecurring(db)).find((x) => x.id === id)!;

    // not due yet: the due reminder + 7 repeats after the due date
    const f1 = dayjs().add(10, 'day').startOf('day').hour(9).valueOf();
    const soon = await saveBill(db, { kind: 'emi', title: 'Laptop loan', amount: 5000, type: 'expense', frequency: 'monthly', first_due: f1, tenure_months: 12, paid_count: 0, next_date: f1, remind_days_before: 1, remind_minute: 600 });
    const s1 = ids(await bill(soon));
    eq('EMI not due yet: 1 due reminder + 7 overdue repeats scheduled', [s1.length, req(s1[0]).content.title, req(s1[1]).content.title], [8, 'EMI due: Laptop loan', 'EMI overdue: Laptop loan']);
    eq('…repeats start the day after the due date at 10:00', fmtT(+req(s1[1]).trigger.date), dayjs(f1).add(1, 'day').format('YYYY-MM-DD') + ' 10:00');

    // overdue: daily repeats from now
    const f2 = dayjs().subtract(3, 'month').startOf('day').hour(9).valueOf();
    const late = await saveBill(db, { kind: 'emi', title: 'Bike loan', amount: 3500, type: 'expense', frequency: 'monthly', first_due: f2, tenure_months: 24, paid_count: 1, next_date: emiNextDate(f2, 1), remind_minute: 600 });
    const s2 = ids(await bill(late));
    const times = s2.map((id) => +req(id).trigger.date);
    eq('overdue EMI: 7 daily "overdue" reminders, all in the future, a day apart', [s2.length, times.every((x) => x > Date.now()), times.slice(1).every((x, i) => Math.round((x - times[i]) / 864e5) === 1)], [7, true, true]);
    ok(`…says it is overdue and which EMI ("${req(s2[0]).content.body}")`, /was due on .* EMI 2 of 24\. Paid already\?/.test(req(s2[0]).content.body));

    // mark paid: every repeat cancelled, the next EMI gets its own
    await markRecurringPaid(db, await bill(late), Date.now());
    const after = await bill(late);
    eq('Mark paid cancels all 7 overdue repeats', s2.filter((id) => scheduled.has(id)).length, 0);
    ok('…and sets the reminders of the next EMI', ids(after).length > 0 && ids(after).every((id) => scheduled.has(id)));

    // app open after the repeats have all fired, still not paid → the next 7
    const lateNow = await bill(late);
    const still = lateNow.next_date < Date.now();
    if (still) {
      for (const id of ids(lateNow)) scheduled.delete(id);
      eq('app open: repeats all fired, still overdue → next 7 set', [await refreshOverdueReminders(db), ids(await bill(late)).length], [1, 7]);
      eq('…open again: nothing to do while some are waiting', await refreshOverdueReminders(db), 0);
    } else ok('(next EMI not overdue: no refresh needed)', true);

    // bills that do not repeat
    const past = dayjs().subtract(3, 'day').startOf('day').hour(9).valueOf();
    const auto = await saveBill(db, { title: 'Netflix', amount: 199, type: 'expense', frequency: 'monthly', next_date: past, auto_add: 1 });
    const salary = await saveBill(db, { title: 'Salary', amount: 50000, type: 'income', frequency: 'monthly', next_date: past });
    const milk = await saveBill(db, { title: 'Milk', amount: 300, type: 'expense', frequency: 'weekly', next_date: past });
    eq('no overdue repeats for auto-add, income or weekly bills', [ids(await bill(auto)).length, ids(await bill(salary)).length, ids(await bill(milk)).length], [0, 0, 0]);
    const rent = await saveBill(db, { title: 'Rent', amount: 8000, type: 'expense', frequency: 'monthly', next_date: past });
    eq('a monthly bill you mark paid (rent) repeats too', [ids(await bill(rent)).length, req(ids(await bill(rent))[0]).content.title], [7, 'Bill overdue: Rent']);
    const paused = await saveBill(db, { title: 'Gym', amount: 900, type: 'expense', frequency: 'monthly', next_date: past, active: 0 });
    eq('paused bill: no reminders', (await bill(paused)).notification_id, null);

    // notifications off: nothing, and app open does not loop
    setPermission({ granted: false, canAskAgain: false });
    const off = await saveBill(db, { title: 'EB', amount: 700, type: 'expense', frequency: 'monthly', next_date: past });
    eq('notifications off: no reminder, app open sets none', [(await bill(off)).notification_id, await refreshOverdueReminders(db)], [null, 0]);
    setPermission({ granted: true, canAskAgain: true });
  }

  section('upgrade from the other v16 card build');
  {
    const db = await freshDb();
    // that build kept the due day in accounts.due_day and its reminder ids in card_notification_id
    await db.execAsync('ALTER TABLE accounts ADD COLUMN due_day INTEGER; ALTER TABLE accounts ADD COLUMN card_notification_id TEXT;');
    const card = await saveAccount(db, { name: 'ICICI Card', type: 'card' });
    const plain = await saveAccount(db, { name: 'SBI Card', type: 'card' });
    scheduled.set('old1', {});
    scheduled.set('old2', {});
    await db.runAsync("UPDATE accounts SET statement_day = 5, due_day = 25, payment_day = 27, card_alerts = 0, card_notification_id = 'old1,old2' WHERE id = ?", [card]);
    await db.runAsync('UPDATE accounts SET payment_day = 27, card_alerts = 0 WHERE id = ?', [plain]);
    await db.execAsync('PRAGMA user_version = 16');
    await migrateDb(db);
    const row = (id: string) => db.getFirstAsync<{ payment_day: number; card_alerts: number; card_notification_id: string | null }>('SELECT payment_day, card_alerts, card_notification_id FROM accounts WHERE id = ?', [id]);
    eq('due day 25 carried over to the payment day, reminders kept on', [(await row(card))?.payment_day, (await row(card))?.card_alerts], [25, 1]);
    eq('a card without a due day keeps the defaults', [(await row(plain))?.payment_day, (await row(plain))?.card_alerts], [27, 0]);
    eq('app open: its old reminders are cancelled once', [await cancelOldCardReminders(db), scheduled.has('old1') || scheduled.has('old2'), (await row(card))?.card_notification_id ?? null, await cancelOldCardReminders(db)], [1, false, null, 0]);
    eq('a database without that column: nothing to do', await cancelOldCardReminders(await freshDb()), 0);
  }

  section('auto-debit alerts: paid, and closed by the debit SMS');
  {
    const db = await freshDb();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false });
    const alert = { id: 'up1', address: 'BV-IOBCHN-S', body: 'UPI AutoPay Alert: 139.00 will be deducted from your a/c XXXXX27 on 24-12-2026 towards NETFLIX for mandate UMN xyz. -IOB', date: dayjs('2026-12-22T10:00').valueOf() };
    eq('alert → Upcoming', (await processSmsBatch(db, [alert])).upcoming, 1);
    const paid = { id: 'up2', address: 'JK-IOBCHN-S', body: 'Your a/c XXXXX27 debited for payee NETFLIX for Rs. 139.00 on 2026-12-24, ref 600012345678.-IOB', date: dayjs('2026-12-24T06:00').valueOf() };
    await processSmsBatch(db, [paid]);
    eq('the debit SMS closes the alert (off Home / Upcoming)', [(await listSms(db, ['upcoming'])).length, (await listTxns(db)).length], [0, 1]);

    const db2 = await freshDb();
    await processSmsBatch(db2, [alert]);
    const up = (await listSms(db2, ['upcoming']))[0];
    const m = await markUpcomingPaid(db2, up, dayjs('2026-12-24T12:00').valueOf());
    eq('"Paid" on the alert → expense added, alert closed', [m.linked, (await listTxns(db2)).map((x) => [x.amount, x.merchant]), (await listSms(db2, ['upcoming'])).length], [false, [[139, 'Netflix']], 0]);
    eq('…the debit SMS read later links to it (not twice)', [(await processSmsBatch(db2, [paid])).matched, (await listTxns(db2)).length], [1, 1]);
  }

  section('reset app');
  {
    const db = await freshDb();
    await saveAccount(db, { name: 'HDFC', type: 'bank', opening_balance: 5000 });
    await saveTxn(db, { type: 'expense', amount: 10, date: Date.now() });
    await saveLending(db, { person: 'X', amount: 1, account_id: null, lent_on: Date.now(), remind_at: null });
    await useSettings.getState().set(db, 'userName', 'Test');
    await resetAll(db);
    await useSettings.getState().load(db);
    eq('reset → no transactions', (await listTxns(db)).length, 0);
    eq('…no reminders', (await listLendings(db)).length, 0);
    eq('…only the Cash account again', (await listAccounts(db)).map((a) => a.name), ['Cash']);
    eq('…default categories again', (await listCategories(db)).filter((c) => !c.parent_id).length, 27);
    eq('…settings back to defaults (signed out)', [useSettings.getState().userName, useSettings.getState().authUser, useSettings.getState().authSkipped], ['', null, false]);

    // after a reset, Sync now reads the bank SMS on the phone now, like a new install
    const T = dayjs('2026-12-25T19:30:00').valueOf();
    await useSettings.getState().set(db, 'smsLastScan', T - 864e5);
    await resetAll(db);
    await useSettings.getState().load(db);
    const st = useSettings.getState();
    eq('reset → SMS sync point cleared', st.smsLastScan, 0);
    eq('…Sync now reads the last 60 days of SMS on the phone', scanSince(T, st), T - 60 * 864e5);
    eq('…"90 days" re-scan reads 90 days', scanSince(T, st, { full: true, days: 90 }), T - 90 * 864e5);
    eq('…after that sync: since last scan − 1 h', scanSince(T + 5 * 3600e3, { ...st, smsLastScan: T }), T - 3600e3);
    const rows = await db.getAllAsync<{ key: string }>('SELECT key FROM settings');
    eq('…no SMS limit left in settings', rows.map((r) => r.key).filter((k) => /^sms/.test(k)), []);
  }

  section('money reminder from the add form (and from a bank SMS entry)');
  {
    const db = await freshDb();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, currency: 'INR' });
    const D = dayjs('2026-12-20T10:00:00').valueOf();
    const sms = { id: 'f1', address: 'JK-IOBCHN-S', body: 'Rs.2000.00 debited from a/c XX0327 on 20-12-2026 to VPA ravi@okaxis UPI Ref 412345670001 -IOB', date: D };
    const r = await processSmsBatch(db, [sms]);
    eq('bank SMS of a UPI payment to a friend → expense', r.added, 1);
    const spent = (await listTxns(db))[0];
    const iob = spent.account_id!;
    const bal = async () => (await listAccounts(db)).find((a) => a.id === iob)!.balance;
    const before = await bal();
    const p = { from: dayjs('2026-12-01').valueOf(), to: dayjs('2027-01-01').valueOf() };
    eq('…counted as expense', (await summary(db, p.from, p.to)).expense, 2000);

    // "Money reminder" on in the form → Move to Money reminders
    const lid = await saveLending(db, { person: 'Ravi', amount: 2000, account_id: iob, lent_on: spent.date, remind_at: D + 7 * 864e5, note: 'bike', from_txn_id: spent.id });
    const rows = await listTxns(db);
    eq('…the expense is replaced by one lent-out row', rows.map((x) => [x.type, x.merchant, x.lending_id]), [['transfer', 'Ravi', lid]]);
    eq('…which keeps the SMS link', [rows[0].sms_hash, rows[0].source], [spent.sms_hash, 'sms']);
    eq('…SMS log points to it', (await db.getFirstAsync<{ txn_id: string }>('SELECT txn_id FROM sms_messages WHERE id = ?', [spent.sms_hash]))?.txn_id, rows[0].id);
    eq('…account balance unchanged (money still went out)', await bal(), before);
    eq('…no longer an expense in reports', (await summary(db, p.from, p.to)).expense, 0);
    eq('…listed on Money reminders', (await listLendings(db)).map((l) => [l.person, l.amount, l.note, l.remind_at]), [['Ravi', 2000, 'bike', D + 7 * 864e5]]);
    const again = await processSmsBatch(db, [sms]);
    eq('…same SMS read again → nothing added', [again.added, again.duplicates, (await listTxns(db)).length], [0, 1, 1]);
    eq('…got it back → balance back up', (await receiveLending(db, lid, 2000, iob), (await bal()) - before), 2000);

    // only an expense can become a reminder
    const inc = await saveTxn(db, { type: 'income', amount: 500, date: D, account_id: iob });
    await saveLending(db, { person: 'Kumar', amount: 500, account_id: null, lent_on: D, remind_at: null, from_txn_id: inc });
    ok('an income is never replaced', !!(await getTxn(db, inc)));
    // new one, no account ("Just a note"): nothing else changes
    const n = (await listTxns(db)).length;
    await saveLending(db, { person: 'Mani', amount: 300, account_id: null, lent_on: D, remind_at: null });
    eq('"Just a note" reminder adds no Activity row', (await listTxns(db)).length, n);

    // an expense with no bank account (SMS without account digits) becomes a just-a-note reminder
    const r2 = await processSmsBatch(db, [{ id: 'f2', address: 'VM-HDFCBK-S', body: 'Sent Rs.300.00 to SURESH on 21-12-26 via UPI Ref 412345670002. -HDFC Bank', date: D + 864e5 }]);
    const noAcc = (await listTxns(db)).find((x) => x.merchant === 'Suresh');
    eq('SMS without account digits → expense on no account', [r2.added, noAcc?.account_id ?? null], [1, null]);
    await saveLending(db, { person: 'Suresh', amount: 300, account_id: null, lent_on: noAcc!.date, remind_at: null, from_txn_id: noAcc!.id });
    eq('…moved: entry gone, SMS kept as handled', [!!(await getTxn(db, noAcc!.id)), (await processSmsBatch(db, [{ id: 'f2', address: 'VM-HDFCBK-S', body: 'Sent Rs.300.00 to SURESH on 21-12-26 via UPI Ref 412345670002. -HDFC Bank', date: D + 864e5 }])).added], [false, 0]);
  }

  section('merchant suggestions: names used before');
  {
    const db = await freshDb();
    const cash = (await listAccounts(db))[0].id;
    const bank = await saveAccount(db, { name: 'HDFC', type: 'bank', opening_balance: 0 });
    const cats = await listCategories(db);
    const food = cats.find((c) => c.type === 'expense' && !c.parent_id)!.id;
    const other = cats.filter((c) => c.type === 'expense' && !c.parent_id)[1].id;
    const salary = cats.find((c) => c.type === 'income')!.id;
    const d = dayjs('2026-12-01T12:00:00').valueOf();
    for (let i = 0; i < 4; i++) await saveTxn(db, { type: 'expense', amount: 200 + i * 10, date: d + i * 864e5, merchant: i === 3 ? 'swiggy ' : 'Swiggy', category_id: food, account_id: bank, payment_mode: 'upi' });
    await saveTxn(db, { type: 'expense', amount: 20, date: d, merchant: 'Raju Tea Stall', category_id: other, account_id: cash, payment_mode: 'cash' });
    await saveTxn(db, { type: 'expense', amount: 20, date: d + 864e5, merchant: 'Raju Tea Stall', category_id: other, account_id: cash, payment_mode: 'cash' });
    await saveTxn(db, { type: 'expense', amount: 450, date: d + 9 * 864e5, merchant: 'Swiggy Instamart', category_id: food, account_id: bank, payment_mode: 'card' });
    await saveTxn(db, { type: 'income', amount: 50000, date: d, merchant: 'Acme Pvt Ltd', category_id: salary, account_id: bank, payment_mode: 'netbanking' });
    await saveTxn(db, { type: 'transfer', amount: 100, date: d, merchant: 'Self', account_id: bank, to_account_id: cash });
    await saveLending(db, { person: 'Ravi', amount: 500, account_id: cash, lent_on: d, remind_at: null });

    const all = await listPayees(db);
    const exp = all.filter((p) => p.type === 'expense');
    eq('one row per name (case / spaces ignored), most used spelling, most used first', exp.map((p) => [p.name, p.uses]), [['Swiggy', 4], ['Raju Tea Stall', 2], ['Swiggy Instamart', 1]]);
    eq('…values from the latest entry', [exp[0].last_amount, exp[0].account_id, exp[0].payment_mode, exp[0].category_id], [230, bank, 'upi', food]);
    eq('…with the category name for the row', typeof exp[0].category_name, 'string');
    eq('income payers kept apart', all.filter((p) => p.type === 'income').map((p) => p.name), ['Acme Pvt Ltd']);
    eq('transfers and money reminders not listed', all.some((p) => p.name === 'Self' || p.name === 'Ravi'), false);

    const names = (q: string) => rankPayees(exp, q).map((p) => p.name);
    eq('empty → most used', names(''), ['Swiggy', 'Raju Tea Stall', 'Swiggy Instamart']);
    eq('"sw" → Swiggy first, then Instamart', names('sw'), ['Swiggy', 'Swiggy Instamart']);
    eq('"insta" finds a word inside the name', names('insta'), ['Swiggy Instamart']);
    eq('"tea" → Raju Tea Stall', names('TEA'), ['Raju Tea Stall']);
    eq('"zomato" → nothing', names('zomato'), []);
    eq('exact name typed → no need to suggest', [isExactPayee(exp, 'Swiggy'), isExactPayee(exp, 'Swig')], [true, false]);
  }

  section('new phone: Drive backup is not overwritten, restore has no SMS twins');
  {
    // who wrote the Drive file?
    const f = { modifiedTime: '2026-12-20T10:00:00.000Z' };
    const t = Date.parse(f.modifiedTime);
    eq('nothing in Drive → this phone may create it', isOwnBackup(null, '', 0), true);
    eq('new phone / reinstall (never backed up) → not ours', isOwnBackup(f, '', 0), false);
    eq('same file this phone wrote → ours', isOwnBackup(f, f.modifiedTime, t), true);
    eq('another phone wrote it later → not ours', isOwnBackup({ modifiedTime: '2026-12-22T08:00:00.000Z' }, f.modifiedTime, t), false);
    eq('older app version (no seen value), uploaded at that time → ours', isOwnBackup(f, '', t + 2000), true);
    eq('older app version, file changed days later → not ours', isOwnBackup(f, '', t - 3 * 864e5), false);
    eq('SMS scan restarts at the backup time', [smsScanAfterRestore(0, t), smsScanAfterRestore(t + 5000, t), smsScanAfterRestore(t - 5000, t), smsScanAfterRestore(123, NaN)], [t, t, t - 5000, 123]);

    // old phone: an SMS entry and a manual one, then a backup
    const oldPhone = await freshDb();
    const hdfcOld = await saveAccount(oldPhone, { name: 'HDFC', type: 'bank', opening_balance: 0 });
    await saveTxn(oldPhone, { type: 'expense', amount: 499, date: t - 864e5, merchant: 'Swiggy', account_id: hdfcOld, payment_mode: 'upi', source: 'sms', sms_hash: 'hash-swiggy' });
    await saveTxn(oldPhone, { type: 'expense', amount: 30, date: t - 864e5, merchant: 'Tea', payment_mode: 'cash' });
    await useSettings.getState().set(oldPhone, 'driveSeenModified', 'OLD-PHONE');
    const backup = { ...(await exportAll(oldPhone)), exportedAt: t };

    // new phone: its first inbox scan already imported the same Swiggy SMS and one newer SMS
    const newPhone = await freshDb();
    await useSettings.getState().load(newPhone);
    const n1 = await saveTxn(newPhone, { type: 'expense', amount: 499, date: t - 864e5, merchant: 'Swiggy', payment_mode: 'upi', source: 'sms', sms_hash: 'hash-swiggy' });
    await insertSms(newPhone, { id: 'hash-swiggy', sms_id: '1', address: 'HDFCBK', body: 'Rs 499 debited Swiggy', date: t - 864e5, status: 'imported', parsed: null, txn_id: n1 });
    await insertSms(newPhone, { id: 'hash-pending', sms_id: '2', address: 'HDFCBK', body: 'Rs 80 debited', date: t + 3600e3, status: 'pending', parsed: null, txn_id: null });
    await useSettings.getState().set(newPhone, 'smsLastScan', t + 7200e3);
    await importAll(newPhone, backup as never);
    await useSettings.getState().load(newPhone);
    eq('restore → old phone entries, no twin of the Swiggy SMS', (await listTxns(newPhone)).map((x) => x.merchant).sort(), ['Swiggy', 'Tea']);
    eq('…SMS log rows whose entry the restore removed are dropped', (await newPhone.getAllAsync<{ id: string }>('SELECT id FROM sms_messages')).map((r) => r.id), []);
    eq('…the same SMS is still seen as done (entry has its hash)', await smsExists(newPhone, 'hash-swiggy'), true);
    eq('…a newer SMS can come in again', await smsExists(newPhone, 'hash-pending'), false);
    eq('…inbox is read again from the backup time', useSettings.getState().smsLastScan, t);
    eq("…this phone's Drive marker is not taken from the backup", useSettings.getState().driveSeenModified, '');
  }

  section('notifications screen: list, read, open the right screen');
  {
    const db = await freshDb();
    await useSettings.getState().load(db);
    useSettings.setState({ smsNotify: true, currency: '₹', budgetAlerts: true });
    // SMS read → listed with a link to that entry (even when phone alerts are off)
    await notifySmsImport({ ...emptyRes(), added: 1, addedTxns: [{ id: 'tx9', amount: 499, type: 'expense', merchant: 'Swiggy' }] }, db);
    useSettings.setState({ smsNotify: false });
    await notifySmsImport({ ...emptyRes(), pending: 2 }, db);
    useSettings.setState({ smsNotify: true });
    let list = await listNotifications(db);
    eq('SMS entries listed, newest first, with their screens', list.map((n) => [n.kind, n.url]), [['sms', '/sms'], ['sms', '/transaction/tx9']]);
    eq('both unread', await unreadNotificationCount(db), 2);
    await markNotificationRead(db, list[1].id);
    eq('open one → 1 unread', await unreadNotificationCount(db), 1);
    await markAllNotificationsRead(db);
    eq('mark all read → 0', await unreadNotificationCount(db), 0);
    // the same id is listed once
    await addNotification(db, { id: 'x1', kind: 'backup', title: 'Backed up', url: '/data' });
    await addNotification(db, { id: 'x1', kind: 'backup', title: 'Backed up again', url: '/data' });
    eq('same id → one row', (await listNotifications(db)).filter((n) => n.id === 'x1').length, 1);
    await deleteNotification(db, 'x1');
    eq('delete one', (await listNotifications(db)).some((n) => n.id === 'x1'), false);

    // budget alert → listed, opens Budgets
    const cats = await listCategories(db);
    const food = cats.find((c) => c.type === 'expense' && !c.parent_id)!.id;
    await saveBudget(db, food, 1000);
    await saveTxn(db, { type: 'expense', amount: 850, date: Date.now(), category_id: food, payment_mode: 'upi' });
    await checkBudgetAlerts(db);
    list = await listNotifications(db);
    eq('budget at 85% listed → /budgets', [list[0].kind, list[0].url, /85%/.test(list[0].title)], ['budget', '/budgets', true]);
    eq('…phone alert carries the same link + list id', [sent.at(-1).content.data.url, sent.at(-1).content.data.nid], ['/budgets', list[0].id]);

    // reminders that fired while the app was closed
    const now = Date.now();
    const lendId = await saveLending(db, { person: 'Ravi', amount: 2000, account_id: null, lent_on: now - 5 * 864e5, remind_at: now - 3600e3, note: 'bike' });
    await saveLending(db, { person: 'Later', amount: 100, account_id: null, lent_on: now, remind_at: now + 864e5 });
    await saveRecurring(db, { title: 'Netflix', amount: 199, next_date: dayjs().add(1, 'day').hour(12).valueOf(), remind_days_before: 1 });
    await saveRecurring(db, { title: 'Rent', amount: 9000, next_date: dayjs().add(10, 'day').valueOf(), remind_days_before: 1 });
    await syncNotificationList(db);
    list = await listNotifications(db);
    const lend = list.find((n) => n.kind === 'lend');
    eq('due money reminder listed → /lent', [lend?.title, lend?.url], ['Collect ₹2,000 from Ravi', '/lent']);
    eq('…not the one still in the future', list.some((n) => n.title.includes('Later')), false);
    const bills = list.filter((n) => n.kind === 'bill').map((n) => n.title);
    eq('bill reminder whose 9 AM time came is listed (not next week’s)', bills, dayjs().hour() >= 9 ? ['Bill due: Netflix'] : []);
    await syncNotificationList(db);
    eq('listing again adds nothing twice', (await listNotifications(db)).length, list.length);
    // the phone notification of that reminder (tapped / still in the tray) maps to the same entry
    const nid = `lend:${lendId}:${now - 3600e3}`;
    await captureNotification(db, { date: now, request: { identifier: 'n1', content: { title: 'Collect ₹2,000 from Ravi', body: 'Note: bike', data: { url: '/lent', kind: 'lend', nid } } } } as never);
    eq('…tray copy of it is not listed again', (await listNotifications(db)).filter((n) => n.kind === 'lend').length, 1);

    // Delete options: read ones / one kind / all
    await addNotification(db, { id: 'r1', kind: 'backup', title: 'Backed up', url: '/data' });
    await addNotification(db, { id: 'r2', kind: 'backup', title: 'Backed up 2', url: '/data' });
    await markNotificationRead(db, 'r1');
    const before = (await listNotifications(db)).length;
    const readCount = (await listNotifications(db)).filter((n) => n.read_at).length;
    eq('delete read ones → only read ones go', await deleteNotifications(db, { readOnly: true }), readCount);
    list = await listNotifications(db);
    eq('…unread ones stay', [list.length, list.every((n) => !n.read_at), list.some((n) => n.id === 'r2')], [before - readCount, true, true]);
    const backups = list.filter((n) => n.kind === 'backup').length;
    eq('delete one kind (Backup) → that kind only', await deleteNotifications(db, { kind: 'backup' }), backups);
    eq('…others stay', (await listNotifications(db)).length, list.length - backups);
    eq('…unread count drops too', await unreadNotificationCount(db), list.length - backups);
    await deleteNotification(db, (await listNotifications(db)).find((n) => n.kind === 'lend')!.id);
    // the money reminder is still due and its phone notification is still in the tray: deleting it must stick
    await syncNotificationList(db);
    await captureNotification(db, { date: now, request: { identifier: 'n1', content: { title: 'Collect ₹2,000 from Ravi', body: 'Note: bike', data: { url: '/lent', kind: 'lend', nid } } } } as never);
    eq('deleted reminder is not added back (app reopened, still in tray)', (await listNotifications(db)).some((n) => n.kind === 'lend'), false);
    await addNotification(db, { id: 'r1', kind: 'backup', title: 'Backed up', url: '/data' });
    eq('…same for any deleted id', (await listNotifications(db)).some((n) => n.id === 'r1'), false);
    await addNotification(db, { kind: 'sms', title: 'New SMS entry', url: '/transactions' });
    eq('new ones still come in', (await listNotifications(db)).some((n) => n.title === 'New SMS entry'), true);
    const left = (await listNotifications(db)).length;
    eq('delete all → count', await clearNotifications(db), left);
    eq('delete all → list empty, badge 0', [(await listNotifications(db)).length, await unreadNotificationCount(db)], [0, 0]);
    eq('delete again → nothing to delete', await deleteNotifications(db), 0);
    await syncNotificationList(db);
    eq('…and the due bill reminder does not come back either', (await listNotifications(db)).length, 0);
  }

  section('account balance = bank SMS balance (money that was there before the app)');
  {
    const db = await freshDb();
    await useSettings.getState().load(db);
    const T = dayjs('2026-12-22T21:32:00').valueOf();
    const H = 3600e3;
    const bal = async (id: string) => roundMoney((await listAccounts(db)).find((a) => a.id === id)!.balance);
    // IOB had money before the app; a credit SMS says the balance
    await processSmsBatch(db, [{ id: 'b1', address: 'JK-IOBCHN-S', body: 'Rs.390.00 Credited to SB-xxx0327 AcBal:1111.00 CLRBal: 1122.80 [NEFT-UTIB-AXISCN1575357793-SWIGGY LIM-/CUST/ SWI ] ERAL on 22-12-2026 21:31:56.IOB.', date: T }]);
    const iob = (await listAccounts(db)).find((a) => a.last4 === '0327')!;
    eq('credit SMS (AcBal 1,111) → account shows 1,111, not just the 390 credit', await bal(iob.id), 1111);
    await saveTxn(db, { type: 'expense', amount: 100, date: T + H, account_id: iob.id, payment_mode: 'upi' });
    eq('a spend after that SMS → 1,011', await bal(iob.id), 1011);
    await saveTxn(db, { type: 'expense', amount: 50, date: T - 864e5, account_id: iob.id, payment_mode: 'upi' });
    eq('an old spend added late (bank already counted it) → still 1,011', await bal(iob.id), 1011);
    // newer bank SMS balance: 911 after a 200 debit (the 100 spend is already inside it)
    const T2 = T + 2 * H;
    await saveTxn(db, { type: 'expense', amount: 200, date: T2, account_id: iob.id, payment_mode: 'upi', source: 'sms', sms_hash: 'h2' });
    await updateAccountSmsBalance(db, iob.id, 711, T2, 'h2');
    eq('next SMS says 711 → 711 (its own 200 not taken again)', await bal(iob.id), 711);
    await updateAccountSmsBalance(db, iob.id, 5000, T - 5 * H, 'old');
    eq('an older SMS read later does not replace it', await bal(iob.id), 711);
    // a hand-added entry later linked to the SMS (dated after the SMS time) is not counted twice
    const late = await saveTxn(db, { type: 'expense', amount: 60, date: T2 + 10 * 60e3, account_id: iob.id, payment_mode: 'upi' });
    await db.runAsync('UPDATE transactions SET sms_hash = ? WHERE id = ?', ['h3', late]);
    await updateAccountSmsBalance(db, iob.id, 651, T2 + 5 * 60e3, 'h3');
    eq('linked hand entry + its SMS balance 651 → 651', await bal(iob.id), 651);

    // a second account: each SMS updates only the account its digits name
    await processSmsBatch(db, [{ id: 'b2', address: 'AD-HDFCBK-S', body: 'Rs.500.00 Credited to A/c XX4321 on 23-12-26 by UPI. Avl Bal Rs.25,500.00 -HDFC Bank', date: T2 + H }]);
    const hdfc = (await listAccounts(db)).find((a) => a.last4 === '4321');
    eq('second bank: its own SMS balance', hdfc ? await bal(hdfc.id) : 'no account', 25500);
    eq('…first bank unchanged', await bal(iob.id), 651);
    // an SMS with no account digits that goes to a sender's default account does not set its balance
    await useSettings.getState().set(db, 'smsSenders', [{ code: 'TESTBK', label: 'Test', enabled: true, accountId: iob.id, mode: 'auto' }] as never);
    await processSmsBatch(db, [{ id: 'b3', address: 'AD-TESTBK-S', body: 'Rs.75.00 debited from your account by UPI to SHOP. Avl Bal Rs.99,999.00', date: T2 + 2 * H }]);
    eq('…an SMS with no a/c digits does not overwrite the balance', roundMoney((await listAccounts(db)).find((a) => a.id === iob.id)!.sms_balance ?? 0), 651);

    // switch off: same balance now, then opening balance + entries
    await setBalanceFromSms(db, iob.id, false);
    const now = await bal(iob.id);
    await saveTxn(db, { type: 'expense', amount: 1, date: T2 + 3 * H, account_id: iob.id, payment_mode: 'upi' });
    eq('switch off keeps today’s balance, then entries count', [now, await bal(iob.id)], [now, roundMoney(now - 1)]);

    // cards: the SMS shows a limit, not a balance → not used
    const card = await saveAccount(db, { name: 'ICICI card', type: 'card', last4: '5566', opening_balance: 0 });
    await saveTxn(db, { type: 'expense', amount: 1499, date: T, account_id: card, payment_mode: 'card' });
    await updateAccountSmsBalance(db, card, 48501, T, 'c1');
    eq('card account ignores the SMS "limit"', await bal(card), -1499);
  }

  section('auto backup schedule: daily / weekly / monthly at a time');
  {
    const f = (ms: number) => dayjs(ms).format('ddd YYYY-MM-DD HH:mm');
    const at = (s: string) => dayjs(s).valueOf();
    const plan = (p: Partial<BackupPlan>): BackupPlan => ({ every: 'daily', weekday: 1, monthDay: 1, hour: 2, minute: 0, ...p });
    const thu10am = at('2026-12-24T10:00:00');
    eq('daily 2 AM: last today, next tomorrow', [f(lastSlot(plan({}), thu10am)), f(nextSlot(plan({}), thu10am))], ['Thu 2026-12-24 02:00', 'Fri 2026-12-25 02:00']);
    eq('daily 2 AM at 1 AM: last was yesterday', f(lastSlot(plan({}), at('2026-12-24T01:00:00'))), 'Wed 2026-12-23 02:00');
    const mon9pm = plan({ every: 'weekly', weekday: 1, hour: 21 });
    eq('weekly Monday 9 PM from a Thursday', [f(lastSlot(mon9pm, thu10am)), f(nextSlot(mon9pm, thu10am))], ['Mon 2026-12-21 21:00', 'Mon 2026-12-28 21:00']);
    eq('…on Monday just before / after 9 PM', [f(lastSlot(mon9pm, at('2026-12-28T20:59:00'))), f(lastSlot(mon9pm, at('2026-12-28T21:01:00')))], ['Mon 2026-12-21 21:00', 'Mon 2026-12-28 21:00']);
    const sun = plan({ every: 'weekly', weekday: 0, hour: 9 });
    eq('weekly Sunday 9 AM', [f(lastSlot(sun, thu10am)), f(nextSlot(sun, thu10am))], ['Sun 2026-12-20 09:00', 'Sun 2026-12-27 09:00']);
    const first = plan({ every: 'monthly', monthDay: 1, hour: 9 });
    eq('monthly on the 1st', [f(lastSlot(first, thu10am)), f(nextSlot(first, thu10am))], ['Tue 2026-12-01 09:00', 'Fri 2027-01-01 09:00']);
    const last = plan({ every: 'monthly', monthDay: 0, hour: 21 });
    eq('monthly last day fits February', [f(lastSlot(last, at('2027-02-10T12:00:00'))), f(nextSlot(last, at('2027-02-10T12:00:00')))], ['Sun 2027-01-31 21:00', 'Sun 2027-02-28 21:00']);
    const d28 = plan({ every: 'monthly', monthDay: 28, hour: 21 });
    eq('monthly 28th from early March', f(lastSlot(d28, at('2027-03-05T12:00:00'))), 'Sun 2027-02-28 21:00');
    eq('due: backed up after today 2 AM → no', backupDue(plan({}), at('2026-12-24T03:00:00'), thu10am), false);
    eq('due: last backup yesterday night → yes', backupDue(plan({}), at('2026-12-23T23:00:00'), thu10am), true);
    eq('due: never backed up → yes', backupDue(mon9pm, 0, thu10am), true);
    eq('due: weekly, backed up Tuesday → not till next Monday', backupDue(mon9pm, at('2026-12-22T08:00:00'), thu10am), false);
    eq(
      'labels',
      [describePlan(plan({})), describePlan(mon9pm), describePlan(first), describePlan(last), describePlan(plan({ every: 'monthly', monthDay: 22, hour: 13, minute: 30 }))],
      ['Every day at 2:00 AM', 'Every Monday at 9:00 PM', 'On the 1st of every month at 9:00 AM', 'On the last day of every month at 9:00 PM', 'On the 22nd of every month at 1:30 PM'],
    );
  }

  section('battery saver');
  {
    const db = await freshDb();
    await useSettings.getState().load(db);
    eq('off by default, follows phone saver by default', [useSettings.getState().batterySaver, useSettings.getState().batterySaverAuto], [false, true]);
    eq(
      'on = my switch, or phone saver while "follow" is on',
      [saverActive(false, true, false), saverActive(false, true, true), saverActive(false, false, true), saverActive(true, false, false)],
      [false, true, false, true],
    );
    setPhoneSaver(false);
    eq('normal phone → saver off', isSaverOn(), false);
    setPhoneSaver(true);
    eq("phone's Battery Saver on → app saver on", isSaverOn(), true);
    await useSettings.getState().set(db, 'batterySaverAuto', false);
    eq('…unless "follow phone" is off', isSaverOn(), false);
    setPhoneSaver(false);
    await useSettings.getState().set(db, 'batterySaver', true);
    eq('my switch alone turns it on', isSaverOn(), true);
    await useSettings.getState().load(db);
    eq('switches are saved', [useSettings.getState().batterySaver, useSettings.getState().batterySaverAuto], [true, false]);
    await resetAll(db);
    await useSettings.getState().load(db);
    eq('reset app → saver off again', isSaverOn(), false);
  }

  section('calculator keypad');
  {
    const keys = (ks: string[]) => ks.reduce((e, k) => pressKey(e, k), '');
    eq('1 2 0 + 4 5 =', keys(['1', '2', '0', '+', '4', '5', '=']), '165');
    eq('two operators in a row: last wins', keys(['5', '+', '*', '2', '=']), '10');
    eq('one dot per number', keys(['1', '.', '.', '5', '+', '.', '5', '=']), '2');
    eq('back + C', [keys(['1', '2', 'back']), keys(['1', '2', 'C'])], ['1', '']);
    eq('cannot start with ×', keys(['*', '3']), '3');
    eq('rounds to paise', keys(['1', '0', '/', '3', '=']), '3.33');
  }

  section('code review fixes (25 Dec)');
  {
    // monthly bill on the 31st keeps its day after February
    let d = dayjs('2027-01-31T09:00').valueOf();
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      seen.push(dayjs(d).format('D MMM'));
      d = advanceDate(d, 'monthly', 31);
    }
    eq('bill on the 31st: 31 Jan → 28 Feb → 31 Mar → 30 Apr', seen, ['31 Jan', '28 Feb', '31 Mar', '30 Apr']);
    eq('…yearly on 29 Feb: 28 Feb 2027, back to 29 Feb in 2028', [dayjs(advanceDate(dayjs('2026-02-28').valueOf(), 'yearly', 29)).format('D MMM YYYY'), dayjs(advanceDate(dayjs('2027-02-28').valueOf(), 'yearly', 29)).format('D MMM YYYY')], ['28 Feb 2027', '29 Feb 2028']);
    eq('…weekly bills are not touched', dayjs(advanceDate(dayjs('2027-01-31').valueOf(), 'weekly', 31)).format('D MMM'), '7 Feb');
    const db = await freshDb();
    const billId = await saveBill(db, { title: 'Rent', amount: 9000, next_date: dayjs('2027-01-31T09:00').valueOf(), frequency: 'monthly' });
    const bill = async () => (await db.getFirstAsync<Recurring>('SELECT * FROM recurring WHERE id = ?', [billId]))!;
    eq('…a saved bill remembers its day', (await bill()).due_day, 31);
    await skipRecurring(db, await bill());
    await skipRecurring(db, await bill());
    eq('…skip twice → 31 Mar', dayjs((await bill()).next_date).format('D MMM'), '31 Mar');
    // migration: bills from before v9 take the day of their next date
    const old = await freshDb();
    await old.runAsync("INSERT INTO recurring (id, title, amount, type, frequency, next_date, remind_days_before, auto_add, active, created_at) VALUES ('b1','EMI',100,'expense','monthly',?,1,0,1,0)", [dayjs('2027-03-30T10:00').valueOf()]);
    await old.runAsync('UPDATE recurring SET due_day = NULL');
    await old.execAsync('PRAGMA user_version = 8');
    await migrateDb(old);
    eq('…upgrade to v9 fills due_day', (await old.getFirstAsync<{ due_day: number }>("SELECT due_day FROM recurring WHERE id = 'b1'"))?.due_day, 30);

    // bank SMS balance: a hand entry linked to an earlier SMS, saved after a later balance SMS
    const acc = await saveAccount(db, { name: 'IOB', type: 'bank', last4: '27' });
    const t0 = dayjs('2027-01-10T10:00').valueOf();
    const hand = await saveTxn(db, { type: 'expense', amount: 100, account_id: acc, date: t0 + 30 * 60e3, payment_mode: 'upi' });
    await insertSms(db, { id: 'rv-sms1', sms_id: null, address: 'JK-IOBCHN-S', body: 'debited 100 bal 900', date: t0, status: 'imported', parsed: '{}', txn_id: hand });
    await linkSmsToTxn(db, hand, 'rv-sms1');
    await updateAccountSmsBalance(db, acc, 900, t0, 'rv-sms1');
    const sal = await saveTxn(db, { type: 'income', amount: 50, account_id: acc, date: t0 + 15 * 60e3, source: 'sms', sms_hash: 'rv-sms2' });
    await insertSms(db, { id: 'rv-sms2', sms_id: null, address: 'JK-IOBCHN-S', body: 'credited 50 bal 950', date: t0 + 15 * 60e3, status: 'imported', parsed: '{}', txn_id: sal });
    await updateAccountSmsBalance(db, acc, 950, t0 + 15 * 60e3, 'rv-sms2');
    const bal = async () => (await listAccounts(db, false, t0 + 5 * 3600e3)).find((a) => a.id === acc)!.balance;
    eq('balance = bank SMS 950 (hand entry dated 10:30 for the 10:00 SMS is not counted again)', await bal(), 950);
    await saveTxn(db, { type: 'expense', amount: 20, account_id: acc, date: t0 + 60 * 60e3, payment_mode: 'cash' });
    eq('…a later entry still counts (930)', await bal(), 930);

    // undo "got it back" keeps bank-SMS money as income
    const lid = await saveLending(db, { person: 'Sasi Kumar', amount: 100, account_id: acc, lent_on: t0, remind_at: null });
    const before = await bal();
    const back = await receiveLendingTxn(db, lid, 80, acc, t0 + 3 * 3600e3, { smsHash: 'rv-sms3', source: 'sms' });
    await insertSms(db, { id: 'rv-sms3', sms_id: null, address: 'JK-IOBCHN-S', body: 'credited 80 from SASI KUMAR', date: t0 + 3 * 3600e3, status: 'imported', parsed: '{}', txn_id: back.txnId });
    await receiveLendingTxn(db, lid, 20, acc, t0 + 4 * 3600e3);
    eq('…paid back (80 SMS + 20 by hand)', (await listLendings(db)).find((l) => l.id === lid)?.settled_at != null, true);
    const kept = await reopenLending(db, lid);
    const l = (await listLendings(db)).find((x) => x.id === lid)!;
    const inc = await getTxn(db, back.txnId!);
    eq('undo → due again', [l.returned, l.settled_at], [0, null]);
    eq('…the bank-SMS ₹80 stays as income in IOB', [kept, inc?.type, inc?.account_id, inc?.lending_id, inc?.sms_hash], [[back.txnId], 'income', acc, null, 'rv-sms3']);
    eq('…the hand ₹20 is gone, balance = before + 80', await bal(), roundMoney(before + 80));
    eq('…its SMS stays linked (not read again)', (await db.getFirstAsync<{ txn_id: string }>("SELECT txn_id FROM sms_messages WHERE id = 'rv-sms3'"))?.txn_id, back.txnId);

    // suggestions: an old reminder with many small credits since still finds the recent payback
    const db2 = await freshDb();
    const a2 = await saveAccount(db2, { name: 'SBI', type: 'bank' });
    const oldDay = dayjs('2026-01-01').valueOf();
    const l2 = await saveLending(db2, { person: 'Ravi', amount: 500, account_id: a2, lent_on: oldDay, remind_at: null });
    for (let i = 0; i < 301; i++) await saveTxn(db2, { type: 'income', amount: 1, account_id: a2, date: oldDay + (i + 1) * 3600e3, merchant: 'Ravi' }, { silent: true });
    await saveTxn(db2, { type: 'income', amount: 9000, account_id: a2, date: dayjs('2026-12-01').valueOf(), merchant: 'Ravi' });
    const payback = await saveTxn(db2, { type: 'income', amount: 200, account_id: a2, date: dayjs('2026-12-20').valueOf(), merchant: 'Ravi' });
    const cands = await repaymentCandidates(db2);
    eq('suggestion found after 300+ older credits, newest first', [cands.some((c) => c.lending_id === l2 && c.txn.id === payback), cands[0]?.txn.id], [true, payback]);
    eq('…a credit bigger than any due amount is not suggested', cands.some((c) => c.txn.amount === 9000), false);

    // notification: money back + review queue both told
    const msg = smsImportMessage({ ...emptyRes(), repaid: 1, repaidTxns: [{ lendingId: 'x', amount: 80, person: 'Sasi Kumar', left: 20 }], pending: 2 }, '₹');
    eq('repaid + review: review count kept', msg?.body.includes('2 more waiting for review'), true);

    // a backup from a newer app version (a column this version does not have) still restores
    const newer = await exportAll(db);
    for (const r of newer.data.recurring as Record<string, unknown>[]) r.future_col = 'x';
    for (const r of newer.data.transactions as Record<string, unknown>[]) r.another_new = 1;
    const db3 = await freshDb();
    await importAll(db3, newer as never);
    eq('backup with unknown columns restores (bills + entries kept)', [(await db3.getAllAsync('SELECT id FROM recurring')).length, (await listTxns(db3)).length], [(await db.getAllAsync('SELECT id FROM recurring')).length, (await listTxns(db)).length]);
  }

  section('calculator');
  eq('calc', [evalAmount('100+50*2'), evalAmount('(10+5)/3'), evalAmount('abc')], [200, 5, null]);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
