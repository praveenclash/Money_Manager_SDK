// Synthetic data only. Run via npm run test:workflows.
import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from 'dayjs';
import { openTestDb } from './shims/test-db.ts';
import { migrateDb, SCHEMA_V1 } from '../src/db/schema.ts';
import * as R from '../src/db/repo.ts';
import * as S from '../src/lib/smsImport.ts';
import * as C from '../src/lib/csv.ts';
import * as B from '../src/lib/recurring.ts';
import * as E from '../src/lib/emi.ts';
import { classifySms } from '../src/lib/smsParser.ts';
import { rangePeriod, spendingDaysLeft, trendPeriods } from '../src/lib/format.ts';
import { restoreBackup } from '../src/lib/restore.ts';
import { refreshAll } from '../src/lib/refresh.ts';
import { useSettings } from '../src/store/settings.ts';
import { sent, setPermission } from './shims/expo-notifications.mjs';

async function fresh() {
  const db = openTestDb();
  await migrateDb(db);
  await useSettings.getState().load(db);
  setPermission({ granted: true, canAskAgain: true });
  return db;
}

const now = Date.now() - 60000;
const loan = { title: 'Bike', amount: 500, next_date: now, first_due: now, kind: 'emi', tenure_months: 2 };
const debit = { id: 'd1', address: 'JK-IOBCHN-S', body: 'Rs.2000.00 debited from a/c XX0327 on 20-12-2026 to VPA ravi@okaxis UPI Ref 412345670001 -IOB', date: now };
const read = async db => (await R.listRecurring(db))[0];
const pay = async db => B.markRecurringPaid(db, await read(db), now);
const account = (db, name = 'Bank') => R.saveAccount(db, { name, last4: '0327' });
const pending = async db => (await R.listSms(db, ['pending']))[0];
const txns = db => R.listTxns(db);
const cashIn = { kind: 'in', date: now, amount: 500 };
const lend = (db, id) => R.saveLending(db, { amount: 500, account_id: id, lent_on: now - 60000, person: 'Ravi', remind_at: null });

test('F01 malformed, partial, duplicate and broken-link backups preserve all current entries', async () => {
  const db = await fresh();
  const id = await R.saveTxn(db, { type: 'expense', amount: 500, date: now });
  const b = await R.exportAll(db);
  const t = b.data.transactions[0];
  for (const transactions of [[{ typo: true }], [t, t], [{ ...t, amount: 'x' }], [{ ...t, account_id: 'missing' }]]) {
    await assert.rejects(R.importAll(db, { ...b, data: { ...b.data, transactions } }));
  }
  await assert.rejects(R.importAll(db, { app: 'money-manager', data: { transactions: [] } }));
  const faulty = { ...db, runAsync: async (sql, params) => {
    if (sql.includes('INSERT INTO transactions')) throw new Error('restore write failure');
    return db.runAsync(sql, params);
  } };
  await assert.rejects(R.importAll(faulty, b), /restore write failure/);
  assert.equal((await R.getTxn(db, id)).amount, 500);
});

test('F02 wipe clears linked Pocket rows and reminders, keeps standalone savings', async () => {
  const db = await fresh();
  const a = await account(db);
  await R.savePocket(db, cashIn);
  await R.savePocket(db, { ...cashIn, account_id: a });
  await lend(db, a);
  await R.wipeAll(db);
  const p = await R.pocketSummary(db);
  assert.deepEqual([p.total, p.inBalance, (await R.listLendings(db)).length, (await txns(db)).length], [500, 0, 0, 0]);
});

test('F03 editing a foreign SMS is read-only until an INR amount is saved once', async () => {
  const db = await fresh();
  await S.processSmsBatch(db, [{ id: 'u1', address: 'JM-ICICIT-S', date: now, body: 'USD 12.50 spent using ICICI Bank Card XX7004 on 03-Dec-26 on SAMPLE APP. Avl Limit: INR 95,899.53.' }]);
  const draft = await S.readPending(db, (await pending(db)).id);
  await assert.rejects(S.acceptPendingSms(db, draft));
  assert.equal((await txns(db)).length, 0);
  assert.equal((await pending(db)).id, draft.id);
  await S.acceptPendingSms(db, draft, { amount: 1050 }, { addNew: true });
  await assert.rejects(S.acceptPendingSms(db, draft, { amount: 1050 }, { addNew: true }));
  assert.deepEqual((await txns(db)).map(t => t.amount), [1050]);
  assert.equal(JSON.parse((await R.listSms(db, ['imported']))[0].parsed).amount, 1050);
});

