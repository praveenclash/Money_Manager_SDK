// Synthetic data only. Run via npm run test:workflows.
import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from 'dayjs';
import { openTestDb } from './shims/test-db.ts';
import { bindApprovedOwner, needsOwnerVerification } from '../src/db/localOwner.ts';
import { migrateDb, SCHEMA_V1 } from '../src/db/schema.ts';
import * as R from '../src/db/repo.ts';
import * as S from '../src/lib/smsImport.ts';
import * as C from '../src/lib/csv.ts';
import * as B from '../src/lib/recurring.ts';
import * as E from '../src/lib/emi.ts';
import { classifySms } from '../src/lib/smsParser.ts';
import { monthPeriod, rangePeriod, spendingDaysLeft, trendPeriods, paymentForAccount, paymentModesFor, transferMode } from '../src/lib/format.ts';
import { restoreBackup } from '../src/lib/restore.ts';
import { refreshAll } from '../src/lib/refresh.ts';
import { useSettings } from '../src/store/settings.ts';
import { scheduled, sent, setPermission } from './shims/expo-notifications.mjs';
import { syncCardAlerts } from '../src/lib/notify.ts';
import { saveCardSettings, loadCards, initialCardBalance, lastClosing, saveOpeningBill } from '../src/lib/creditCard.ts';
import { activityTotals, currentBalances } from '../src/lib/activityReport.ts';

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

test('Card setup accepts grouped limits and zero available credit, rejects impossible or malformed limits', () => {
  assert.deepEqual(initialCardBalance('1,00,000', '75,000'), { limit: 100000, available: 75000, used: 25000, opening: -25000 });
  assert.equal(initialCardBalance('100', '99.99').opening, -0.01);
  assert.equal(initialCardBalance('100', '0').opening, -100);
  assert.equal(initialCardBalance('100', '').available, 100);
  for (const pair of [['', '500'], ['0', '0'], ['100', '101'], ['100', '-1'], ['100', '2.123'], ['1,2', '0'], ['abc', '0']]) {
    assert.ok(initialCardBalance(...pair).error);
  }
});

test('Card to bank is a transfer, preserves net worth, reconciles edits, repayments, deletion and restore', async () => {
  const db = await fresh();
  const bank = await account(db);
  const start = initialCardBalance('1,00,000', '75,000');
  const card = await R.saveAccount(db, { name: 'Platinum', type: 'card', credit_limit: start.limit, opening_balance: start.opening, statement_day: 9, payment_day: 29 });
  const readCard = async () => (await loadCards(db))[0];
  const verify = async (available, bankBalance) => {
    const ledger = await readCard();
    assert.deepEqual([ledger.available, ledger.liability, ledger.card.statement_day, ledger.card.payment_day], [available, 100000 - available, 9, 29]);
    const accounts = await R.listAccounts(db);
    assert.equal(accounts.find(a => a.id === bank).balance, bankBalance);
    assert.equal(accounts.reduce((n, a) => n + a.balance, 0), -25000);
    const summary = await R.summary(db, now - 1000, now + 1000);
    assert.deepEqual([summary.income, summary.expense], [0, 0]);
  };
  await verify(75000, 0);
  const move = { type: 'transfer', date: now, account_id: card, to_account_id: bank, amount: 5000, payment_mode: transferMode('card') };
  const id = await R.saveTxn(db, move);
  await verify(70000, 5000);
  const [row] = await R.listTxns(db);
  assert.deepEqual([row.account_type, row.to_account_type, row.payment_mode], ['card', 'bank', 'card']);
  assert.equal((await readCard()).history[0].bank_destination, 'Bank');
  await R.saveTxn(db, { ...move, id, amount: 7500 });
  await verify(67500, 7500);
  const repayment = await R.saveTxn(db, { ...move, account_id: bank, to_account_id: card, amount: 1000, payment_mode: transferMode('bank') });
  await R.importAll(db, await R.exportAll(db));
  await verify(68500, 6500);
  await R.deleteTxn(db, repayment);
  await R.deleteTxn(db, id);
  await R.saveAccount(db, { id: card, name: 'Renamed', type: 'card', opening_balance: start.opening });
  await verify(75000, 0);
});

test('Existing bank credit and card debit SMS merge into one card-funded transfer', async () => {
  const db = await fresh();
  const bank = await account(db);
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', credit_limit: 5000 });
  const sms = { date: now, amount: 900, source: 'sms', payment_mode: 'upi' };
  const inId = await R.saveTxn(db, { ...sms, type: 'income', account_id: bank, sms_hash: 'in' });
  const outId = await R.saveTxn(db, { ...sms, type: 'expense', account_id: card, sms_hash: 'out' });
  await R.smsEntriesToTransfer(db, { from: card, to: bank, inId, outId });
  const rows = await R.listTxns(db);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].type, rows[0].payment_mode, (await loadCards(db))[0].available], ['transfer', 'card', 4100]);
});

test('Cash overrides stale modes while banks, cards and wallets default to compatible methods', () => {
  assert.deepEqual(paymentModesFor('cash').map(m => m.key), ['cash']);
  for (const previous of [null, 'upi', 'netbanking', 'card', 'other']) assert.equal(paymentForAccount('cash', previous), 'cash');
  assert.equal(paymentForAccount('bank', 'cash'), 'upi');
  assert.equal(paymentForAccount('bank', 'netbanking'), 'netbanking');
  assert.equal(paymentForAccount('card'), 'card');
  assert.equal(paymentForAccount('card', 'upi'), 'upi');
  assert.equal(paymentForAccount('wallet', 'cash'), 'upi');
  assert.equal(transferMode('cash'), 'cash');
  assert.equal(transferMode('bank'), 'netbanking');
});

test('v17 manual Cash expense is repaired once on startup, including reports and CSV', async () => {
  const db = await fresh();
  const cash = await R.saveAccount(db, { name: 'Pocket', type: 'cash', opening_balance: 1000 });
  const id = await R.saveTxn(db, { type: 'expense', account_id: cash, date: now, amount: 120, payment_mode: 'upi', note: 'Lunch' });
  const original = await R.getTxn(db, id);
  const balances = await R.listAccounts(db);
  await db.execAsync('PRAGMA user_version = 17');
  await migrateDb(db);
  await migrateDb(db);
  assert.equal((await db.getFirstAsync('PRAGMA user_version')).user_version, 27);
  assert.deepEqual(await R.getTxn(db, id), { ...original, payment_mode: 'cash', cash_review_mode: 'upi' });
  assert.deepEqual(await R.listAccounts(db), balances);
  assert.equal(balances.find(a => a.id === cash).balance, 880);
  assert.deepEqual(await R.paymentModeTotals(db, now - 1, now + 1), [{ payment_mode: 'cash', total: 120, count: 1 }]);
  const table = await C.transactionTable(db);
  assert.equal(table.length, 2);
  assert.equal(table[1][table[0].indexOf('Payment Mode')], 'Cash');
});

test('Upgrade and old backup restore fix only manual Cash sources without bank evidence', async () => {
  const db = await fresh();
  const cash = await R.saveAccount(db, { name: 'Pocket', type: 'cash', archived: 1 });
  const bank = await R.saveAccount(db, { name: 'Cash', type: 'bank' });
  const row = { type: 'expense', date: now, amount: 10, account_id: cash, payment_mode: 'upi' };
  const add = overrides => R.saveTxn(db, { ...row, ...overrides });
  const corrected = new Set([
    await add({ type: 'income' }),
    await add({ type: 'transfer', to_account_id: bank, payment_mode: 'netbanking' }),
    await add({ payment_mode: 'card' }),
  ]);
  await add({ type: 'transfer', account_id: bank, to_account_id: cash });
  await add({ account_id: bank });
  await add({ account_id: null });
  await add({ payment_mode: 'cash' });
  await add({ source: 'sms' });
  await add({ source: 'sheet' });
  await add({ sms_hash: 'bank-debit' });
  const linked = await add({});
  await R.insertSms(db, { id: 'linked', address: 'BANK', body: '', date: now, status: 'imported', txn_id: linked });
  const old = await R.exportAll(db);
  const expected = old.data.transactions.map(t => corrected.has(t.id)
    ? { ...t, payment_mode: 'cash', cash_review_mode: t.type === 'transfer' ? null : t.payment_mode } : t);
  await db.execAsync('PRAGMA user_version = 17');
  await migrateDb(db);
  assert.deepEqual((await R.exportAll(db)).data.transactions, expected);
  await R.importAll(db, old);
  assert.deepEqual((await R.exportAll(db)).data.transactions, expected);
  await R.importAll(db, await R.exportAll(db));
  assert.deepEqual((await R.exportAll(db)).data.transactions, expected);
});

test('A late debit after Cash repair waits for review, including v18 with the original mode lost', async () => {
  for (const version of [17, 18]) {
    const db = await fresh();
    const cash = (await R.listAccounts(db)).find(a => a.type === 'cash').id;
    const bank = await account(db);
    const id = await R.saveTxn(db, { account_id: cash, date: now, type: 'expense', amount: 2000,
      payment_mode: version === 17 ? 'upi' : 'cash', merchant: 'Ravi' });
    await db.execAsync('ALTER TABLE transactions DROP COLUMN cash_review_mode; PRAGMA user_version=' + version);
    await migrateDb(db);
    await R.importAll(db, await R.exportAll(db));
    const result = await S.processSmsBatch(db, [debit], { autoImport: true });
    assert.deepEqual([result.added, result.matched, result.pending], [0, 0, 1]);
    const pending = await R.listSms(db, ['pending']);
    assert.deepEqual(JSON.parse(pending[0].parsed).dupOf, [id]);
    assert.equal((await S.acceptAllPending(db, pending)).skipped, 1);
    assert.equal((await R.getTxn(db, id)).account_id, cash);
    await S.linkPendingSms(db, pending[0], id);
    const rows = await R.listTxns(db);
    assert.deepEqual([rows.length, rows[0].account_id, rows[0].payment_mode, rows[0].cash_review_mode], [1, bank, 'upi', null]);
    assert.equal((await S.processSmsBatch(db, [debit])).duplicates, 1);
  }
});

test('Card transfer links both SMS in either order, including delayed Review and repeated scans', async () => {
  for (const incomingFirst of [true, false]) for (const autoImport of [true, false]) {
    const db = await fresh();
    const bank = await account(db);
    const card = await R.saveAccount(db, { name: 'ICICI', type: 'card', last4: '5566', credit_limit: 50000 });
    const incoming = { id: 'in', address: 'JK-IOBCHN-S', body: 'Rs.300.00 Credited to SB-xxx0327 AcBal:1111.00 CLRBal: 1122.80 [NEFT-UTIB-AXISCN1575357793-TRF-/CUST/ SWI ] ERAL on 22-12-2026 21:31:56.IOB.', date: now };
    const outgoing = { id: 'out', address: 'AX-ICICIT-S', body: 'INR 300.00 spent using ICICI Bank Card XX5566 on 20-Dec-26 on WALLET. Avl Limit: INR 48,501.00.', date: now + 1000 };
    const pair = incomingFirst ? [incoming, outgoing] : [outgoing, incoming];
    await S.processSmsBatch(db, [pair[0]], { autoImport: true });
    const twins = await R.findTransferTwins(db, { from: card, to: bank, amount: 300, date: now });
    const keep = await R.smsEntriesToTransfer(db, { from: card, to: bank, inId: twins.in?.id, outId: twins.out?.id });
    const result = await S.processSmsBatch(db, [pair[1]], { autoImport });
    if (!autoImport) await S.acceptPendingSms(db, (await R.listSms(db, ['pending']))[0]);
    else assert.equal(result.matched, 1);
    assert.deepEqual((await R.listSms(db, ['imported'])).map(m => m.txn_id), [keep, keep]);
    assert.equal((await S.processSmsBatch(db, pair)).duplicates, 2);
    assert.deepEqual((await R.listTxns(db)).map(t => t.type), ['transfer']);
    assert.equal((await loadCards(db))[0].liability, 300);
  }
});

test('Opening snapshot allocates billed credit to the issuer due date, leaving new charges unbilled', async () => {
  const db = await fresh();
  const created = dayjs('2026-12-21T12:00').valueOf();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', created_at: created, last4: '5566',
    opening_balance: -25000, credit_limit: 100000 });
  await saveCardSettings(db, card, 7, 27, 100000, true);
  const sms = { id: 'bill', address: 'AD-ICICIT-S', date: dayjs('2026-12-07').valueOf(),
    body: 'Your ICICI Credit Card XX5566 statement has been generated. Total amount due Rs.25,000. Minimum due Rs.1,000. Due date 27-Dec-2026.' };
  await S.processSmsBatch(db, [sms]);
  await R.saveTxn(db, { account_id: card, amount: 500, date: created, type: 'expense' });
  const [ledger] = await loadCards(db, created);
  assert.deepEqual([ledger.payable, ledger.unbilled, ledger.available], [25000, 500, 74500]);
  await syncCardAlerts(db, created);
  assert.ok([...scheduled].some(([key, item]) => key.startsWith('card:' + card + ':') && dayjs(item.trigger.date).format('YYYY-MM-DD') === '2026-12-27'));
  const bank = await account(db);
  await R.saveTxn(db, { account_id: bank, to_account_id: card, type: 'transfer', amount: 5000, date: created + 1000 });
  const [late] = await loadCards(db, dayjs('2026-12-29').valueOf());
  assert.deepEqual([late.overdue, late.unbilled, late.liability], [20000, 500, 20500]);
});