test('F04 review and different merchants require explicit confirmation', async () => {
  for (const autoImport of [false, true]) {
    const db = await fresh();
    const a = await account(db);
    const id = await R.saveTxn(db, { type: 'expense', date: now, amount: 2000, account_id: a, merchant: 'Dentist', payment_mode: 'upi' });
    const res = await S.processSmsBatch(db, [debit], { autoImport });
    assert.deepEqual([res.matched, res.pending, (await R.getTxn(db, id)).sms_hash], [0, 1, null]);
    assert.equal((await S.acceptAllPending(db, [await pending(db)])).skipped, 1);
  }
});

test('F05 reversal, negated debit and unconfirmed refund', () => {
  const parse = body => classifySms('AD-HDFCBK-S', body);
  assert.equal(parse('Rs.500.00 debited from A/c XX0327 has been reversed and credited back to your account.').txn.kind, 'credit');
  assert.equal(parse('Your account XX0327 was not debited for Rs.500.00.').status, 'ignore');
  assert.equal(parse('Your refund of Rs.500.00 is being processed.').status, 'ignore');
});

test('F06 exact suffix wins, competing matches stay pending', async () => {
  const db = await fresh();
  await R.saveAccount(db, { name: 'Short', last4: '27' });
  const id = await account(db);
  assert.equal((await R.findAccountByTail(db, '0327')).id, id);
  await account(db, 'Second');
  assert.equal(await R.findAccountByTail(db, '0327'), null);
  await S.processSmsBatch(db, [debit]);
  assert.equal(JSON.parse((await pending(db)).parsed).needsAccount, true);
});

test('F07 a pending SMS cannot be posted to a deleted account', async () => {
  const db = await fresh();
  const a = await account(db);
  await S.processSmsBatch(db, [debit], { autoImport: false });
  await R.deleteAccountWith(db, a, { kind: 'detach' });
  const m = await pending(db);
  await assert.rejects(S.acceptPendingSms(db, m));
  assert.equal((await pending(db)).id, m.id);
  assert.equal((await txns(db)).length, 0);
});

test('F08 identical alerts a day apart count twice, rescan adds nothing', async () => {
  const db = await fresh();
  const body = 'Rs.50.00 debited from a/c XX0327 by UPI to SHOP -IOB';
  const rows = [{ ...debit, body, date: now - 864e5 }, { ...debit, body, id: 'd2' }];
  assert.equal((await S.processSmsBatch(db, rows)).added, 2);
  assert.equal((await S.processSmsBatch(db, rows)).duplicates, 2);
});

test('F09 12,100 inbox rows, tied timestamps, inclusive lower and exclusive upper bounds', async () => {
  const all = Array.from({ length: 12100 }, (_, i) => ({ date: Math.floor(i / 11), id: String(i + 1) })).reverse();
  const readPage = async (from, size, end, id) => all.filter(r => r.date >= from && (r.date < end || (r.date === end && +r.id < +id))).slice(0, size);
  const out = await S.readWindow(2, 1090, readPage);
  assert.deepEqual(out, all.filter(r => r.date >= 2 && r.date < 1090));
  await assert.rejects(S.readWindow(2, 1090, async () => all.slice(0, 1000)));
});

test('F10 another account cannot pay a loan, even with the same amount', async () => {
  const db = await fresh();
  const a = await account(db);
  const b = await account(db, 'B');
  await R.saveRecurring(db, { ...loan, account_id: a, auto_add: 1 });
  const x = await R.saveTxn(db, { amount: 500, type: 'expense', account_id: b, merchant: 'Cafe', source: 'sms', sms_hash: 'abc', date: now });
  assert.equal(await S.payBillFromSms(db, { amount: 500, date: now, text: 'Bike loan EMI' }, x), null);
  await B.processDueRecurring(db);
  assert.equal((await R.getTxn(db, x)).recurring_id, null);
  assert.equal((await txns(db)).find(t => t.recurring_id).account_id, a);
});

test('F11 daily bills can match their own same-day bank expense', async () => {
  const db = await fresh();
  const id = await R.saveRecurring(db, { title: 'Tea', amount: 100, frequency: 'daily', next_date: now, auto_add: 1 });
  await R.saveTxn(db, { amount: 100, type: 'expense', merchant: 'Tea', source: 'sms', sms_hash: 'tea', date: now });
  await B.processDueRecurring(db);
  assert.equal((await txns(db)).length, 1);
  assert.equal((await R.listBillPayments(db, id)).length, 1);
});

test('F12 failed payment rolls back, concurrent taps post one occurrence', async () => {
  const db = await fresh();
  const id = await R.saveRecurring(db, loan);
  const faulty = { ...db, runAsync: async (sql, params) => {
    if (sql.includes('INSERT INTO recurring')) throw new Error('write fault');
    return db.runAsync(sql, params);
  }};
  await assert.rejects(pay(faulty), /write fault/);
  assert.equal((await txns(db)).length, 0);
  const bill = await read(db);
  await Promise.all([B.markRecurringPaid(db, bill), B.markRecurringPaid(db, bill)]);
  assert.deepEqual([(await R.listBillPayments(db, id)).length, (await read(db)).paid_count], [1, 1]);
});

test('F13 deleting an older auto EMI reopens only that due date, survives restore', async () => {
  const db = await fresh();
  const d = dayjs().subtract(2, 'month').startOf('day').valueOf();
  const id = await R.saveRecurring(db, { ...loan, first_due: d, next_date: d, tenure_months: 3, auto_add: 1 });
  await B.processDueRecurring(db);
  const before = await R.listBillPayments(db, id);
  assert.equal(before.length, 3);
  await R.deleteTxn(db, before[0].id);
  const next = await fresh();
  await R.importAll(next, await R.exportAll(db));
  await B.processDueRecurring(next);
  const after = await read(next);
  assert.deepEqual([after.next_date, after.paid_count, after.active], [d, 2, 1]);
  assert.equal(E.loanStatus({ ...after, tenure_months: 5 }, now + 86400000).overdue, 1);
  await pay(next);
  assert.deepEqual([(await read(next)).active, (await R.listBillPayments(next, id)).length], [0, 3]);
});

test('F14 and F15 linked payments cannot be duplicated or turned into income', async () => {
  const db = await fresh();
  await R.saveRecurring(db, loan);
  await pay(db);
  await lend(db, await account(db));
  for (const t of await txns(db)) await R.duplicateTxn(db, t.id);
  assert.equal((await txns(db)).length, 2);
  const payment = (await txns(db)).find(t => t.recurring_id);
  await assert.rejects(R.saveTxn(db, { ...payment, type: 'income', amount: 10 }));
  await assert.rejects(R.saveTxn(db, { ...payment, amount: 10 }));
  assert.equal((await R.getTxn(db, payment.id)).amount, 500);
});

test('F16 bulk account move preserves future posting, bulk deletion reconciles loan', async () => {
  const db = await fresh();
  const a = await account(db);
  const b = await account(db, 'B');
  await R.saveRecurring(db, { ...loan, account_id: a });
  await pay(db);
  await R.deleteAccountWith(db, a, { kind: 'move', to: b });
  assert.equal((await read(db)).account_id, b);
  const affected = await R.deleteAccountWith(db, b, { kind: 'deleteTxns' });
  assert.deepEqual([...affected.bills], [(await read(db)).id]);
  await B.syncAffectedReminders(db, affected);
  assert.deepEqual([(await read(db)).paid_count, (await txns(db)).length], [0, 0]);
});

test('F17 detached loan debit deletion keeps the repayment', async () => {
  const db = await fresh();
  const a = await account(db);
  const id = await lend(db, a);
  await R.receiveLending(db, id, 200, a);
  await R.deleteAccountWith(db, a, { kind: 'detach' });
  await R.deleteTxn(db, 'lend-' + id);
  assert.equal((await R.getLending(db, id)).returned, 200);
});

test('F18 Pocket income cannot be consumed by repayment suggestions', async () => {
  const db = await fresh();
  const a = await account(db);
  await lend(db, a);
  const p = { ...cashIn, person: 'Ravi', account_id: a };
  const id = await R.savePocket(db, p);
  assert.deepEqual(await R.repaymentCandidates(db), []);
  await R.savePocket(db, { ...p, id, note: 'edit note' });
  assert.equal((await R.listAccounts(db)).find(x => x.id === a).balance, 0);
});