test('Card added after an unpaid statement: the bill typed in setup is due on the due day, not unbilled', async () => {
  const db = await fresh();
  const created = dayjs('2026-12-21T12:00').valueOf();
  assert.deepEqual([lastClosing(created, 7), lastClosing(dayjs('2026-12-05T12:00').valueOf(), 7), lastClosing(dayjs('2027-03-15').valueOf(), 31)].map((d) => dayjs(d).format('YYYY-MM-DD')), ['2026-12-07', '2026-11-07', '2027-02-28']);
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', created_at: created, opening_balance: -25000, credit_limit: 100000 });
  await saveCardSettings(db, card, 7, 27, 100000, true);
  const [before] = await loadCards(db, created);
  assert.deepEqual([before.payable, before.unbilled], [0, 25000]);
  await saveOpeningBill(db, { id: card, statement_day: 7, payment_day: 27 }, 25000, created);
  await R.saveTxn(db, { account_id: card, amount: 500, date: created, type: 'expense' });
  const [ledger] = await loadCards(db, created);
  assert.deepEqual([ledger.payable, ledger.unbilled, ledger.available, ledger.liability], [25000, 500, 74500, 25500]);
  await syncCardAlerts(db, created);
  assert.ok([...scheduled].some(([key, item]) => key.startsWith('card:' + card + ':') && dayjs(item.trigger.date).format('YYYY-MM-DD') === '2026-12-27'));
  const [late] = await loadCards(db, dayjs('2026-12-29').valueOf());
  assert.deepEqual([late.overdue, late.unbilled, late.liability], [25000, 500, 25500]);
});

test('Future card transfers show in Activity but affect both account balances only when due', async () => {
  const db = await fresh();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', credit_limit: 50000 });
  const bank = await account(db);
  const due = Date.now() + 86400000;
  await R.saveTxn(db, { type: 'transfer', amount: 5000, date: due, account_id: card, to_account_id: bank });
  const balances = async at => {
    const all = await R.listAccounts(db, false, at);
    return [all.find(a => a.id === card).balance, all.find(a => a.id === bank).balance, (await loadCards(db, at))[0].available];
  };
  assert.equal((await R.listTxns(db)).length, 1);
  assert.deepEqual(await balances(due - 1), [0, 0, 50000]);
  assert.deepEqual(await balances(due), [-5000, 5000, 45000]);
  await R.updateAccountSmsBalance(db, bank, 800, now, 'prior');
  assert.deepEqual(await balances(due - 1), [0, 800, 50000]);
  assert.deepEqual(await balances(due), [-5000, 5800, 45000]);
});

test('Cash and card EMI modes agree across posting, reports, CSV and legacy restore', async () => {
  const db = await fresh();
  for (const [type, amount] of [['cash', 500], ['card', 600]]) {
    const account_id = await R.saveAccount(db, { name: type, type });
    const id = await B.saveBill(db, { ...loan, amount, account_id });
    await B.markRecurringPaid(db, (await R.listRecurring(db)).find(b => b.id === id), now);
  }
  const check = async () => {
    assert.deepEqual((await R.listTxns(db)).map(t => t.payment_mode).sort(), ['card','cash']);
    assert.deepEqual((await C.transactionTable(db)).slice(1).map(r => r[9]).sort(), ['Card','Cash']);
    assert.deepEqual((await R.paymentModeTotals(db, now - 1, now + 1)).map(m => m.payment_mode), ['card','cash']);
  };
  await check();
  const backup = await R.exportAll(db);
  for (const row of backup.data.transactions) row.payment_mode = 'other';
  await R.importAll(db, backup);
  await check();
});

test('CSV conflict uses the Cash account on import and keeps the original mode for later review', async () => {
  const db = await fresh();
  const csv = 'Date,Type,Amount,Account,Payment Mode\n2026-12-21,Expense,450,Cash,UPI';
  assert.equal((await C.importTransactionsCsvText(db, csv)).added, 1);
  const backup = await R.exportAll(db);
  assert.equal(backup.data.transactions[0].payment_mode, 'cash');
  assert.equal(backup.data.transactions[0].cash_review_mode, 'upi');
  await R.importAll(db, backup);
  assert.deepEqual((await R.exportAll(db)).data.transactions, backup.data.transactions);
  assert.equal((await C.importTransactionsCsvText(db, csv)).existing, 1);
});

test('Local owner survives logout, restart and restore, stays out of exports and blocks other accounts', async () => {
  const db = await fresh();
  const settings = useSettings.getState();
  const owner = { id: 'owner', email: 'first@example.org' };
  await settings.set(db, 'authUser', owner);
  await bindApprovedOwner(db, owner.id);
  await R.saveTxn(db, { type: 'expense', date: now, amount: 120 });
  const backup = await R.exportAll(db);
  assert.ok(!backup.data.settings.some(s => s.key === 'localOwnerId'));
  backup.data.settings.push({ key: 'localOwnerId', value: JSON.stringify('different') });
  await R.importAll(db, backup);
  await settings.set(db, 'authUser', null);
  await settings.load(db);
  await assert.rejects(settings.set(db, 'authUser', { id: 'different' }), /another Google account/);
  assert.equal(useSettings.getState().authUser, null);
  await settings.set(db, 'authUser', owner);
  assert.equal((await R.listTxns(db))[0].amount, 120);
  await R.resetAll(db);
  await settings.load(db);
  assert.equal(await needsOwnerVerification(db), false);
  await R.saveTxn(db, { type: 'expense', date: now, amount: 50 });
  assert.equal(await needsOwnerVerification(db), true);
  await assert.rejects(settings.signIn(db, owner, false), /Unlock/);
  await settings.signIn(db, owner, true);
  await bindApprovedOwner(db, owner.id);
});

test('v16 missing card tables upgrades without losing existing cards or payments', async () => {
  const db = await fresh();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card' });
  await R.saveTxn(db, { type: 'expense', amount: 120, account_id: card, date: now });
  await db.execAsync('DROP TABLE card_events; PRAGMA user_version=16');
  await migrateDb(db);
  await migrateDb(db);
  assert.equal((await loadCards(db))[0].liability, 120);
});

test('A late first repayment keeps the opening debt in its original statement', async () => {
  const db = await fresh();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', opening_balance: -10000 });
  await db.runAsync('UPDATE accounts SET created_at=? WHERE id=?', [dayjs('2026-01-01').valueOf(), card]);
  const bank = await account(db);
  const at = dayjs('2026-02-15').valueOf();
  const payment = await R.saveTxn(db, { type: 'transfer', amount: 1000, account_id: bank, to_account_id: card, date: at });
  const [ledger] = await loadCards(db, at);
  assert.deepEqual([ledger.overdue, ledger.unbilled, ledger.statements[0]?.remaining], [9000, 0, 9000]);
  await R.deleteTxn(db, payment);
  assert.equal((await loadCards(db, at))[0].overdue, 10000);
});

test('Issuer-only statement stays due, supports reminders and reconciles backfilled charges and payments', async () => {
  const db = await fresh();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', last4: '5566' });
  const bank = await account(db);
  const at = dayjs('2026-01-10').valueOf();
  const close = dayjs('2026-01-07').valueOf();
  await saveCardSettings(db, card, 7, 27, 10000, true);
  await S.processSmsBatch(db, [{ id: 'issuer', address: 'AD-ICICIT-S', date: close,
    body: 'ICICI Bank Credit Card XX5566 statement generated on 07-01-2026. Total amount due Rs. 5000.00 Minimum due Rs. 300.00 Due date 27-01-2026.' }]);
  const ledger = async () => (await loadCards(db, at))[0];
  assert.equal((await ledger()).payable, 5000);
  assert.equal((await R.listTxns(db)).length, 0);
  await syncCardAlerts(db, at);
  const alerts = () => [...scheduled.keys()].filter(k => k.startsWith('card:' + card + ':'));
  assert.ok(alerts().length);
  await R.saveTxn(db, { type: 'transfer', amount: 1200, account_id: bank, to_account_id: card, date: at });
  assert.equal((await ledger()).payable, 3800);
  await R.saveTxn(db, { type: 'expense', amount: 5000, account_id: card, date: close });
  assert.equal((await ledger()).payable, 3800);
  await R.saveTxn(db, { type: 'transfer', amount: 3800, account_id: bank, to_account_id: card, date: at });
  assert.equal((await ledger()).liability, 0);
  await syncCardAlerts(db, at);
  assert.equal(alerts().length, 0);
});

test('A subscription AutoPay cannot pay a bike EMI or stall its own auto-add', async () => {
  const db = await fresh();
  const bank = await account(db);
  const id = await B.saveBill(db, { ...loan, account_id: bank, auto_add: 1 });
  await S.processSmsBatch(db, [{ ...debit, body: 'Rs.500.00 debited from a/c XX0327 to VPA netflix@okaxis UPI AutoPay Ref 412345670001 -IOB' }]);
  assert.equal((await read(db)).paid_count, 0);
  assert.equal(await B.processDueRecurring(db), 1);
  assert.equal((await read(db)).paid_count, 1);
  assert.equal((await R.listBillPayments(db, id))[0].source, 'recurring');
  assert.equal((await R.listTxns(db)).length, 2);
});

const upcoming = { id: 'notice', sms_id: 'notice', address: 'bank', date: now, body: 'Bike', status: 'upcoming',
  parsed: JSON.stringify({ amount: 500, accountTail: '0327', merchant: 'Bike', dueDate: now }), txn_id: null };

test('Upcoming double tap and auto-add record one EMI in either order', async () => {
  for (const autoFirst of [true, false]) {
    const db = await fresh();
    const bank = await account(db);
    await B.saveBill(db, { ...loan, account_id: bank, auto_add: 1 });
    await R.insertSms(db, upcoming);
    if (autoFirst) await B.processDueRecurring(db);
    const results = await Promise.all([S.markUpcomingPaid(db, upcoming), S.markUpcomingPaid(db, upcoming)]);
    assert.equal(results[0].id, results[1].id);
    assert.equal(await B.processDueRecurring(db), 0);
    assert.equal((await read(db)).paid_count, 1);
    assert.equal((await R.listTxns(db)).length, 1);
    assert.equal((await R.listSms(db, ['upcoming'])).length, 0);
  }
});

test('Upcoming never uses a debit from another account, even for the same merchant', async () => {
  const db = await fresh();
  const bank = await account(db);
  const other = await R.saveAccount(db, { name: 'Other', last4: '8888' });
  await R.insertSms(db, upcoming);
  await R.saveTxn(db, { type: 'expense', amount: 500, merchant: 'Bike', account_id: other, date: now, source: 'sms', sms_hash: 'other' });
  const result = await S.markUpcomingPaid(db, upcoming);
  assert.equal((await R.getTxn(db, result.id)).account_id, bank);
  assert.equal((await R.listTxns(db)).length, 2);
});

test('Undo and repay retain skipped bill dates, including the end of February', async () => {
  const db = await fresh();
  const first = dayjs('2026-01-31T09:00').valueOf();
  const id = await B.saveBill(db, { title: 'Rent', amount: 700, next_date: first });
  await pay(db);
  await B.skipRecurring(db, await read(db));
  const backup = await R.exportAll(db);
  await R.importAll(db, backup);
  await R.deleteTxn(db, (await R.listBillPayments(db, id))[0].id);
  assert.equal((await read(db)).next_date, first);
  await pay(db);
  assert.equal(dayjs((await read(db)).next_date).format('YYYY-MM-DD'), '2026-03-31');
});

test('An older bill edit cannot overwrite a payment or a skip', async () => {
  const db = await fresh();
  await B.saveBill(db, { title: 'Phone', amount: 700, next_date: now });
  const initial = await read(db);
  await B.skipRecurring(db, initial);
  await assert.rejects(B.saveBill(db, { ...initial, title: 'Phone plan' }, initial.next_date), /changed while editing/);
  assert.ok((await read(db)).next_date > now);
});

test('A same-amount debit from another payee leaves Upcoming open and auto-add works for the right bill', async () => {
  const db = await fresh();
  const bank = await account(db);
  await R.insertSms(db, upcoming);
  const other = await R.saveTxn(db, { type: 'expense', amount: 500, merchant: 'Cafe', account_id: bank, date: now, source: 'sms', sms_hash: 'cafe' });
  assert.equal(await S.resolveUpcoming(db, { amount: 500, date: now, accountTail: '0327' }, other), null);
  await B.saveBill(db, { title: 'Bike', amount: 500, next_date: now, auto_add: 1 });
  assert.equal(await B.processDueRecurring(db), 1);
  const result = await S.markUpcomingPaid(db, upcoming);
  assert.ok(result.linked);
  assert.equal((await R.getTxn(db, result.id)).account_id, bank);
  assert.equal((await R.listTxns(db)).length, 2);
});

test('Ambiguous Upcoming payments roll back without posting or advancing either loan', async () => {
  const db = await fresh();
  const bank = await account(db);
  await R.insertSms(db, upcoming);
  for (const title of ['Bike one', 'Bike two']) await B.saveBill(db, { ...loan, account_id: bank, title });
  await assert.rejects(S.markUpcomingPaid(db, upcoming), /Multiple bills/);
  assert.equal((await R.listTxns(db)).length, 0);
  assert.equal((await R.listSms(db, ['upcoming'])).length, 1);
  assert.ok((await R.listRecurring(db)).every(b => b.paid_count === 0));
});

test('Reports reconcile card EMIs, repayments, Pocket lending, budgets and salary-cycle CSV', async () => {
  const db = await fresh();
  const bank = await account(db);
  const card = await R.saveAccount(db, { name: 'Card', type: 'card' });
  const p = monthPeriod(dayjs('2027-01-06'), 25);
  const date = dayjs('2027-01-03T12:00').valueOf();
  const payDate = dayjs('2027-01-12T12:00').valueOf();
  await R.saveBudget(db, null, 2000);
  await R.saveTxn(db, { type: 'expense', account_id: card, date: p.from, amount: 700, merchant: 'Store', payment_mode: 'card' });
  await R.saveTxn(db, { type: 'expense', account_id: bank, date: p.to, amount: 9000 });
  await R.saveTxn(db, { type: 'transfer', account_id: bank, to_account_id: card, amount: 300, date: payDate });
  const loanId = await B.saveBill(db, { ...loan, account_id: card, amount: 550, loan_amount: 1000, first_due: date, next_date: date });
  await B.markRecurringPaid(db, await read(db), date);
  await R.savePocket(db, { kind: 'in', amount: 1000, date });
  await R.savePocket(db, { kind: 'in', amount: 80, date, account_id: bank });
  const lending = await R.saveLending(db, { pocket: {}, account_id: null, amount: 400, person: 'Ravi', lent_on: date, remind_at: null });
  await R.receiveLending(db, lending, 150, null, payDate);
  await R.receiveLending(db, lending, 100, bank, payDate);
  const [activity] = await activityTotals(db, [p]);
  assert.deepEqual([activity.purchases, activity.repayments, activity.emi, activity.unsplit], [1250, 300, 550, 0]);
  assert.equal(activity.principal + activity.interest, 550);
  assert.ok(activity.interest > 0);
  assert.deepEqual([activity.pocketIn, activity.pocketOut, activity.lent, activity.returned], [1150, 400, 400, 150]);
  const live = await currentBalances(db, payDate);
  assert.deepEqual([live.pocket, live.collect, live.remaining, live.payable, live.unbilled, live.overdue], [750, 150, 550, 950, 0, 0]);
  const sum = await R.summary(db, p.from, p.to);
  assert.deepEqual([sum.income, sum.expense], [80, 1250]);
  for (const fn of [R.categoryTotals, R.weekdayTotals, R.paymentModeTotals, R.topMerchants]) {
    const rows = await fn(db, p.from, p.to);
    assert.equal(rows.reduce((n, row) => n + row.total, 0), sum.expense, fn.name);
  }
  assert.deepEqual((await R.paymentModeTotals(db, p.from, p.to)).map(r => [r.payment_mode, r.total]), [['card', 1250]]);
  for (const fn of [R.dailyTotals, R.monthlyTotals]) {
    const rows = await fn(db, p.from, p.to);
    assert.equal(rows.reduce((n, row) => n + row.expense, 0), sum.expense, fn.name);
  }
  assert.equal((await R.listBudgets(db, p.from, p.to))[0].spent, sum.expense);
  const csv = await C.monthlyReportTable(db, 12, p, 25);
  assert.deepEqual(csv.at(-1).slice(1, 4), ['80.00', '1250.00', '-1170.00']);
  assert.deepEqual(csv.at(-1).slice(5, 10), ['2026-12-25', '2027-01-24', '1250.00', '300.00', '550.00']);
  const custom = rangePeriod(dayjs('2027-01-02'), dayjs('2027-01-07'));
  assert.equal((await activityTotals(db, [custom]))[0].purchases, 550);
  assert.equal((await C.monthlyReportTable(db, 6, custom, 25)).at(-1)[6], '2027-01-07');
  await R.deleteTxn(db, (await R.listBillPayments(db, loanId))[0].id);
  const [updated] = await activityTotals(db, [p]);
  assert.deepEqual([updated.purchases, updated.emi, (await R.summary(db, p.from, p.to)).expense], [700, 0, 700]);
  assert.equal((await currentBalances(db, payDate)).remaining, 1100);
});

test('Credit card alerts follow open bills and cancel after a full payment', async () => {
  const db = await fresh();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', last4: '5566' });
  const bank = await account(db);
  const date = dayjs('2027-01-02').valueOf();
  await saveCardSettings(db, card, 7, 27, 10000, true);
  await R.saveTxn(db, { type: 'expense', account_id: card, amount: 100, date });
  const dates = () => [...scheduled.entries()].filter(([id]) => id.startsWith('card:' + card + ':')).map(([, request]) => dayjs(request.trigger.date).date());
  await syncCardAlerts(db, date);
  await syncCardAlerts(db, date);
  assert.deepEqual(dates(), [20, 24, 26, 27, 28]);
  const paid = dayjs('2027-01-15').valueOf();
  await R.saveTxn(db, { type: 'transfer', account_id: bank, to_account_id: card, amount: 100, date: paid });
  await syncCardAlerts(db, paid);
  assert.deepEqual(dates(), []);
});

test('Issuer first, OTP ignored, later bank SMS links to the manual payment', async () => {
  const db = await fresh();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', last4: '5566' });
  const bank = await account(db);
  const message = { address: 'AD-ICICIT-S', date: now, id: 'issuer', body: 'Payment of Rs 300.00 has been received on your ICICI Bank Credit Card XX5566.' };
  await S.processSmsBatch(db, [message, { ...message, id: 'otp', body: '123456 is your OTP for payment of Rs 300 on ICICI Bank Credit Card XX5566.' }], { autoImport: true });
  assert.equal((await loadCards(db))[0].receipts.length, 1);
  assert.equal((await R.listTxns(db)).length, 0);
  await R.saveTxn(db, { type: 'transfer', amount: 300, account_id: bank, to_account_id: card, merchant: 'Credit card payment', payment_mode: 'netbanking', date: now });
  await S.processSmsBatch(db, [{ ...debit, body: 'Your a/c XXXXX0327 debited for Rs. 300.00 towards ICICI Credit Card XX5566 payment, ref 672427567612.-IOB' }], { autoImport: true });
  assert.equal((await R.listTxns(db)).length, 1);
  assert.equal((await loadCards(db))[0].receipts.length, 0);
  assert.ok((await R.listTxns(db))[0].sms_hash);
});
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