test('F19 and F20 guard edits, moves and deletion, replace mismatched category', async () => {
  const db = await fresh();
  const a = await account(db);
  const id = await R.savePocket(db, cashIn);
  await R.savePocket(db, { ...cashIn, kind: 'out', amount: 400 });
  await assert.rejects(R.savePocket(db, { ...cashIn, id, amount: 100 }));
  await assert.rejects(R.savePocket(db, { ...cashIn, id, account_id: a }));
  await assert.rejects(R.deletePocket(db, id));
  assert.equal((await R.pocketSummary(db)).total, 100);
  const p = await R.savePocket(db, { ...cashIn, account_id: a });
  await R.savePocket(db, { ...cashIn, id: p, kind: 'out', account_id: a });
  await assert.rejects(R.deleteAccountWith(db, a, { kind: 'detach' }), /below zero/);
  assert.equal((await R.pocketSummary(db)).total, 100);
  const x = await R.getTxn(db, 'pocket-' + p);
  assert.equal((await R.listCategories(db)).find(c => c.id === x.category_id).type, 'expense');
});

test('F21 and F22 restore preserves deleted sheet IDs and clears missing legacy tables', async () => {
  const db = await fresh();
  const rows = [['Date','Type','Amount'],['2026-12-01','Expense','123']];
  const pull = target => C.importTransactionRows(target, rows, { idPrefix: 'sheet-', source: 'sheet' });
  await pull(db);
  await R.deleteTxn(db, (await txns(db))[0].id);
  const bk = await R.exportAll(db);
  const next = await fresh();
  await R.importAll(next, bk);
  assert.equal((await pull(next)).added, 0);
  await R.savePocket(next, cashIn);
  delete bk.data.pocket;
  await R.importAll(next, { ...bk, version: 1 });
  assert.equal((await R.pocketSummary(next)).total, 0);
});

test('F23 and F36 restored alerts use new IDs and denied permission leaves no alert', async () => {
  const db = await fresh();
  const future = now + 10 * 86400000;
  await B.saveBill(db, { title: 'Power', amount: 100, next_date: future });
  const old = (await read(db)).notification_id;
  const n = sent.length;
  const next = await fresh();
  await restoreBackup(next, await R.exportAll(db));
  // the due reminder + 7 daily "still not paid" repeats after the due date
  assert.equal(sent.length, n + 8);
  assert.notEqual((await read(next)).notification_id, old);
  setPermission({ granted: false, canAskAgain: false });
  await B.saveBill(next, { ...await read(next) });
  assert.equal((await read(next)).notification_id, null);
});

test('F25 exported CSV imports exactly once, preserving repeated spends', async () => {
  const db = await fresh();
  const row = '2026-12-01,Expense,99,Cafe';
  await C.importTransactionsCsvText(db, ['Date,Type,Amount,Merchant', row, row].join('\n'));
  const out = C.toCsv(await C.transactionTable(db));
  assert.equal((await C.importTransactionsCsvText(db, out)).existing, 2);
  assert.equal((await txns(db)).length, 2);
  const empty = await fresh();
  assert.equal((await C.importTransactionsCsvText(empty, out)).added, 2);
  assert.equal((await C.importTransactionsCsvText(empty, out)).added, 0);
});

test('F26 CSV matching distinguishes the same amount on other accounts', async () => {
  const db = await fresh();
  await account(db, 'A');
  const b = await account(db, 'B');
  await R.saveTxn(db, { type: 'expense', date: now, amount: 500, merchant: 'Cafe', account_id: b });
  const csv = 'Date,Time,Type,Amount,Merchant,Account\n' + dayjs(now).format('YYYY-MM-DD,HH:mm') + ',Expense,500,Cafe,A';
  assert.equal((await C.importTransactionsCsvText(db, csv)).added, 1);
});

test('F27 and F28 invalid dates, times, incomplete and self transfers have no side effects', async () => {
  const db = await fresh();
  const csv = ['Date,Time,Type,Amount,Account,To Account','2026-02-31,00:00,Expense,99,Cash,','2026-02-03,26:00,Expense,99,Cash,',
    '2026-12-01,00:00,Transfer,500,Bank,','2026-12-01,00:00,Transfer,500,Bank,Bank'].join('\n');
  assert.equal((await C.importTransactionsCsvText(db, csv)).skipped, 4);
  assert.equal((await txns(db)).length, 0);
  assert.equal((await R.listAccounts(db)).length, 1);
});