test('Partial SMS debit cannot close an EMI and a full debit links once', async () => {
  const db = await fresh();
  const bank = await account(db);
  const id = await B.saveBill(db, { ...loan, account_id: bank });
  for (const amount of [200, 500]) {
    const txn = await R.saveTxn(db, { type: 'expense', amount, account_id: bank, source: 'sms', sms_hash: 'emi-' + amount, date: now });
    const sms = { amount, date: now, text: 'Bike loan EMI' };
    assert.equal(await S.payBillFromSms(db, sms, txn), amount === 500 ? loan.title : null);
    assert.equal(await S.payBillFromSms(db, sms, txn), null);
    assert.equal((await read(db)).paid_count, amount === 500 ? 1 : 0);
  }
  assert.equal((await R.listBillPayments(db, id)).length, 1);
  assert.equal((await txns(db)).length, 2);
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

test('Reclosing an early gap and deleting a later EMI reopens exactly the later month', async () => {
  const db = await fresh();
  const first = dayjs('2026-01-31T09:00').valueOf();
  const id = await B.saveBill(db, { ...loan, first_due: first, next_date: first, tenure_months: 3 });
  for (let i = 0; i < 3; i++) await pay(db);
  const entries = await R.listBillPayments(db, id);
  const getId = i => entries.find(t => t.recurring_due === E.emiDueDate(first, i)).id;
  await R.deleteTxn(db, getId(0));
  await pay(db);
  assert.equal((await read(db)).active, 0);
  await R.deleteTxn(db, getId(2));
  const reopened = await read(db);
  assert.equal(reopened.next_date, E.emiDueDate(first, 2));
  assert.equal(E.installmentNumber(reopened), 3);
  assert.deepEqual([...E.loanStatus(reopened, now).paidIndices].sort(), [0, 1]);
  await pay(db);
  assert.equal((await R.listBillPayments(db, id)).length, 3);
  assert.equal((await read(db)).active, 0);
});

test('EMI stays due through the entire local due date, including a short month', () => {
  const first = dayjs('2027-01-31T09:00').valueOf();
  const b = { ...loan, first_due: first, next_date: E.emiDueDate(first, 1), active: 1, paid_count: 1 };
  assert.equal(E.loanStatus(b, dayjs('2027-02-28T23:59:59').valueOf()).state, 'active');
  assert.equal(E.loanStatus(b, dayjs('2027-03-01T00:00').valueOf()).overdue, 1);
});

test('Long EMI schedules reconcile every payment and principal to the paise', () => {
  for (const [principal, yearlyRate, months] of [[100000,15,360], [10000,24,360], [3000000,8.5,240], [200000,12,1200], [1000,0,6]]) {
    const emi = E.emiFor(principal, yearlyRate, months);
    const rows = E.emiSchedule({ principal, yearlyRate, months, emi, firstDue: now });
    const paise = value => Math.round(value * 100);
    let balance = paise(principal);
    for (const row of rows) {
      assert.equal(paise(row.principal) + paise(row.interest), paise(row.emi));
      assert.ok(row.interest >= 0 && row.principal >= 0);
      balance -= paise(row.principal);
      assert.equal(paise(row.balance), balance);
    }
    assert.equal(balance, 0);
    const info = E.loanInfo({ principal, yearlyRate, months, emi, paid: months });
    assert.equal(info.interestPaid, info.totalInterest);
    assert.equal(info.remaining, 0);
  }
});

test('Invalid EMI amounts, stale settings and changed linked payments cannot corrupt a loan', async () => {
  const db = await fresh();
  for (const invalid of [{ paid_count: 3 }, { paid_count: -1 }, { amount: 0 }, { interest_rate: -1 },
    { amount: 0.01, loan_amount: 1, tenure_months: 160 }, { amount: 200, loan_amount: 1000 }]) {
    await assert.rejects(B.saveBill(db, { ...loan, ...invalid }));
  }
  await B.saveBill(db, loan);
  const before = await read(db);
  await pay(db);
  await assert.rejects(B.saveBill(db, before), /linked payments/);
  const current = await read(db);
  await assert.rejects(B.saveBill(db, { ...current, amount: 600 }), /linked payments/);
  await B.saveBill(db, { ...current, title: 'Updated loan' });
  assert.deepEqual([(await read(db)).paid_count, (await read(db)).amount], [1, 500]);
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
  assert.equal((await db.getFirstAsync('PRAGMA user_version')).user_version, 27);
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

test('GPay-style split: only the friend\'s exact share soon after is auto-linked; other money from them stays income', async () => {
  const { saveFriendSplit, listSplits } = await import('../src/db/extra.ts');
  const { fitsSplitShare, pickLending } = await import('../src/lib/lendMatch.ts');
  const db = await fresh();
  const bank = await account(db, 'IOB');
  const card = await R.saveAccount(db, { name: 'ICICI Card', type: 'card', credit_limit: 50000 });
  const day = (d) => dayjs(`2026-12-${d}T20:00`).valueOf();
  // dinner ₹900 on the card, split equally with Ravi K and Sasi: each owes ₹300
  await saveFriendSplit(db, { type: 'expense', amount: 900, account_id: card, date: day(10), merchant: 'Dinner' }, [{ person: 'Ravi K' }, { person: 'Sasi' }]);
  const credit = (id, amount, d, who = 'RAVI K-ravik@ybl') => ({
    id, address: 'JK-IOBCHN-S', date: day(d),
    body: `Your a/c no. XXXXX27 is credited by Rs.${amount}.00 on 2026-12-${d} 20:00:00.000  from ${who}(UPI Ref no 6359949680${id.length}${d})- IOB`,
  });
  const share = async (name) => (await listSplits(db))[0].friends.find((f) => f.person === name);
  const incomes = async () => (await R.listTxns(db)).filter((t) => t.type === 'income').map((t) => t.amount);

  // Ravi sends ₹200 for something else (movie tickets): not his share → stays income, only a suggestion
  await S.processSmsBatch(db, [credit('a', 200, 11)], { autoImport: true });
  assert.deepEqual([(await share('Ravi K')).returned, await incomes()], [0, [200]]);
  assert.ok((await R.repaymentCandidates(db)).some((c) => c.txn.amount === 200), 'offered as "Money back?"');
  // Ravi pays exactly his share two days later → linked, not income
  await S.processSmsBatch(db, [credit('b', 300, 12)], { autoImport: true });
  assert.deepEqual([(await share('Ravi K')).returned, await incomes()], [300, [200]]);
  // Sasi pays her ₹300 two months later: too late to be sure → income + suggestion
  const late = { ...credit('c', 300, 12, 'SASI-sasi@okaxis'), date: dayjs('2027-02-20T10:00').valueOf(), body: credit('c', 300, 12, 'SASI-sasi@okaxis').body.replace('2026-12-12', '2027-02-20') };
  assert.equal(fitsSplitShare({ id: 'x', person: 'Sasi', amount: 300, returned: 0, lent_on: day(10), split_id: 's' }, { amount: 300, date: late.date, text: 'SASI' }), false);
  // a part payment counts only when the note says split
  const l = { id: 'y', person: 'Sasi', amount: 300, returned: 0, lent_on: day(10), split_id: 's' };
  assert.equal(fitsSplitShare(l, { amount: 100, date: day(11), text: 'from SASI' }), false);
  assert.equal(fitsSplitShare(l, { amount: 100, date: day(11), text: 'from SASI UPI split dinner' }), true);
  // the same friend also owes a normal reminder: the exact share amount goes to the split first
  const normal = { id: 'n', person: 'Sasi', amount: 1000, returned: 0, lent_on: day(1), split_id: null };
  assert.equal(pickLending([normal, l], { amount: 300, date: day(12), text: 'from SASI' })?.id, 'y');
  assert.equal(pickLending([normal, l], { amount: 450, date: day(12), text: 'from SASI' })?.id, 'n');
  // balances: card owes the full ₹900, IOB got 200 + 300, my spending is only my ₹300 share
  const bal = Object.fromEntries((await R.listAccounts(db)).map((a) => [a.name, a.balance]));
  assert.deepEqual([bal['ICICI Card'], bal.IOB], [-900, 500]);
  const sum = await R.summary(db, day(1), day(31));
  assert.equal(sum.expense, 300);
  void bank;
});

test('New ledgers never count a bank SMS twice: borrow, repay, PF, split (both orders), add-on card', async () => {
  const X = await import('../src/db/extra.ts');
  const { saveCardUser } = await import('../src/db/cardUsers.ts');
  const T = dayjs('2026-12-20T13:00').valueOf();
  const setup = async () => {
    const db = await fresh();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false });
    const iob = await R.saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: 50000 });
    const card = await R.saveAccount(db, { name: 'ICICI Card', type: 'card', last4: '5566', credit_limit: 50000 });
    return { db, iob, card };
  };
  const credit = (amt, who) => ({ id: 'c' + amt + who, address: 'JK-IOBCHN-S', date: T + 3600e3, body: `Your a/c no. XXXXX27 is credited by Rs.${amt}.00 on 2026-12-20 14:00:00.000  from ${who}(UPI Ref no 63599496${String(amt).padStart(4, '0')})- IOB` });
  const debit = (amt, who) => ({ id: 'd' + amt, address: 'JK-IOBCHN-S', date: T + 3600e3, body: `Your a/c XXXXX27 debited for payee ${who} for Rs. ${amt}.00 on 2026-12-20, ref 6000${String(amt).padStart(8, '0')}.-IOB` });
  const spend = (amt, tail = '5566', id = 'k' + amt + tail, at = T + 600e3, shop = 'BARBEQUE NATION') => ({ id, address: 'AX-ICICIT-S', date: at, body: `INR ${amt}.00 spent using ICICI Bank Card XX${tail} on 20-Dec-26 on ${shop}. Avl Limit: INR 40,000.00.` });
  const bal = async (db) => Object.fromEntries((await R.listAccounts(db)).map((a) => [a.name, a.balance]));
  const count = async (db) => (await R.listTxns(db)).length;

  // SMS first, then typed: the SMS entry becomes the loan / repayment / PF withdrawal
  let s = await setup();
  await S.processSmsBatch(s.db, [credit(5000, 'ANU-anu@okaxis')], { autoImport: true });
  const loan = await X.saveBorrow(s.db, { person: 'Anu', amount: 5000, account_id: s.iob, date: T + 7200e3 });
  await S.processSmsBatch(s.db, [debit(2000, 'ANU')], { autoImport: true });
  await X.repayBorrow(s.db, loan, 2000, s.iob, T + 9000e3);
  assert.deepEqual([await count(s.db), (await bal(s.db)).IOB], [2, 53000]);
  // deleting that loan keeps the bank money as plain entries (no throw, balance still the bank's)
  await X.deleteBorrow(s.db, loan);
  assert.deepEqual([(await R.listTxns(s.db)).map((t) => t.type).sort(), (await bal(s.db)).IOB], [['expense', 'income'], 53000]);
  assert.equal((await S.processSmsBatch(s.db, [credit(5000, 'ANU-anu@okaxis')])).duplicates, 1);

  s = await setup();
  await X.savePF(s.db, { kind: 'opening', amount: 100000, date: T - 30 * 864e5, account_id: null, note: null });
  await S.processSmsBatch(s.db, [credit(5000, 'EPFO-epfo@sbi')], { autoImport: true });
  await X.savePF(s.db, { kind: 'withdrawal', amount: 5000, date: T + 7200e3, account_id: s.iob, note: null });
  assert.deepEqual([await count(s.db), (await bal(s.db)).IOB], [1, 55000]);
  // a credit from someone else of the same amount is not taken for a loan from Anu
  s = await setup();
  await S.processSmsBatch(s.db, [credit(5000, 'KUMAR-k@okaxis')], { autoImport: true });
  await X.saveBorrow(s.db, { person: 'Anu', amount: 5000, account_id: s.iob, date: T + 7200e3 });
  assert.deepEqual([await count(s.db), (await bal(s.db)).IOB], [2, 60000]);
  // "Add separately" keeps both even when the name matches
  s = await setup();
  await S.processSmsBatch(s.db, [credit(5000, 'ANU-anu@okaxis')], { autoImport: true });
  await X.saveBorrow(s.db, { person: 'Anu', amount: 5000, account_id: s.iob, date: T + 7200e3 }, { separate: true });
  assert.equal(await count(s.db), 2);

  // split: typed then the card SMS of the full bill, and the other way round
  for (const smsFirst of [false, true]) {
    s = await setup();
    if (smsFirst) await S.processSmsBatch(s.db, [spend(900)], { autoImport: true });
    await X.saveFriendSplit(s.db, { type: 'expense', amount: 900, account_id: s.card, date: T + 1800e3, merchant: 'Barbeque' }, [{ person: 'Ravi' }, { person: 'Sasi' }]);
    if (!smsFirst) await S.processSmsBatch(s.db, [spend(900)], { autoImport: true });
    assert.deepEqual([await count(s.db), (await bal(s.db))['ICICI Card'], (await R.summary(s.db, T - 864e5, T + 864e5)).expense], [3, -900, 300]);
  }
  // another real ₹300 spend is not swallowed by a ₹300 share
  await S.processSmsBatch(s.db, [spend(300, '5566', 'amz', T + 7200e3, 'AMAZON PAY')], { autoImport: true });
  assert.deepEqual([await count(s.db), (await bal(s.db))['ICICI Card']], [4, -1200]);
  // deleting a split whose bill came by SMS keeps the full bill as one expense
  await X.deleteSplit(s.db, (await R.listTxns(s.db)).find((t) => t.split_id === t.id).id);
  assert.deepEqual([(await R.listTxns(s.db)).map((t) => t.amount).sort(), (await bal(s.db))['ICICI Card']], [[300, 900], -1200]);

  // add-on card: a spend from its digits lands on the main card, tagged with who used it
  s = await setup();
  const user = await saveCardUser(s.db, { account_id: s.card, nickname: 'Wife', person: 'Priya', last4: '7788' });
  await S.processSmsBatch(s.db, [spend(450, '7788')], { autoImport: true });
  const t = (await R.listTxns(s.db))[0];
  assert.deepEqual([t.account_id, t.card_user_id, (await bal(s.db))['ICICI Card']], [s.card, user, -450]);
});

test('Card charges count everything that adds to the card debt (split shares, money lent from the card)', async () => {
  const X = await import('../src/db/extra.ts');
  const db = await fresh();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', credit_limit: 50000 });
  const bank = await account(db);
  const at = dayjs('2026-12-20T20:00').valueOf();
  await X.saveFriendSplit(db, { type: 'expense', amount: 900, account_id: card, date: at, merchant: 'Dinner' }, [{ person: 'Ravi' }, { person: 'Sasi' }]);
  await R.saveTxn(db, { type: 'transfer', amount: 900, account_id: bank, to_account_id: card, date: at + 3600e3 });
  const [w] = await activityTotals(db, [{ from: at - 864e5, to: at + 864e5 }]);
  assert.deepEqual([w.purchases, w.repayments], [900, 900]);
  assert.equal((await R.summary(db, at - 864e5, at + 864e5)).expense, 300);
});

test('Card purchase converted to EMI: spending once, principal billed monthly, interest + GST + fee as charges, foreclose / undo', async () => {
  const E2 = await import('../src/lib/cardEmi.ts');
  const db = await fresh();
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', credit_limit: 100000 });
  await saveCardSettings(db, card, 7, 27, 100000, false);
  const d = (s) => dayjs(s).valueOf();
  const buy = await R.saveTxn(db, { type: 'expense', amount: 30000, account_id: card, date: d('2026-12-10T12:00'), merchant: 'Phone' });
  const rows = E2.planRows({ principal: 30000, rate: 15, months: 6, first_due: dayjs('2027-01-07').endOf('day').valueOf(), gst: 1 });
  assert.equal(Math.round(rows.reduce((n, r) => n + r.principal, 0) * 100) / 100, 30000);
  const plan = await E2.convertToEmi(db, { txnId: buy, months: 6, rate: 15, fee: 199, gst: true, firstDue: dayjs('2027-01-07').endOf('day').valueOf() }, d('2026-12-12T10:00'));
  const ledger = async (now) => (await loadCards(db, d(now)))[0];
  const bal = async () => (await R.listAccounts(db)).find((a) => a.id === card).balance;
  // before the first instalment: nothing of the ₹30,000 on a bill, all of it locked; the fee + GST is a charge
  let l = await ledger('2026-12-20T10:00');
  assert.deepEqual([l.emiLocked, l.unbilled, l.liability, l.available], [30000, 234.82, 30234.82, 69765.18]);
  assert.equal(-(await bal()), 30234.82);
  // spending: the purchase once (December) + fee; never the principal again
  assert.equal((await R.summary(db, d('2026-12-01'), d('2027-01-01'))).expense, 30234.82);
  // after the 7 Jan bill: instalment 1 principal + its interest (+GST) + the fee are on that bill
  await E2.syncCardEmis(db, d('2027-01-10T10:00'));
  await E2.syncCardEmis(db, d('2027-01-10T10:00'));
  const r1 = rows[0];
  l = await ledger('2027-01-10T10:00');
  assert.deepEqual([l.payable, l.emiLocked], [Math.round((r1.principal + r1.interest + r1.gst + 234.82) * 100) / 100, Math.round((30000 - r1.principal) * 100) / 100]);
  const owed = (await R.listTxns(db)).filter((t) => t.account_id === card && t.date <= d('2027-01-10T10:00')).reduce((n, t) => n + t.amount, 0);
  assert.equal(Math.round(l.liability * 100) / 100, Math.round(owed * 100) / 100, 'what the card owes = its entries (purchase + fee + interest)');
  assert.equal((await R.listTxns(db)).filter((t) => t.id.startsWith('cemi-')).length, 2, 'fee + one interest entry, not doubled');
  assert.equal((await R.summary(db, d('2027-01-01'), d('2027-02-01'))).expense, Math.round((r1.interest + r1.gst) * 100) / 100);
  // a deleted interest entry is not added back
  const i1 = (await R.listTxns(db)).find((t) => t.id === `cemi-${plan}-1`);
  await R.deleteTxn(db, i1.id);
  await E2.syncCardEmis(db, d('2027-01-10T10:00'));
  assert.equal((await R.listTxns(db)).some((t) => t.id === i1.id), false);
  // the purchase on EMI keeps its amount / card
  await assert.rejects(R.saveTxn(db, { ...(await R.getTxn(db, buy)), amount: 25000 }), /on EMI/);
  // foreclose on 15 Feb: the rest of the principal is billed then; no interest after
  await E2.forecloseCardEmi(db, plan, d('2027-02-15T10:00'));
  await E2.syncCardEmis(db, d('2027-06-30T10:00'));
  l = await ledger('2027-06-30T10:00');
  assert.equal(l.emiLocked, 0);
  assert.equal((await R.listTxns(db)).filter((t) => t.id.startsWith('cemi-') && !t.id.endsWith('-fee')).length, 1, 'only the Feb interest after the deleted Jan one');
  // undo: the purchase is billed in full again, EMI entries go
  await E2.deleteCardEmi(db, plan);
  assert.deepEqual([(await R.listTxns(db)).length, -(await bal())], [1, 30000]);
  // deleting a converted purchase takes its plan with it
  const p2 = await E2.convertToEmi(db, { txnId: buy, months: 3, rate: 0, fee: 0, gst: false, firstDue: dayjs('2027-01-07').endOf('day').valueOf() }, d('2026-12-12T10:00'));
  await R.deleteTxn(db, buy);
  assert.deepEqual([(await E2.listCardEmis(db)).length, (await R.listTxns(db)).length], [0, 0]);
  void p2;
});

test('Account groups: totals, Activity filter, delete keeps accounts, backup keeps groups and card EMIs', async () => {
  const G = await import('../src/db/groups.ts');
  const E2 = await import('../src/lib/cardEmi.ts');
  const db = await fresh();
  const iob = await R.saveAccount(db, { name: 'IOB', type: 'bank', opening_balance: 50000 });
  const sbi = await R.saveAccount(db, { name: 'SBI', type: 'bank', opening_balance: 20000 });
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', credit_limit: 100000 });
  const old = await R.saveAccount(db, { name: 'Old', type: 'bank', opening_balance: 999 });
  const savings = await G.saveGroup(db, { name: 'Savings', color: '#16A34A' });
  const daily = await G.saveGroup(db, { name: 'Daily', color: '#2563EB' });
  await assert.rejects(G.saveGroup(db, { name: 'savings', color: '#000' }), /exists/);
  await G.setAccountGroup(db, iob, savings);
  await G.setAccountGroup(db, sbi, savings);
  await G.setAccountGroup(db, card, daily);
  await G.setAccountGroup(db, old, savings);
  await R.setAccountArchived(db, old, true);
  const at = dayjs('2026-12-20T12:00').valueOf();
  await R.saveTxn(db, { type: 'expense', amount: 1500, account_id: card, date: at, merchant: 'Shop' });
  await R.saveTxn(db, { type: 'expense', amount: 500, account_id: iob, date: at, merchant: 'EB' });
  // editing an account keeps its group
  await R.saveAccount(db, { ...(await R.listAccounts(db)).find((a) => a.id === sbi), name: 'SBI Savings' });
  const totals = G.groupTotals(await R.listAccounts(db, true), await G.listGroups(db));
  assert.deepEqual(totals.map((g) => [g.group?.name ?? 'none', g.total, g.accounts.length]), [['Savings', 69500, 2], ['Daily', -1500, 1], ['none', 0, 1]]);
  assert.deepEqual((await R.listTxns(db, { groupId: daily })).map((t) => t.merchant), ['Shop']);
  // backup → restore keeps groups, membership and card EMI plans
  const plan = await E2.convertToEmi(db, { txnId: (await R.listTxns(db, { groupId: daily }))[0].id, months: 3, rate: 0, fee: 0, gst: false, firstDue: at + 20 * 864e5 }, at + 864e5);
  const next = await fresh();
  await restoreBackup(next, await R.exportAll(db));
  assert.deepEqual([(await G.listGroups(next)).length, (await R.listAccounts(next)).find((a) => a.name === 'IOB')?.group_id, (await E2.listCardEmis(next))[0]?.id], [2, savings, plan]);
  // deleting a group keeps its accounts (no group)
  await G.deleteGroup(db, savings);
  assert.deepEqual([(await R.listAccounts(db)).length, (await R.listAccounts(db)).filter((a) => a.group_id).length], [4, 1]);
});

test('Move an entry to another feature: balance unchanged, no duplicate, totals follow, SMS stays linked', async () => {
  const M = await import('../src/db/move.ts');
  const X = await import('../src/db/extra.ts');
  const T = dayjs('2026-12-20T13:00').valueOf();
  const setup = async () => {
    const db = await fresh();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false });
    const iob = await R.saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: 50000 });
    const card = await R.saveAccount(db, { name: 'Card', type: 'card', last4: '5566', credit_limit: 50000 });
    const cash = (await R.listAccounts(db)).find((a) => a.type === 'cash').id;
    return { db, iob, card, cash };
  };
  const credit = (amt, who) => ({ id: 'mc' + amt + who, address: 'JK-IOBCHN-S', date: T, body: `Your a/c no. XXXXX27 is credited by Rs.${amt}.00 on 2026-12-20 13:00:00.000  from ${who}(UPI Ref no 63599496${String(amt).padStart(4, '0')})- IOB` });
  const debit = (amt, who) => ({ id: 'md' + amt, address: 'JK-IOBCHN-S', date: T, body: `Your a/c XXXXX27 debited for payee ${who} for Rs. ${amt}.00 on 2026-12-20, ref 6000${String(amt).padStart(8, '0')}.-IOB` });
  const bal = async (db) => Object.fromEntries((await R.listAccounts(db)).map((a) => [a.name, a.balance]));
  const sum = async (db) => R.summary(db, T - 864e5, T + 864e5);
  const only = async (db) => (await R.listTxns(db)).map((t) => t.type + ':' + t.amount);

  // income from Amma by UPI → Pocket savings (kept in IOB's balance; no longer income)
  let s = await setup();
  await S.processSmsBatch(s.db, [credit(2000, 'AMMA-amma@okaxis')], { autoImport: true });
  let t = (await R.listTxns(s.db))[0];
  let before = await bal(s.db);
  await M.moveToPocket(s.db, t.id, { person: 'Amma' });
  assert.deepEqual([await bal(s.db), (await R.listTxns(s.db)).length, (await R.pocketSummary(s.db)).byPerson[0]?.person], [before, 1, 'Amma']);
  assert.equal((await S.processSmsBatch(s.db, [credit(2000, 'AMMA-amma@okaxis')])).duplicates, 1, 're-scan adds nothing');

  // typed cash expense → money lent to Ravi (not spending any more)
  s = await setup();
  const lentId = await R.saveTxn(s.db, { type: 'expense', amount: 500, account_id: s.cash, date: T, merchant: 'Ravi', payment_mode: 'cash' });
  before = await bal(s.db);
  await M.moveToLent(s.db, lentId, { person: 'Ravi' });
  assert.deepEqual([await bal(s.db), (await sum(s.db)).expense, (await R.listLendings(s.db)).length, await only(s.db)], [before, 0, 1, ['transfer:500']]);

  // card purchase → split with 2 friends (my share only is spending, card still owes all)
  s = await setup();
  const buy = await R.saveTxn(s.db, { type: 'expense', amount: 900, account_id: s.card, date: T, merchant: 'Dinner' });
  await M.moveToSplit(s.db, buy, [{ person: 'Ravi' }, { person: 'Sasi' }]);
  assert.deepEqual([(await bal(s.db)).Card, (await sum(s.db)).expense, (await R.listTxns(s.db)).length], [-900, 300, 3]);

  // SMS credit → money I borrowed from Anu, then an SMS debit → its repayment
  s = await setup();
  await S.processSmsBatch(s.db, [credit(5000, 'ANU-anu@okaxis'), debit(2000, 'ANU')], { autoImport: true });
  const [inc, out] = ['income', 'expense'].map((k) => null);
  void inc; void out;
  const rows = await R.listTxns(s.db);
  before = await bal(s.db);
  const loan = await M.moveToBorrow(s.db, rows.find((r) => r.type === 'income').id, { person: 'Anu' });
  await M.moveToRepay(s.db, rows.find((r) => r.type === 'expense').id, loan);
  const l = (await X.listBorrows(s.db))[0];
  assert.deepEqual([await bal(s.db), (await sum(s.db)).income, (await sum(s.db)).expense, l.amount - l.returned, (await R.listTxns(s.db)).length], [before, 0, 0, 3000, 2]);
  assert.equal((await S.processSmsBatch(s.db, [credit(5000, 'ANU-anu@okaxis'), debit(2000, 'ANU')])).duplicates, 2);

  // income → money back for a reminder (Kumar paid back part)
  s = await setup();
  const rem = await R.saveLending(s.db, { person: 'Kumar', amount: 1000, account_id: s.iob, lent_on: T - 5 * 864e5 });
  const got = await R.saveTxn(s.db, { type: 'income', amount: 400, account_id: s.iob, date: T, merchant: 'Kumar' });
  before = await bal(s.db);
  await M.moveToMoneyBack(s.db, got, rem);
  assert.deepEqual([await bal(s.db), (await sum(s.db)).income, (await R.listLendings(s.db))[0].returned], [before, 0, 400]);

  // expense from IOB → PF contribution (VPF)
  s = await setup();
  const vpf = await R.saveTxn(s.db, { type: 'expense', amount: 1800, account_id: s.iob, date: T, merchant: 'EPFO' });
  before = await bal(s.db);
  await M.moveToPF(s.db, vpf);
  assert.deepEqual([await bal(s.db), (await sum(s.db)).expense, (await X.listPF(s.db))[0]?.kind, (await R.listTxns(s.db)).length], [before, 0, 'employee', 1]);

  // what each kind of entry can move to; entries of a feature cannot move
  const plain = { id: 'x', type: 'expense', account_id: 'a', lending_id: null, recurring_id: null, split_id: null };
  assert.deepEqual(M.moveTargets(plain, 'bank', { openLoans: 1 }), ['lent', 'split', 'pocket', 'repay', 'pf']);
  assert.deepEqual(M.moveTargets(plain, 'card'), ['lent', 'split', 'pocket', 'emi']);
  assert.deepEqual(M.moveTargets({ ...plain, type: 'income' }, 'bank', { openReminders: 2 }), ['pocket', 'moneyBack', 'borrow', 'pf']);
  assert.deepEqual(M.moveTargets({ ...plain, id: 'pocket-1' }, 'bank'), []);
  assert.deepEqual(M.moveTargets(plain, 'card', { onEmi: true }), []);
  await assert.rejects(M.moveToLent(s.db, (await R.listTxns(s.db))[0].id, { person: 'X' }), /cannot be moved/);
});