test('F29 and F30 trend ends on selected day, including salary month rollover', () => {
  const p = rangePeriod(dayjs('2026-01-01'), dayjs('2026-12-20'));
  const trend = trendPeriods(p, 6, 1);
  assert.deepEqual(trend.map(x => x.start.month() + 1), [7,8,9,10,11,12]);
  assert.equal(trend.at(-1).to, p.to);
  const salary = trendPeriods(p, 6, 25);
  assert.equal(salary.at(-1).start.format('YYYY-MM-DD'), '2026-11-25');
  assert.equal(salary.at(-1).to, p.to);
});

test('F31 spending days include today through the final calendar day', () => {
  const end = dayjs('2027-01-01').valueOf();
  assert.equal(spendingDaysLeft(end, dayjs('2026-12-30T12:00').valueOf()), 2);
  assert.equal(spendingDaysLeft(end, dayjs('2026-12-31T23:50').valueOf()), 1);
});

test('F33 editing only the title in February preserves the original due day', async () => {
  const db = await fresh();
  for (const year of [2024, 2026]) {
    const first = dayjs(year + '-01-31T09:00').valueOf();
    assert.equal(E.emisDueBy(first, E.emiDueDate(first, 1)), 2);
  }
  await B.saveBill(db, { title: 'Rent', amount: 100, next_date: dayjs('2026-01-31T09:00').valueOf() });
  await pay(db);
  await B.saveBill(db, { ...await read(db), title: 'Edited' });
  await pay(db);
  assert.equal(dayjs((await read(db)).next_date).format('YYYY-MM-DD'), '2026-03-31');
});

test('F34 and F35 round the final zero-interest installment, reject excessive tenure', async () => {
  const db = await fresh();
  const p = { principal: 1000, emi: 333.33, yearlyRate: 0, months: 3, firstDue: now };
  assert.deepEqual(E.emiSchedule(p).map(x => x.emi), [333.33,333.33,333.34]);
  assert.equal(E.loanInfo({ ...p, paid: 2 }).remaining, 333.34);
  assert.equal(E.loanInfo({ ...p, paid: 2, paidIndices: new Set([1, 2]) }).remaining, 333.33);
  const six = E.emiSchedule({ ...p, emi: 166.67, months: 6 });
  assert.deepEqual([six[5].emi, six[5].interest, six[5].principal], [166.65, 0, 166.65]);
  await assert.rejects(B.saveBill(db, { ...loan, tenure_months: 999999999 }));
  assert.equal(E.installmentAmount({ ...loan, amount: p.emi, loan_amount: 1000, tenure_months: 3, next_date: E.emiDueDate(now, 2) }), 333.34);
  await B.saveBill(db, { ...loan, amount: p.emi, loan_amount: 1000, tenure_months: 3 });
  await pay(db);
  await pay(db);
  await pay(db);
  assert.equal((await txns(db)).reduce((n,t) => n + Math.round(t.amount * 100), 0), 100000);
});

test('F37 restart a v1 upgrade after a partial column addition', async () => {
  const db = openTestDb();
  await db.execAsync(SCHEMA_V1);
  await db.execAsync('PRAGMA user_version=1; ALTER TABLE accounts ADD COLUMN sort INTEGER NOT NULL DEFAULT 0;');
  await migrateDb(db);
  await migrateDb(db);
  assert.equal((await db.getFirstAsync('PRAGMA user_version')).user_version, 15);
});

test('F38 and F39 guard withdrawal and show full notification scope', async () => {
  const db = await fresh();
  const id = await R.saveGoal(db, { name: 'Test', target: 500, saved: 100 });
  await assert.rejects(R.addToGoal(db, id, -500));
  assert.equal((await R.listGoals(db))[0].saved, 100);
  for (let i = 0; i < 301; i++) await R.addNotification(db, { kind: 'sms', title: 'New', created_at: now + i });
  assert.equal((await R.listNotifications(db)).length, 301);
  assert.equal(await R.unreadNotificationCount(db), 301);
  assert.equal(await R.deleteNotifications(db), 301);
  assert.equal(await R.unreadNotificationCount(db), 0);
});

test('F41 a failed sync does not claim success', async () => {
  const db = await fresh();
  useSettings.setState({ sheetUrl: 'https://docs.google.com/spreadsheets/d/mock', sheetPull: true });
  const old = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('simulated offline'); };
  try {
    assert.match(await refreshAll(db), /Failed: sheet/);
  } finally {
    globalThis.fetch = old;
    await useSettings.getState().load(db);
  }
});