test('Undo a move: every feature gives the entry back as it was, blocked when money already came back', async () => {
  const M = await import('../src/db/move.ts');
  const X = await import('../src/db/extra.ts');
  const E2 = await import('../src/lib/cardEmi.ts');
  const T = dayjs('2026-12-20T13:00').valueOf();
  const setup = async () => {
    const db = await fresh();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false });
    const iob = await R.saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: 50000 });
    const card = await R.saveAccount(db, { name: 'Card', type: 'card', last4: '5566', credit_limit: 50000 });
    const cash = (await R.listAccounts(db)).find((a) => a.type === 'cash').id;
    const [food, bills] = (await R.listCategories(db, 'expense')).map((c) => c.id);
    return { db, iob, card, cash, food, bills };
  };
  const credit = (amt, who) => ({ id: 'uc' + amt + who, address: 'JK-IOBCHN-S', date: T, body: `Your a/c no. XXXXX27 is credited by Rs.${amt}.00 on 2026-12-20 13:00:00.000  from ${who}(UPI Ref no 63599496${String(amt).padStart(4, '0')})- IOB` });
  const debit = (amt, who) => ({ id: 'ud' + amt, address: 'JK-IOBCHN-S', date: T, body: `Your a/c XXXXX27 debited for payee ${who} for Rs. ${amt}.00 on 2026-12-20, ref 6000${String(amt).padStart(8, '0')}.-IOB` });
  const bal = async (db) => Object.fromEntries((await R.listAccounts(db)).map((a) => [a.name, a.balance]));
  const sum = async (db) => R.summary(db, T - 864e5, T + 864e5);
  const linked = async (db, id) => (await db.getAllAsync('SELECT id FROM sms_messages WHERE txn_id = ?', [id])).length;

  // SMS income → Pocket → undo: the same entry (id, category, SMS link) is income again; re-scan adds nothing
  let s = await setup();
  await S.processSmsBatch(s.db, [credit(2000, 'AMMA-amma@okaxis')], { autoImport: true });
  const orig = (await R.listTxns(s.db))[0];
  let before = await bal(s.db);
  await M.moveToPocket(s.db, orig.id, { person: 'Amma' });
  const pocketRow = (await R.listTxns(s.db))[0];
  assert.deepEqual(await M.undoInfo(s.db, pocketRow.id), { kind: 'pocket', key: pocketRow.id, back: 'income', amount: 2000, moved: true });
  assert.equal(await M.undoMove(s.db, pocketRow.id), orig.id);
  let back = (await R.listTxns(s.db))[0];
  assert.deepEqual([back.id, back.type, back.category_id, back.sms_hash, await linked(s.db, orig.id), (await R.listPocket(s.db)).length, (await sum(s.db)).income, await bal(s.db)],
    [orig.id, 'income', orig.category_id, orig.sms_hash, 1, 0, 2000, before]);
  assert.equal((await S.processSmsBatch(s.db, [credit(2000, 'AMMA-amma@okaxis')])).duplicates, 1, 're-scan after undo adds nothing');
  assert.equal((await s.db.getAllAsync('SELECT * FROM txn_moves')).length, 0);
  // the undone entry can move again
  assert.ok(M.moveTargets(back, 'bank').includes('pocket'));

  // typed expense with category + tags → money lent → undo: category, tags, note come back; no reminder left
  s = await setup();
  const typed = await R.saveTxn(s.db, { type: 'expense', amount: 500, account_id: s.cash, date: T, merchant: 'Ravi', note: 'Lunch', tags: 'friends', category_id: s.food, payment_mode: 'cash' });
  before = await bal(s.db);
  const lid = await M.moveToLent(s.db, typed, { person: 'Ravi' });
  assert.equal((await sum(s.db)).expense, 0);
  await M.undoMove(s.db, 'lend-' + lid);
  back = await R.getTxn(s.db, typed);
  assert.deepEqual([back?.type, back?.category_id, back?.tags, back?.note, back?.payment_mode, (await R.listLendings(s.db)).length, (await sum(s.db)).expense, await bal(s.db)],
    [ 'expense', s.food, 'friends', 'Lunch', 'cash', 0, 500, before]);

  // a reminder with money already back cannot be undone (undo the money back first)
  s = await setup();
  const lent2 = await R.saveTxn(s.db, { type: 'expense', amount: 800, account_id: s.iob, date: T, merchant: 'Kumar', category_id: s.food });
  const lid2 = await M.moveToLent(s.db, lent2, { person: 'Kumar' });
  await R.receiveLending(s.db, lid2, 300, s.iob, T + 3600e3);
  assert.match((await M.undoInfo(s.db, 'lend-' + lid2)).blocked, /paid back/);
  await assert.rejects(M.undoMove(s.db, 'lend-' + lid2), /paid back/);

  // split → undo from a friend's row: one expense of the full bill, friends' shares gone
  s = await setup();
  const buy = await R.saveTxn(s.db, { type: 'expense', amount: 900, account_id: s.card, date: T, merchant: 'Dinner', category_id: s.food });
  await M.moveToSplit(s.db, buy, [{ person: 'Ravi' }, { person: 'Sasi' }]);
  const friendRow = (await R.listTxns(s.db)).find((r) => r.lending_id);
  assert.equal((await M.undoInfo(s.db, friendRow.id)).amount, 900);
  await M.undoMove(s.db, friendRow.id);
  assert.deepEqual([(await R.listTxns(s.db)).map((r) => r.type + ':' + r.amount), (await R.listLendings(s.db)).length, (await bal(s.db)).Card, (await sum(s.db)).expense, (await R.getTxn(s.db, buy))?.category_id],
    [['expense:900'], 0, -900, 900, s.food]);

  // SMS loan + repayment: the loan waits for its repayment's undo; then both are plain again, SMS still linked
  s = await setup();
  await S.processSmsBatch(s.db, [credit(5000, 'ANU-anu@okaxis'), debit(2000, 'ANU')], { autoImport: true });
  const rows = await R.listTxns(s.db);
  before = await bal(s.db);
  const loanId = await M.moveToBorrow(s.db, rows.find((r) => r.type === 'income').id, { person: 'Anu' });
  const repayId = await M.moveToRepay(s.db, rows.find((r) => r.type === 'expense').id, loanId);
  await assert.rejects(M.undoMove(s.db, loanId), /repayments/);
  await M.undoMove(s.db, repayId);
  let loanRow = (await X.listBorrows(s.db))[0];
  assert.deepEqual([loanRow.amount - loanRow.returned, (await sum(s.db)).expense], [5000, 2000]);
  await M.undoMove(s.db, loanId);
  assert.deepEqual([(await X.listBorrows(s.db)).length, (await sum(s.db)).income, (await sum(s.db)).expense, await bal(s.db)], [0, 5000, 2000, before]);
  assert.equal((await S.processSmsBatch(s.db, [credit(5000, 'ANU-anu@okaxis'), debit(2000, 'ANU')])).duplicates, 2);

  // money back → undo: the reminder is due again, the income is back
  s = await setup();
  const rem = await R.saveLending(s.db, { person: 'Kumar', amount: 1000, account_id: s.iob, lent_on: T - 5 * 864e5 });
  const got = await R.saveTxn(s.db, { type: 'income', amount: 400, account_id: s.iob, date: T, merchant: 'Kumar' });
  before = await bal(s.db);
  const backId = await M.moveToMoneyBack(s.db, got, rem);
  await M.undoMove(s.db, backId);
  assert.deepEqual([(await R.listLendings(s.db))[0].returned, (await sum(s.db)).income, await bal(s.db), !!(await R.getTxn(s.db, got))], [0, 400, before, true]);

  // PF contribution → undo
  s = await setup();
  const vpf = await R.saveTxn(s.db, { type: 'expense', amount: 1800, account_id: s.iob, date: T, merchant: 'EPFO', category_id: s.bills });
  const pfId = await M.moveToPF(s.db, vpf);
  await M.undoMove(s.db, pfId);
  assert.deepEqual([(await X.listPF(s.db)).length, (await sum(s.db)).expense, (await R.getTxn(s.db, vpf))?.category_id], [0, 1800, s.bills]);

  // expense → Bill / EMI payment (only a due bill of that amount on that account) → undo: bill due again
  s = await setup();
  const due = T + 2 * 864e5;
  const billId = await R.saveRecurring(s.db, { title: 'EB bill', amount: 750, type: 'expense', account_id: s.iob, next_date: due, frequency: 'monthly', category_id: s.bills });
  await R.saveRecurring(s.db, { title: 'Other bank', amount: 750, type: 'expense', account_id: s.card, next_date: due, frequency: 'monthly' });
  const eb = await R.saveTxn(s.db, { type: 'expense', amount: 750, account_id: s.iob, date: T, merchant: 'TNEB', category_id: s.food });
  const ebRow = await R.getTxn(s.db, eb);
  assert.deepEqual((await M.billsFor(s.db, ebRow)).map((b) => b.title), ['EB bill']);
  const opts = M.moveOptions(ebRow, 'bank', { bills: 1 });
  assert.deepEqual(opts.filter((o) => !o.ok).map((o) => o.target), ['cardPay', 'emi', 'repay']);
  await M.moveToBill(s.db, eb, billId);
  const paidBill = (await R.listRecurring(s.db)).find((b) => b.id === billId);
  assert.deepEqual([(await R.getTxn(s.db, eb))?.recurring_id, (await R.getTxn(s.db, eb))?.category_id, dayjs(paidBill.next_date).month()], [billId, s.bills, dayjs(due).add(1, 'month').month()]);
  assert.equal((await M.undoInfo(s.db, eb)).kind, 'bill');
  await M.undoMove(s.db, eb);
  const ebBack = await R.getTxn(s.db, eb);
  assert.deepEqual([ebBack?.recurring_id, ebBack?.category_id, (await R.listRecurring(s.db)).find((b) => b.id === billId).next_date, (await sum(s.db)).expense], [null, s.food, due, 750]);
  await assert.rejects(M.moveToBill(s.db, eb, 'nope'), /no longer matches/);

  // card EMI → undo removes the plan; the purchase stays one expense
  s = await setup();
  const swipe = await R.saveTxn(s.db, { type: 'expense', amount: 9000, account_id: s.card, date: T, merchant: 'Phone' });
  await E2.convertToEmi(s.db, { txnId: swipe, months: 3, rate: 0, fee: 0, gst: false, firstDue: T + 20 * 864e5 }, T + 864e5);
  assert.equal((await M.undoInfo(s.db, swipe)).kind, 'cardEmi');
  assert.equal(await M.undoMove(s.db, swipe), swipe);
  assert.deepEqual([(await E2.listCardEmis(s.db)).length, (await sum(s.db)).expense], [0, 9000]);

  // an entry made in the feature itself (no move saved) still comes back as a plain one with a default category
  s = await setup();
  const pid = await R.savePocket(s.db, { kind: 'in', amount: 300, person: 'Appa', date: T, account_id: s.iob });
  const info = await M.undoInfo(s.db, 'pocket-' + pid);
  assert.equal(info.moved, false);
  const plainId = await M.undoMove(s.db, 'pocket-' + pid);
  const plain = await R.getTxn(s.db, plainId);
  assert.deepEqual([plain?.type, plain?.amount, plain?.account_id, plain?.merchant, (await R.listPocket(s.db)).length], ['income', 300, s.iob, 'Appa', 0]);
  // a plain entry has nothing to undo
  assert.equal(await M.undoInfo(s.db, plainId), null);
  await assert.rejects(M.undoMove(s.db, plainId), /not in another feature/);

  // moves survive a backup restore, so undo still works there
  s = await setup();
  const typed2 = await R.saveTxn(s.db, { type: 'expense', amount: 650, account_id: s.iob, date: T, merchant: 'Ravi', category_id: s.food, tags: 'trip' });
  const lid3 = await M.moveToLent(s.db, typed2, { person: 'Ravi' });
  const next = await fresh();
  await restoreBackup(next, await R.exportAll(s.db));
  await M.undoMove(next, 'lend-' + lid3);
  assert.deepEqual([(await R.getTxn(next, typed2))?.tags, (await R.getTxn(next, typed2))?.category_id], ['trip', s.food]);
});

test('Move entries to another account and pick a group’s accounts', async () => {
  const M = await import('../src/db/move.ts');
  const G = await import('../src/db/groups.ts');
  const T = dayjs('2026-12-20T13:00').valueOf();
  const db = await fresh();
  const iob = await R.saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: 10000 });
  const sbi = await R.saveAccount(db, { name: 'SBI', type: 'bank', last4: '1111', opening_balance: 10000 });
  const card = await R.saveAccount(db, { name: 'Card', type: 'card', last4: '5566', credit_limit: 50000 });
  const cash = (await R.listAccounts(db)).find((a) => a.type === 'cash').id;
  const spend = await R.saveTxn(db, { type: 'expense', amount: 1200, account_id: iob, date: T, merchant: 'Shop', payment_mode: 'upi' });
  const salary = await R.saveTxn(db, { type: 'income', amount: 3000, account_id: iob, date: T, merchant: 'Office' });
  const toCash = await R.saveTxn(db, { type: 'transfer', amount: 500, account_id: iob, to_account_id: cash, date: T });
  const fromSbi = await R.saveTxn(db, { type: 'transfer', amount: 700, account_id: sbi, to_account_id: iob, date: T });
  const split = await (await import('../src/db/extra.ts')).saveFriendSplit(db, { type: 'expense', amount: 600, account_id: iob, date: T, merchant: 'Dinner' }, [{ person: 'Ravi' }]);
  const net = async () => (await R.listAccounts(db)).reduce((n, a) => n + a.balance, 0);
  const before = await net();
  const balIob = (await R.listAccounts(db)).find((a) => a.id === iob).balance;

  await assert.rejects(M.moveTxnsToAccount(db, [spend], iob, iob), /different account/);
  const r = await M.moveTxnsToAccount(db, [spend, salary, toCash, fromSbi, split], iob, cash);
  // the transfer to Cash and the split stay (listed why); the rest moves; total money unchanged
  assert.deepEqual([r.moved, r.skipped.map((x) => x.why).sort()], [3, ['split with friends', 'transfer to / from that account']]);
  assert.deepEqual([(await R.getTxn(db, spend))?.account_id, (await R.getTxn(db, spend))?.payment_mode, (await R.getTxn(db, fromSbi))?.to_account_id], [cash, 'cash', cash]);
  assert.equal(await net(), before);
  assert.equal((await R.listAccounts(db)).find((a) => a.id === iob).balance, balIob + 1200 - 3000 - 700);
  // to a card: the spend becomes a card spend
  await M.moveTxnsToAccount(db, [spend], cash, card);
  assert.equal((await R.getTxn(db, spend))?.payment_mode, 'card');

  // a group's accounts picked at once: picked join (leaving another group), unpicked leave
  const g1 = await G.saveGroup(db, { name: 'Banks', color: '#2563EB' });
  const g2 = await G.saveGroup(db, { name: 'Daily', color: '#16A34A' });
  await G.setGroupAccounts(db, g2, [cash, card]);
  await G.setGroupAccounts(db, g1, [iob, sbi, card]);
  const group = async (id) => (await R.listAccounts(db)).find((a) => a.id === id).group_id;
  assert.deepEqual([await group(iob), await group(sbi), await group(card), await group(cash)], [g1, g1, g1, g2]);
  await G.setGroupAccounts(db, g1, [sbi]);
  assert.deepEqual([await group(iob), await group(sbi), await group(card)], [null, g1, null]);
  await G.deleteGroup(db, g2);
  await assert.rejects(G.setGroupAccounts(db, g2, [iob]), /no longer exists/);
});

test('PF: financial years, EPF interest, missing interest, projection, edits and the form path', async () => {
  const P = await import('../src/lib/pf.ts');
  const X = await import('../src/db/extra.ts');
  const d = (s) => dayjs(s).valueOf();
  assert.deepEqual([P.fyOf(d('2026-04-01T00:00')), P.fyOf(d('2026-03-31T23:00')), P.fyLabel(2026)], [2026, 2025, 'FY 2026-27']);
  // 1 lakh before the year, nothing else: a full year at 8.25% = 8,250
  const open = [{ kind: 'opening', amount: 100000, date: d('2025-03-10') }];
  assert.equal(P.fyInterest(open, 2025, 8.25), 8250);
  // + 1,000 every month (15th): interest on each month's closing balance
  const monthly = [...open, ...Array.from({ length: 12 }, (_, i) => ({ kind: 'employee', amount: 1000, date: dayjs('2025-04-15').add(i, 'month').valueOf() }))];
  assert.equal(P.fyInterest(monthly, 2025, 8.25), 8786.25);
  // an interest entry in the year is not interest on itself; a withdrawal lowers it
  assert.equal(P.fyInterest([...monthly, { kind: 'interest', amount: 9000, date: d('2026-03-31') }], 2025, 8.25), 8786.25);
  assert.equal(P.fyInterest([...open, { kind: 'withdrawal', amount: 100000, date: d('2025-04-10') }], 2025, 8.25), 0);
  const years = P.fySummaries([...monthly, { kind: 'interest', amount: 8786.25, date: d('2026-03-31') }, { kind: 'withdrawal', amount: 5000, date: d('2026-05-01') }]);
  assert.deepEqual(years.map((y) => [y.label, y.opening, y.closing]), [['FY 2026-27', 120786.25, 115786.25], ['FY 2025-26', 100000, 120786.25], ['FY 2024-25', 0, 100000]]);
  // finished years without interest are offered (credited in the next year up to September counts)
  assert.deepEqual(P.missingInterest(monthly, 8.25, d('2026-12-01')).map((m) => [m.label, m.estimate]), [['FY 2024-25', 687.5], ['FY 2025-26', 8786.25]]);
  assert.deepEqual(P.missingInterest([...monthly, { kind: 'interest', amount: 8786.25, date: d('2026-08-20') }], 8.25, d('2026-12-01')).map((m) => m.label), ['FY 2024-25']);
  // projection: no interest, no hike = just the money put in; 12% on 1,000 a month for a year = 780 interest
  assert.deepEqual([P.projectPF({ balance: 0, monthly: 1000, rate: 0, hike: 0, months: 24, startYear: 2026 }).corpus, P.projectPF({ balance: 0, monthly: 1000, rate: 12, hike: 0, months: 12, startYear: 2026 }).corpus], [24000, 12780]);
  const hike = P.projectPF({ balance: 0, monthly: 1000, rate: 0, hike: 10, months: 24, startYear: 2026 });
  assert.deepEqual([hike.corpus, hike.byYear.map((y) => y.balance)], [25200, [12000, 25200]]);
  assert.deepEqual(P.monthlyIn(monthly, d('2026-03-20'), 3).map((m) => m.value), [1000, 1000, 1000]);
  assert.equal(P.recentMonthly(monthly, d('2026-03-20')), 1000);

  // edits: a typed VPF from IOB changes its movement too; a bank-SMS one keeps amount and date; no overdraw
  const db = await fresh();
  useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false });
  const iob = await R.saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: 50000 });
  const T = d('2026-12-10T10:00');
  await X.savePF(db, { kind: 'opening', amount: 20000, date: T - 30 * 864e5, account_id: null, note: null });
  const vpf = await X.savePF(db, { kind: 'employee', amount: 1800, date: T, account_id: iob, note: null });
  await X.updatePF(db, vpf, { amount: 2500, date: T, note: 'VPF Dec' });
  assert.deepEqual([(await R.getTxn(db, vpf))?.amount, (await R.listAccounts(db)).find((a) => a.id === iob).balance], [2500, 47500]);
  await assert.rejects(X.savePF(db, { kind: 'withdrawal', amount: 30000, date: T, account_id: iob, note: null }), /overdraw/);
  // the form's PF toggle with the bank SMS already read: "Use that entry" = one movement, not two
  await S.processSmsBatch(db, [{ id: 'pfw', address: 'JK-IOBCHN-S', date: T + 3600e3, body: 'Your a/c no. XXXXX27 is credited by Rs.10000.00 on 2026-12-10 11:00:00.000  from EPFO-epfo@sbi(UPI Ref no 635994961234)- IOB' }], { autoImport: true });
  const sms = (await R.listTxns(db)).find((x) => x.type === 'income');
  const w = await X.savePF(db, { kind: 'withdrawal', amount: 10000, date: T + 3600e3, account_id: iob, note: null }, { fromTxnId: sms.id });
  assert.deepEqual([(await R.listTxns(db)).filter((x) => x.amount === 10000).length, (await R.summary(db, T - 864e5, T + 864e5)).income, (await R.listAccounts(db)).find((a) => a.id === iob).balance], [1, 0, 57500]);
  await assert.rejects(X.updatePF(db, w, { amount: 9000, date: T + 3600e3 }), /only the note/);
  await X.updatePF(db, w, { amount: 10000, date: T + 3600e3, note: 'Medical advance' });
  assert.equal(P.pfBalance(await X.listPF(db)), 12500);
  // the opening balance must stay before the other entries
  const opening = (await X.listPF(db)).find((e) => e.kind === 'opening');
  await assert.rejects(X.updatePF(db, opening.id, { amount: 20000, date: T + 2 * 864e5 }), /before the other entries/);
});

test('Loan EMI SMS from the lender: notice is Upcoming, receipt marks the EMI once, bank debit stays the payment, old entries repaired', async () => {
  const due = dayjs('2026-12-03T09:00').valueOf();
  const notice = { id: 'lt1', address: 'VM-LNTFIN-S', date: dayjs('2026-11-30T10:00').valueOf(), body: 'Dear Customer, EMI debit of Rs.6112/- against your loan account T07073220426052556 will be processed on 03-DEC-2026. Ensure sufficient balance in your bank account XX0327 to avoid penal charges of 2% per month on overdue EMI and bounce charges as per schedule. Ignore if paid. L&T Finance' };
  const bank = { id: 'lt2', address: 'JK-IOBCHN-S', date: dayjs('2026-12-03T07:00').valueOf(), body: 'Your a/c XXXXX27 debited for Rs. 6112.00 on 2026-12-03 towards ACH D- L AND T FINANCE LTD-T07073220426, ref 600099998888.-IOB' };
  const receipt = { id: 'lt3', address: 'VM-LNTFIN-S', date: dayjs('2026-12-03T15:00').valueOf(), body: 'Dear Customer, we have received your EMI payment of Rs.6112/- towards loan account T07073220426052556 on 03-DEC-2026. Thank you. L&T Finance' };
  assert.deepEqual([classifySms(notice.address, notice.body).status, classifySms(receipt.address, receipt.body).reason, classifySms(bank.address, bank.body).status], ['upcoming', 'loan-emi-received', 'txn']);
  const setup = async () => {
    const db = await fresh();
    useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false });
    const iob = await R.saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: 50000 });
    const first = dayjs(due).subtract(3, 'month').valueOf();
    const loan = await B.saveBill(db, { kind: 'emi', title: 'Bike loan', amount: 6112, account_id: iob, first_due: first, tenure_months: 24, paid_count: 3, next_date: B.emiNextDate(first, 3), loan_amount: 120000, sms_sender: 'LNTFIN', sms_ref: '052556' });
    return { db, iob, loan };
  };
  const state = async (db, loan) => {
    const b = (await R.listRecurring(db)).find((x) => x.id === loan);
    const out = (await R.listTxns(db)).filter((t) => t.type === 'expense');
    return [b.paid_count, out.length, out.filter((t) => t.recurring_id === loan).length, (await R.listAccounts(db)).find((a) => a.name === 'IOB').balance];
  };
  // notice → bank debit → receipt: one EMI, one expense, the notice is under the loan's name in Upcoming
  let s = await setup();
  const r1 = await S.processSmsBatch(s.db, [notice], { autoImport: true });
  assert.deepEqual([r1.added, r1.upcoming, (await R.listTxns(s.db)).length], [0, 1, 0]);
  assert.equal(JSON.parse((await R.listSms(s.db, ['upcoming']))[0].parsed).merchant, 'Bike loan');
  await S.processSmsBatch(s.db, [bank], { autoImport: true });
  await S.processSmsBatch(s.db, [receipt], { autoImport: true });
  assert.deepEqual(await state(s.db, s.loan), [4, 1, 1, 50000 - 6112]);
  assert.equal((await S.processSmsBatch(s.db, [notice, bank, receipt])).added, 0, 're-reading adds nothing');
  assert.deepEqual(await state(s.db, s.loan), [4, 1, 1, 50000 - 6112]);
  // receipt first, the bank debit later: still one EMI and one expense
  s = await setup();
  await S.processSmsBatch(s.db, [receipt], { autoImport: true });
  assert.deepEqual(await state(s.db, s.loan), [4, 1, 1, 50000 - 6112]);
  await S.processSmsBatch(s.db, [bank], { autoImport: true });
  assert.deepEqual(await state(s.db, s.loan), [4, 1, 1, 50000 - 6112]);
  // without a sender set: the receipt changes nothing, the notice is still not a spend
  s = await setup();
  await s.db.runAsync('UPDATE recurring SET sms_sender = NULL');
  await S.processSmsBatch(s.db, [notice, receipt], { autoImport: true });
  assert.deepEqual(await state(s.db, s.loan), [3, 0, 0, 50000]);
  // an older build had added the notice and the receipt as entries: taken out once, the notice back in Upcoming
  s = await setup();
  for (const [m, type] of [[notice, 'expense'], [receipt, 'income']]) {
    const tid = await R.saveTxn(s.db, { type, amount: 6112, account_id: s.iob, date: m.date, source: 'sms', sms_hash: m.id, merchant: 'L&T' });
    await R.insertSms(s.db, { id: m.id, sms_id: m.id, address: m.address, body: m.body, date: m.date, status: 'imported', parsed: '{}', txn_id: tid });
  }
  assert.equal(await S.repairMisreadSms(s.db), 2);
  assert.deepEqual([(await R.listTxns(s.db)).length, (await R.listSms(s.db, ['upcoming'])).length, (await R.listAccounts(s.db)).find((a) => a.name === 'IOB').balance], [0, 1, 50000]);
  assert.equal(await S.repairMisreadSms(s.db), 0);
});

test('People & SMS names: aliases make money back match, SMS names listed, account numbers mapped', async () => {
  const P = await import('../src/db/people.ts');
  const T = dayjs('2026-12-20T13:00').valueOf();
  const db = await fresh();
  useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: false, smsNotify: false });
  const iob = await R.saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: 50000 });
  await P.loadPersonAliases(db);
  const sms = (id, amt, who, at, tail = '27') => ({ id, address: 'JK-IOBCHN-S', date: at, body: `Your a/c no. XXXXX${tail} is credited by Rs.${amt}.00 on 2026-12-20 13:00:00.000  from ${who}(UPI Ref no 6359949${id.length}${amt})- IOB` });
  const rem = await R.saveLending(db, { person: 'Sasi', amount: 1000, account_id: iob, lent_on: T - 5 * 864e5 });
  // the SMS name has no "Sasi" in it: without his SMS names it stays income
  await S.processSmsBatch(db, [sms('a1', 400, 'ROMAN S-romansasi001@okicici', T)], { autoImport: true });
  assert.equal((await R.listLendings(db))[0].returned, 0);
  const names = await P.smsNames(db);
  assert.ok(names.some((n) => n.income === 1 && n.expense === 0 && /ROMAN S/i.test(n.name) && n.count === 1));
  // pick that SMS name for Sasi: the next payment from that UPI id is his money back
  await P.savePersonAliases(db, 'Sasi', [names.find((n) => /ROMAN S/i.test(n.name)).name, 'romansasi001@okicici']);
  await S.processSmsBatch(db, [sms('a2', 600, 'ROMAN S-romansasi001@okicici', T + 864e5)], { autoImport: true });
  // the earlier ₹400 from the same UPI id is his money back too (old credits are matched again), and the new ₹600
  assert.deepEqual([(await R.listLendings(db)).find((l) => l.id === rem).returned, (await R.listTxns(db)).filter((t) => t.type === 'income').length], [1000, 0]);
  assert.equal((await P.smsNames(db)).find((n) => /ROMAN S/i.test(n.name)).person, 'Sasi');
  // one SMS name belongs to one person: giving it to Kumar takes it from Sasi
  await P.savePersonAliases(db, 'Kumar', ['romansasi001@okicici']);
  assert.deepEqual((await P.listPeople(db)).map((p) => [p.name, p.aliases.length]), [['Kumar', 1], ['Sasi', 1]]);
  await assert.rejects(P.savePersonAliases(db, '  ', ['x']), /name/);

  // an account number the SMS use that no account has: not matched, then mapped to IOB
  await S.processSmsBatch(db, [sms('b1', 250, 'AMMA-amma@okaxis', T, '11')], { autoImport: true });
  let nums = await P.smsAccountNumbers(db);
  assert.deepEqual(nums.map((n) => [n.tail, n.account?.name ?? null]), [['11', null], ['27', 'IOB']]);
  await P.setAccountAlias(db, '11', iob);
  nums = await P.smsAccountNumbers(db);
  assert.deepEqual(nums.find((n) => n.tail === '11').account?.name, 'IOB');
  const before = (await R.listAccounts(db)).find((a) => a.id === iob).balance;
  await S.processSmsBatch(db, [sms('b2', 300, 'AMMA-amma@okaxis', T + 864e5, '11')], { autoImport: true });
  assert.equal((await R.listAccounts(db)).find((a) => a.id === iob).balance, before + 300);
  // deleting IOB into SBI moves its SMS number mapping
  const sbi = await R.saveAccount(db, { name: 'SBI', type: 'bank' });
  await R.deleteAccountWith(db, iob, { kind: 'move', to: sbi });
  assert.equal((await P.smsAccountNumbers(db)).find((n) => n.tail === '11').account?.name, 'SBI');
  // backup → restore keeps people and their SMS names
  const next = await fresh();
  await restoreBackup(next, await R.exportAll(db));
  assert.deepEqual((await P.listPeople(next)).map((p) => p.name), ['Kumar', 'Sasi']);
});