test('F04 a different payee cannot claim a posted bill for the same amount', async () => {
  const db = await fresh();
  const a = await account(db);
  await R.saveRecurring(db, { title: 'Dentist', account_id: a, amount: 2000, next_date: now });
  await pay(db);
  const res = await S.processSmsBatch(db, [debit], { autoImport: true });
  assert.deepEqual([res.matched, res.pending, (await txns(db))[0].sms_hash], [0, 1, null]);
});

test('F04 late conflicting manual entry stays separate until an explicit choice', async () => {
  const db = await fresh();
  const a = await account(db);
  await S.processSmsBatch(db, [debit], { autoImport: false });
  const id = await R.saveTxn(db, { type: 'expense', date: now, amount: 2000, account_id: a, merchant: 'Dentist', payment_mode: 'upi' });
  await assert.rejects(S.acceptPendingSms(db, await pending(db)), /Possible duplicate/);
  assert.deepEqual(JSON.parse((await pending(db)).parsed).dupOf, [id]);
  await S.acceptPendingSms(db, await pending(db), {}, { addNew: true });
  assert.equal((await txns(db)).length, 2);
  assert.equal((await R.getTxn(db, id)).sms_hash, null);
});

test('iOS Google callback follows the build client ID and omits missing or invalid schemes', async () => {
  const { default: configure } = await import('../app.config.js');
  const config = JSON.parse((await import('node:fs')).readFileSync(new URL('../app.json', import.meta.url), 'utf8')).expo;
  const before = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
  const plugin = () => configure({ config }).plugins.find(p => p[0] === '@react-native-google-signin/google-signin');
  try {
    for (const id of ['', 'placeholder']) {
      process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID = id;
      assert.equal(plugin(), undefined);
    }
    process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID = '123-sample.apps.googleusercontent.com';
    assert.equal(plugin()[1].iosUrlScheme, 'com.googleusercontent.apps.123-sample');
  } finally {
    if (before == null) delete process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
    else process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID = before;
  }
});

test('F25 Google Sheets, transaction CSV and the sample template use the same 13 columns', async t => {
  const { syncSheet } = await import('../src/lib/sheets.ts');
  const { File } = await import('expo-file-system');
  const db = await fresh();
  const a = await account(db);
  const date = dayjs().startOf('month').hour(9).minute(5);
  const note = 'Lunch, "paid"\n₹125.75';
  const id = await R.saveTxn(db, {
    type: 'expense', date: date.valueOf(), account_id: a, amount: 125.75,
    merchant: 'Shop, A', note, payment_mode: 'upi', source: 'sms',
  });
  const header = ['Date', 'Time', 'Type', 'Amount', 'Category', 'Account', 'To Account', 'Merchant',
    'Note', 'Payment Mode', 'Source', 'Entry ID', 'Linked movement'];
  const expected = [header, [date.format('YYYY-MM-DD'), '09:05', 'expense', 125.75, '', 'Bank', '', 'Shop, A', note, 'UPI', 'sms', id, '']];
  const files = [];
  const old = globalThis.fetch;
  const settings = useSettings.getState();
  t.after(() => {
    globalThis.fetch = old;
    useSettings.setState({ sheetUrl: settings.sheetUrl });
    delete File.prototype.create;
    delete File.prototype.write;
  });
  File.prototype.create = () => {};
  File.prototype.write = text => files.push(C.parseCsv(text));
  await C.exportTransactionsCsv(db);
  await C.shareCsvTemplate();
  assert.deepEqual(files[0], expected.map(row => row.map(String)));
  assert.deepEqual(files[1][0], header);
  assert.deepEqual(files[1].map(row => row.length), [13, 13, 13]);
  for (const row of files[1].slice(1)) assert.deepEqual(row.slice(-2), ['', '']);
  let sheets;
  globalThis.fetch = async (_, init) => {
    sheets = JSON.parse(init.body).sheets;
    return new Response(JSON.stringify({ ok: true }));
  };
  useSettings.setState({ sheetUrl: 'https://script.google.com/macros/s/mock/exec' });
  await syncSheet(db, { send: true, pull: false });
  assert.deepEqual(sheets.Transactions, expected);
  const widths = { Transactions: 13, Monthly: 4, Accounts: 5, Categories: 3, Updated: 1 };
  for (const [name, width] of Object.entries(widths)) {
    assert.ok(sheets[name].length > 1);
    for (const row of sheets[name]) assert.equal(row.length, width, name);
  }
  assert.equal(sheets.Accounts.find(row => row[0] === 'Bank')[3], '0327');
});