test('Donut callout labels: beside their slice, never overlap, lines stay outside the ring, tiny slices only in the legend', async () => {
  const { wheelLayout, LABEL_GAP } = await import('../src/lib/wheelLayout.ts');
  const sets = [
    [['Food', 4200], ['Rent', 8000], ['Travel', 900]],
    [['Food & Dining', 5200], ['Rent', 8000], ['Shopping', 3100], ['Bills', 1900], ['Travel', 900], ['Health', 450], ['Fun', 120], ['More', 60]],
    [['Rent', 15000], ['Tea', 40], ['Bus', 35], ['Snacks', 30], ['Parking', 20], ['Tips', 15]],
    Array.from({ length: 8 }, (_, i) => [`C${i}`, 100]),
  ];
  for (const width of [320, 375, 412]) {
    for (const rows of sets) {
      const total = rows.reduce((n, r) => n + r[1], 0);
      const { cx, cy, radius, height, side, arcs } = wheelLayout(rows.map(([label, value]) => ({ label, value, color: '#000' })), width);
      assert.ok(side >= 48, 'room for labels');
      for (const left of [true, false]) {
        const ys = arcs.filter((a) => a.labelled && a.left === left).map((a) => a.y).sort((a, b) => a - b);
        ys.forEach((y, i) => {
          assert.ok(y >= LABEL_GAP / 2 - 0.01 && y <= height - LABEL_GAP / 2 + 0.01, 'label inside the chart');
          if (i) assert.ok(y - ys[i - 1] >= LABEL_GAP - 0.01, 'labels do not overlap');
        });
      }
      for (const a of arcs) {
        assert.equal(a.labelled, rows.length <= 2 || a.value / total >= 0.03);
        if (!a.labelled) continue;
        const [edge, , elbow, end] = a.line;
        assert.ok(Math.abs(Math.hypot(edge[0] - cx, edge[1] - cy) - (radius - 1)) < 0.01, 'line starts at its slice');
        assert.ok(Math.hypot(elbow[0] - cx, elbow[1] - cy) > radius, 'elbow outside the ring');
        assert.equal(end[1], a.y);
        assert.ok(a.left ? end[0] <= side : end[0] >= width - side, 'line ends at the label');
      }
    }
  }
});

test('Account allocation survives spend, shortfall, group change and restore without moving money', async () => {
  const db = await fresh();
  const G = await import('../src/db/groups.ts');
  const id = await R.saveAccount(db, { type: 'bank', name: 'Salary', opening_balance: 10000 });
  const get = async (d = db) => (await R.listAccounts(d)).find(a => a.id === id);
  const group = await G.saveGroup(db, { name: 'Home', color: '#2563EB' });
  await G.setGroupAccounts(db, group, [id]);
  await assert.rejects(G.reserveSavings(db, id, 10001, 10000));
  await G.reserveSavings(db, id, 4000, 10000);
  assert.deepEqual(G.allocation(await get()), { expenses: 6000, savings: 4000, shortfall: 0 });
  assert.equal((await R.listTxns(db)).length, 0);
  await R.saveTxn(db, { type: 'expense', amount: 500.25, account_id: id, date: now });
  await assert.rejects(G.reserveSavings(db, id, 5000, 10000));
  assert.equal(G.allocation(await get()).expenses, 5499.75);
  await G.setAccountGroup(db, id, null);
  const next = await fresh();
  await restoreBackup(next, await R.exportAll(db));
  assert.equal((await get(next)).savings_paise, 400000);
  await R.saveTxn(db, { type: 'expense', amount: 6000, account_id: id, date: now });
  assert.deepEqual(G.allocation(await get()), { expenses: 0, savings: 3499.75, shortfall: 500.25 });
  await G.reserveSavings(db, id, 0, 3499.75);
  assert.equal(G.allocation(await get()).expenses, 3499.75);
});

test('Hiding a linked card retains its outstanding in the shared limit', async () => {
  const db = await fresh();
  const id = await R.saveAccount(db, { name: 'Main', type: 'card', bank: 'SBI', credit_limit: 100000, opening_balance: -1500 });
  const linked = await R.saveAccount(db, { name: 'Gold', type: 'card', bank: 'SBI', shared_limit_id: id, opening_balance: -30000 });
  await R.setAccountArchived(db, linked, true);
  assert.deepEqual((await loadCards(db)).map(c => c.available), [68500]);
  await R.setAccountArchived(db, linked, false);
  assert.deepEqual((await loadCards(db)).map(c => c.available), [68500, 68500]);
});

test('Cash lending and repayments agree in the export and PF notes stay editable', async () => {
  const db = await fresh();
  const cash = (await R.listAccounts(db))[0].id;
  const id = await R.saveLending(db, { amount: 750, person: 'Arun', account_id: cash, lent_on: now, remind_at: null });
  await R.receiveLending(db, id, 750, cash);
  assert.deepEqual((await C.transactionTable(db)).slice(1).map(row => row[9]), ['Cash', 'Cash']);
  const X = await import('../src/db/extra.ts');
  const date = new Date().setHours(0, 0, 0, 0);
  await X.savePF(db, { kind: 'employee', amount: 2000, date, account_id: null });
  const opening = await X.savePF(db, { kind: 'opening', amount: 25000, date: date + 1, account_id: null });
  await X.updatePF(db, opening, { amount: 25000, date: date + 1, note: 'Updated' });
  assert.equal((await X.listPF(db)).find(r => r.id === opening).note, 'Updated');
});

test('Salary split uses one deposit, rejects overbooking and cannot post or link twice', async () => {
  const db = await fresh();
  const P = await import('../src/db/salary.ts');
  const account_id = await account(db);
  const income = await R.saveTxn(db, {type:'income', amount:23000, account_id, date:now, merchant:'Salary'});
  const requests = await Promise.allSettled([1,2].map(() => P.planSalary(db,income,'Bike loan',7000)));
  assert.equal(requests.filter(x => x.status === 'fulfilled').length,1);
  const loan = (await P.salaryParts(db,income))[0].id;
  const rent = await P.planSalary(db,income,'Rent',8000);
  const savings = await P.planSalary(db,income,'Savings',5000);
  await P.planSalary(db,income,'Food',3000);
  await assert.rejects(P.planSalary(db,income,'Extra',0.01));
  await assert.rejects(P.planSalary(db,income,'Rent',8001,rent));
  assert.equal((await R.listTxns(db)).length,1);
  const payment = await R.saveTxn(db,{type:'expense',account_id,amount:7000,date:now,merchant:'Bike loan'});
  await assert.rejects(P.changeSalaryPart(db,rent,'link',payment));
  const links = await Promise.allSettled([1,2].map(() => P.changeSalaryPart(db,loan,'link',payment)));
  assert.equal(links.filter(x=>x.status==='fulfilled').length,1);
  await P.changeSalaryPart(db,savings,'reserve');
  const row = (await P.salaries(db))[0];
  assert.deepEqual([row.planned,row.completed],[2300000,1200000]);
  assert.equal((await R.listTxns(db)).length,2);
  assert.equal((await R.listAccounts(db)).find(a=>a.id===account_id).balance,16000);
  const next = await fresh();
  await restoreBackup(next,await R.exportAll(db));
  assert.equal((await P.salaries(next))[0].completed,1200000);
  await assert.rejects(R.saveTxn(next,{id:income,type:'income',amount:20000,account_id,date:now}));
  await P.changeSalaryPart(next,loan,'undo');
  assert.equal((await R.listTxns(next)).length,2);
  await P.changeSalaryPart(next,loan,'link',payment);
  await R.deleteTxn(next,payment);
  assert.equal((await P.salaries(next))[0].completed,500000);
  await R.deleteTxn(next,income);
  assert.deepEqual(await P.salaryParts(next,income),[]);
});

test('A real loan repayment can complete only one salary plan, never a wrong account or future payment', async () => {
  const db = await fresh();
  const P = await import('../src/db/salary.ts');
  const X = await import('../src/db/extra.ts');
  const account_id = await account(db);
  const cash = (await R.listAccounts(db)).find(a=>a.type==='cash').id;
  const income = await R.saveTxn(db,{type:'income',amount:23000,account_id,date:now});
  const id = await P.planSalary(db,income,'Loan',5000);
  const second = await P.planSalary(db,income,'Rent',5000);
  const borrow = await X.saveBorrow(db,{amount:5000,person:'Raj',account_id,date:now-86400000});
  await X.repayBorrow(db,borrow,5000,account_id,now);
  await R.saveTxn(db,{type:'expense',amount:5000,account_id:cash,date:now});
  await R.saveTxn(db,{type:'expense',amount:5000,account_id,date:now+86400000});
  const matches = await P.salaryPayments(db,id);
  assert.equal(matches.length,1);
  await P.changeSalaryPart(db,id,'link',matches[0].id);
  await assert.rejects(P.changeSalaryPart(db,second,'link',matches[0].id));
  assert.equal((await X.listBorrows(db))[0].returned,5000);
});

test('Explicit Me overrides the assigned owner and a repayable EMI retains one card debit', async () => {
  const db = await fresh();
  const M = await import('../src/db/move.ts');
  const U = await import('../src/db/cardUsers.ts');
  const E = await import('../src/lib/cardEmi.ts');
  const account_id = await R.saveAccount(db,{name:'Gold',type:'card',used_by:'Anna',credit_limit:50000});
  const card_user_id = await U.saveCardUser(db,{account_id,nickname:'Family',person:'Ravi',pays_back:1});
  const base = {account_id,type:'expense',date:now,payment_mode:'card'};
  const own = await R.saveTxn(db,{...base,amount:650,card_self:1});
  assert.equal((await M.afterAdd(db,own)).kind,null);
  const id = await R.saveTxn(db,{...base,amount:12000,card_user_id,tags:'office',note:'Laptop',coupon_discount:500,coupon_name:'Sale'});
  const moved = await M.afterAdd(db,id);
  const t = await R.getTxn(db,moved.id);
  assert.deepEqual([moved.person,t.payment_mode,t.tags,t.note,t.card_user_id,t.coupon_discount],['Ravi','card','office','Laptop',card_user_id,500]);
  await E.convertToEmi(db,{txnId:t.id,months:6,rate:0,fee:0,gst:false,firstDue:now+86400000});
  assert.equal((await loadCards(db))[0].liability,12650);
  assert.equal((await R.listLendings(db))[0].amount,12000);
  await assert.rejects(R.deleteLending(db,t.lending_id),/Undo the card EMI/);
  const next = await fresh();
  await restoreBackup(next,await R.exportAll(db));
  assert.equal((await loadCards(next))[0].liability,12650);
});

test('Record salary expense posts once, rejects stale edits and reuses an existing debit after reopen', async () => {
  const db = await fresh();
  const P = await import('../src/db/salary.ts');
  const account_id = (await R.listAccounts(db))[0].id;
  const category = (await R.listCategories(db, 'expense'))[0].id;
  const income = await R.saveTxn(db,{type:'income',amount:23000,account_id,date:now});
  const id = await P.planSalary(db,income,'Rent',8000);
  const item = (await P.salaryParts(db,income))[0];
  await assert.rejects(P.recordSalaryExpense(db,item,'unknown','cash'));
  await assert.rejects(P.recordSalaryExpense(db,{...item,paise:400000},category,'cash'));
  const results = await Promise.allSettled([1,2].map(()=>P.recordSalaryExpense(db,item,category,'upi')));
  assert.equal(results.filter(r => r.status === 'fulfilled').length,1);
  const [expense] = await R.listTxns(db,{type:'expense'});
  assert.deepEqual([expense.amount,expense.payment_mode,expense.note],[8000,'cash','Rent']);
  assert.equal((await P.salaries(db))[0].completed,800000);
  await P.changeSalaryPart(db,id,'undo');
  await assert.rejects(P.recordSalaryExpense(db,item,category,'cash'),/matching payment/);
  await P.changeSalaryPart(db,id,'link',expense.id);
  assert.equal((await R.listAccounts(db))[0].balance,15000);
  assert.equal((await R.listTxns(db)).length,2);
});
