// Big random test: 1000+ mixed records with every kind of entry, checked against an independent "real money" model.
// Run: npm run test:big -- <seed> <actions>   (default seed 1, 1000 actions ≈ 790 records)
import dayjs from 'dayjs';
import { openTestDb } from './shims/test-db.ts';
import { migrateDb } from '../src/db/schema.ts';
import {
  deleteLending,
  deleteTxn,
  exportAll,
  getTxn,
  importAll,
  listAccounts,
  listBudgets,
  listCategories,
  listLendings,
  listRecurring,
  listTxns,
  receiveLending,
  reopenLending,
  saveAccount,
  saveBudget,
  saveCategory,
  saveLending,
  saveTxn,
  summary,
  lendingRows,
} from '../src/db/repo.ts';
import { processSmsBatch } from '../src/lib/smsImport.ts';
import { classifySms } from '../src/lib/smsParser.ts';
import { personIn } from '../src/lib/lendMatch.ts';
import { emiNextDate, markRecurringPaid, saveBill, skipRecurring } from '../src/lib/recurring.ts';
import { transactionTable, importTransactionsCsvText } from '../src/lib/csv.ts';
import { useSettings } from '../src/store/settings.ts';

type DB = Parameters<typeof migrateDb>[0];
let seed = Number(process.argv[2] ?? 1);
const N = Number(process.argv[3] ?? 1000);
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const problems: string[] = [];
const check = (label: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${label}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

const db = openTestDb() as unknown as DB;
await migrateDb(db);
await useSettings.getState().load(db);
useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: true, smsNotify: false, lendSkipped: [] });

// ---- accounts ------------------------------------------------------------------------------------
const OPEN = { Cash: 5000, IOB: 40000, SBI: 25000, HDFC: 15000, Card: 0, Paytm: 1200 };
const cashId = (await listAccounts(db)).find((a) => a.type === 'cash')?.id ?? (await saveAccount(db, { name: 'Cash', type: 'cash' }));
await db.runAsync('UPDATE accounts SET name = ?, opening_balance = ? WHERE id = ?', ['Cash', OPEN.Cash, cashId]);
const ids: Record<string, string> = {
  Cash: cashId,
  IOB: await saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: OPEN.IOB }),
  SBI: await saveAccount(db, { name: 'SBI', type: 'bank', last4: '9876', opening_balance: OPEN.SBI }),
  HDFC: await saveAccount(db, { name: 'HDFC', type: 'bank', last4: '4321', opening_balance: OPEN.HDFC }),
  Card: await saveAccount(db, { name: 'Card', type: 'card', last4: '5566', opening_balance: OPEN.Card }),
  Paytm: await saveAccount(db, { name: 'Paytm', type: 'wallet', opening_balance: OPEN.Paytm }),
};
const nameOf = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
const bal: Record<string, number> = { ...OPEN }; // the real money in each account
let income = 0;
let expense = 0;
let messSpent = 0; // hand spends in the test's own "Hostel mess" category (budget check)
const expCats = (await listCategories(db, 'expense')).filter((c) => c.name !== 'Others');
const incCats = await listCategories(db, 'income');
const mess = await saveCategory(db, { name: 'Hostel mess', type: 'expense', icon: 'food', color: '#336699' });
await saveBudget(db, mess, 50000);
const MODES = ['cash', 'upi', 'card', 'netbanking', 'other'] as const;
const FRIENDS = ['SASI KUMAR', 'RAVI TEJA', 'ARUN PRAKASH', 'KARTHIK RAJA', 'VIJAY ANAND', 'GOKUL NATH'];
const SHOPS = ['SWIGGY', 'ZOMATO', 'AMAZON PAY', 'FLIPKART', 'BIG BAZAAR', 'APOLLO PHARMACY', 'IRCTC', 'JIO RECHARGE'];
const PAYERS = ['EMPLOYER LTD', 'AMAZON REFUND', 'FREELANCE CLIENT', 'GOOGLE PAY CASHBACK'];

// hand entries live on accounts no bank SMS reads (Cash, Paytm, Card) and use paise amounts, so no SMS can be "them"
const HAND_ACCS = ['Cash', 'Paytm', 'Card'];
const hand: { id: string; type: 'expense' | 'income' | 'transfer'; amount: number; acc: string; to?: string; mess: boolean }[] = [];
// money reminders the model knows: due per reminder, and which money moved by hand / by SMS
type Rem = { id: string; person: string; amount: number; returned: number; acc: string | null; lentOn: number; fromSms: boolean; backs: { amt: number; acc: string; sms: boolean }[]; closed: boolean };
const rems: Rem[] = [];
const smsExpenses: { id: string; amount: number; acc: string; person: string; date: number }[] = []; // friend payments, not yet reminders
let t = dayjs('2026-07-01T09:00').valueOf();
let ref = 700000000000;
let emiPaid = 0;

const first = dayjs('2026-07-05T09:00').valueOf();
await saveBill(db, { kind: 'emi', title: 'Bajaj loan', amount: 3200, type: 'expense', frequency: 'monthly', first_due: first, tenure_months: 24, paid_count: 0, next_date: first, account_id: ids.HDFC });
const rentBill = await saveBill(db, { title: 'Room rent', amount: 4500.5, type: 'expense', frequency: 'monthly', next_date: dayjs('2026-07-03T09:00').valueOf(), account_id: ids.Cash, category_id: mess });

const sms = async (address: string, body: string, want: { kind: 'debit' | 'credit'; amount: number }) => {
  const c = classifySms(address, body);
  if (c.status !== 'txn' || c.txn.kind !== want.kind || Math.abs(c.txn.amount - want.amount) > 0.005) problems.push(`generator SMS not read as ${want.kind} ${want.amount}: ${body}`);
  return processSmsBatch(db, [{ id: String(ref), address, body, date: t }]);
};
const bankSms = (acc: 'IOB' | 'SBI' | 'HDFC', kind: 'debit' | 'credit', amt: number, who: string) => {
  const d = dayjs(t);
  if (acc === 'IOB')
    return kind === 'debit'
      ? `Your a/c no. XXXXXXXX0327 is debited for Rs.${money(amt)} on ${d.format('DD-MM-YYYY')} trf to ${who}. Avl Bal Rs.${money(bal.IOB)} -IOB`
      : `Your a/c no. XXXXXXXX0327 is credited by Rs.${money(amt)} on ${d.format('DD-MM-YYYY')} by UPI ref no ${ref} from ${who}. Avl Bal Rs.${money(bal.IOB)} -IOB`;
  if (acc === 'SBI')
    return kind === 'debit'
      ? `Dear UPI user A/C X9876 debited by ${amt}.0 on date ${d.format('DDMMMYY')} trf to ${who} Refno ${ref}. Avl Bal Rs ${money(bal.SBI)} -SBI`
      : `Dear UPI user A/C X9876 credited by ${amt}.0 on date ${d.format('DDMMMYY')} trf from ${who} Refno ${ref}. Avl Bal Rs ${money(bal.SBI)} -SBI`;
  return kind === 'debit' ? `Sent Rs.${money(amt)} From HDFC Bank A/C *4321 To ${who} On ${d.format('DD/MM/YY')} Ref ${ref}` : `Received Rs.${money(amt)} in HDFC Bank A/C *4321 from ${who} on ${d.format('DD/MM/YY')} Ref ${ref}`;
};
const addrOf = { IOB: 'JK-IOBCHN-S', SBI: 'VM-SBIUPI-S', HDFC: 'AD-HDFCBK-S' } as const;

let lastAct = '';
let diverged = false;
for (let i = 0; i < N; i++) {
  if (!diverged && i > 0) {
    const appDue = r2((await listLendings(db)).filter((l) => !l.settled_at).reduce((q, l) => q + l.amount - l.returned, 0));
    const modelDue = r2(rems.filter((r) => !r.closed).reduce((q, r) => q + r.amount - r.returned, 0));
    if (appDue !== modelDue) {
      diverged = true;
      problems.push(`FIRST divergence after step ${i - 1} (${lastAct}): app due ${appDue}, model due ${modelDue}
     app: ${(await listLendings(db)).map((l) => `${l.person}:${l.amount}-${l.returned}${l.settled_at ? '(paid)' : ''}`).join(' | ')}
     model: ${rems.map((r) => `${r.person}:${r.amount}-${r.returned}${r.closed ? '(paid)' : ''}`).join(' | ')}`);
    }
  }
  t += int(1, 8) * 3600e3 + int(0, 59) * 60e3;
  ref++;
  const roll = rnd();
  lastAct = roll < 0.47 ? 'hand/sms' : roll < 0.55 ? 'card' : roll < 0.6 ? 'own transfer' : roll < 0.68 ? 'pay friend + reminder' : roll < 0.74 ? 'friend pays back SMS' : roll < 0.78 ? 'cash lend / got back' : roll < 0.81 ? 'reopen or delete' : roll < 0.87 ? 'edit hand' : roll < 0.91 ? 'delete hand' : roll < 0.95 ? 'EMI' : 'rent';
  if (roll < 0.17) {
    // hand expense, every field
    const acc = pick(HAND_ACCS);
    const amount = r2(int(10, 2000) + int(1, 99) / 100);
    const isMess = rnd() < 0.3;
    const cat = isMess ? mess : pick(expCats).id;
    const id = await saveTxn(db, {
      type: 'expense',
      amount,
      account_id: ids[acc],
      category_id: cat,
      date: t,
      merchant: pick([...SHOPS, 'Tea stall', 'Mess']),
      note: rnd() < 0.5 ? `note ${i}` : null,
      tags: rnd() < 0.3 ? 'trip, hostel' : null,
      payment_mode: acc === 'Cash' ? 'cash' : pick([...MODES]),
    });
    hand.push({ id, type: 'expense', amount, acc, mess: isMess });
    bal[acc] -= amount;
    expense += amount;
    if (isMess) messSpent += amount;
  } else if (roll < 0.23) {
    const acc = pick(['Cash', 'Paytm']);
    const amount = r2(int(50, 5000) + int(1, 99) / 100);
    const id = await saveTxn(db, { type: 'income', amount, account_id: ids[acc], category_id: pick(incCats).id, date: t, merchant: pick(PAYERS), note: 'hand income', payment_mode: 'cash' });
    hand.push({ id, type: 'income', amount, acc, mess: false });
    bal[acc] += amount;
    income += amount;
  } else if (roll < 0.27) {
    // hand transfer between hand accounts (incl. paying the card from Cash)
    const from = pick(HAND_ACCS);
    const to = pick(HAND_ACCS.filter((a) => a !== from));
    const amount = r2(int(10, 1500) + int(1, 99) / 100);
    const id = await saveTxn(db, { type: 'transfer', amount, account_id: ids[from], to_account_id: ids[to], date: t, note: 'move', payment_mode: 'other' });
    hand.push({ id, type: 'transfer', amount, acc: from, to, mess: false });
    bal[from] -= amount;
    bal[to] += amount;
  } else if (roll < 0.47) {
    // bank SMS: shop debit / salary-like credit (debits end in 0, credits in 5: never the same amount)
    const acc = pick(['IOB', 'SBI', 'HDFC'] as const);
    if (rnd() < 0.65) {
      const amt = int(1, 300) * 10;
      bal[acc] -= amt;
      expense += amt;
      await sms(addrOf[acc], bankSms(acc, 'debit', amt, pick(SHOPS)), { kind: 'debit', amount: amt });
    } else {
      const amt = int(1, 800) * 10 + 5;
      bal[acc] += amt;
      income += amt;
      await sms(addrOf[acc], bankSms(acc, 'credit', amt, pick(PAYERS)), { kind: 'credit', amount: amt });
    }
  } else if (roll < 0.55) {
    // card spend SMS, or the card bill paid from IOB by SMS
    if (rnd() < 0.7) {
      const amt = int(1, 200) * 10;
      bal.Card -= amt;
      expense += amt;
      await sms('AX-ICICIT-S', `INR ${money(amt)} spent using ICICI Bank Card XX5566 on ${dayjs(t).format('DD-MMM-YY')} on ${pick(SHOPS)}. Avl Limit: INR 48,501.00.`, { kind: 'debit', amount: amt });
    } else if (bal.Card < -10) {
      const amt = Math.round(-bal.Card);
      bal.IOB -= amt;
      bal.Card += amt;
      await sms('JK-IOBCHN-S', `Your a/c no. XXXXXXXX0327 is debited for Rs.${money(amt)} on ${dayjs(t).format('DD-MM-YYYY')} towards ICICI Credit Card XX5566 payment. Avl Bal Rs.${money(bal.IOB)} -IOB`, { kind: 'debit', amount: amt });
    }
  } else if (roll < 0.6) {
    // own UPI transfer IOB ↔ SBI: two SMS, sometimes the credit first
    const [from, to] = rnd() < 0.5 ? (['IOB', 'SBI'] as const) : (['SBI', 'IOB'] as const);
    const amt = int(1, 100) * 100 + 3; // ends in 3: no other SMS has it
    bal[from] -= amt;
    bal[to] += amt;
    const debitBody = bankSms(from, 'debit', amt, 'PRAVEEN');
    const creditBody = bankSms(to, 'credit', amt, 'PRAVEEN');
    const d = { id: `${ref}d`, address: addrOf[from], body: debitBody, date: t };
    const c = { id: `${ref}c`, address: addrOf[to], body: creditBody, date: t + 30e3 };
    if (rnd() < 0.5) await processSmsBatch(db, [d, c]);
    else {
      await processSmsBatch(db, [{ ...c, date: t }]);
      await processSmsBatch(db, [{ ...d, date: t + 30e3 }]);
    }
  } else if (roll < 0.68) {
    // paid a friend by UPI (bank SMS) — usually turned into a money reminder right away
    const acc = pick(['IOB', 'SBI', 'HDFC'] as const);
    const amt = int(1, 100) * 10 + 7; // ends in 7
    const who = pick(FRIENDS);
    bal[acc] -= amt;
    await sms(addrOf[acc], bankSms(acc, 'debit', amt, who), { kind: 'debit', amount: amt });
    const e = (await listTxns(db)).find((x) => x.sms_hash && Math.abs(x.amount - amt) < 0.005 && x.type === 'expense' && !x.lending_id);
    if (e && rnd() < 0.85) {
      const id = await saveLending(db, { person: e.merchant!, amount: amt, account_id: e.account_id, lent_on: e.date, remind_at: null, from_txn_id: e.id });
      rems.push({ id, person: who, amount: amt, returned: 0, acc, lentOn: e.date, fromSms: true, backs: [], closed: false });
    } else {
      expense += amt;
      if (e) smsExpenses.push({ id: e.id, amount: amt, acc, person: who, date: t });
    }
  } else if (roll < 0.74) {
    // the friend pays back (part) by bank SMS into any bank account
    const open = rems.filter((r) => !r.closed && r.amount - r.returned > 1 && r.lentOn <= t);
    if (open.length) {
      const r = pick(open);
      const acc = pick(['IOB', 'SBI', 'HDFC'] as const);
      const amt = Math.max(1, Math.floor((r.amount - r.returned) * pick([0.3, 0.5, 1])));
      // the app counts it on the OLDEST open reminder of that person that it fits (pickLending)
      const target = rems.filter((x) => !x.closed && personIn(x.person, r.person) && x.amount - x.returned >= amt - 0.005 && x.lentOn - 864e5 <= t).sort((a, b) => a.lentOn - b.lentOn)[0];
      bal[acc] += amt;
      if (target) {
        target.returned += amt;
        target.backs.push({ amt, acc, sms: true });
        if (target.returned >= target.amount - 0.005) target.closed = true;
      } else income += amt;
      const before = (await listLendings(db)).filter((l) => !l.settled_at).map((l) => `${l.person}:${l.amount}-${l.returned}@${dayjs(l.lent_on).format('MM-DD HH:mm')}`);
      const res = await sms(addrOf[acc], bankSms(acc, 'credit', amt, r.person), { kind: 'credit', amount: amt });
      if (!!target !== res.repaid > 0) problems.push(`step ${i}: ${r.person} pays ${amt} at ${dayjs(t).format('MM-DD HH:mm')}: model ${target ? 'money back' : 'income'}, app ${res.repaid ? 'money back' : 'income'}
     app open: ${before.join(' | ')}
     model open: ${rems.filter((x) => !x.closed).map((x) => `${x.person}:${x.amount}-${x.returned}`).join(' | ')}`);
    }
  } else if (roll < 0.78) {
    // money lent in cash (hand), got back in cash by hand later
    if (rnd() < 0.5) {
      const amt = r2(int(100, 900) + 0.25);
      const who = pick(FRIENDS);
      const id = await saveLending(db, { person: `${who} cash`, amount: amt, account_id: ids.Cash, lent_on: t, remind_at: null });
      rems.push({ id, person: `${who} cash`, amount: amt, returned: 0, acc: 'Cash', lentOn: t, fromSms: false, backs: [], closed: false });
      bal.Cash -= amt;
    } else {
      const open = rems.filter((r) => !r.closed && r.amount - r.returned > 1);
      if (open.length) {
        const r = pick(open);
        const amt = r2(Math.min(r.amount - r.returned, int(1, 300) + 0.5));
        await receiveLending(db, r.id, amt, ids.Cash, t);
        r.returned += amt;
        r.backs.push({ amt, acc: 'Cash', sms: false });
        if (r.returned >= r.amount - 0.005) r.closed = true;
        bal.Cash += amt;
      }
    }
  } else if (roll < 0.81) {
    // "Mark not paid" or "Delete reminder"
    const r = rems.length ? pick(rems) : null;
    if (r && rems.includes(r)) {
      const handBack = r.backs.filter((b) => !b.sms);
      const smsBack = r.backs.filter((b) => b.sms);
      for (const b of handBack) bal[b.acc] -= b.amt; // hand money-back entries are removed
      for (const b of smsBack) income += b.amt; // bank-SMS ones stay as income
      if (rnd() < 0.5) {
        const kept = await reopenLending(db, r.id);
        // as the Money reminders screen does: those incomes are not matched to it again
        useSettings.setState({ lendSkipped: [...useSettings.getState().lendSkipped, ...kept.flatMap((x) => [`${r.id}:${x}`, `*:${x}`])] });
        r.returned = 0;
        r.backs = [];
        r.closed = false;
      } else {
        const del = await deleteLending(db, r.id);
        useSettings.setState({ lendSkipped: [...useSettings.getState().lendSkipped, ...del.incomeIds.map((x) => `*:${x}`)] });
        if (r.fromSms) expense += r.amount; // the bank-SMS payment stays as an expense
        else if (r.acc) bal[r.acc] += r.amount; // a hand one goes, as if it never happened
        rems.splice(rems.indexOf(r), 1);
      }
    }
  } else if (roll < 0.87) {
    // edit a hand entry: amount / account / category / note
    const h = hand.length ? pick(hand) : null;
    if (h && (await getTxn(db, h.id))) {
      const x = (await getTxn(db, h.id))!;
      const amount = r2(int(10, 1500) + int(1, 99) / 100);
      const acc = h.type === 'income' ? pick(['Cash', 'Paytm']) : pick(HAND_ACCS.filter((a) => a !== h.to));
      // undo old, apply new
      if (h.type === 'expense') {
        bal[h.acc] += h.amount;
        expense -= h.amount;
        if (h.mess) messSpent -= h.amount;
        bal[acc] -= amount;
        expense += amount;
        if (h.mess) messSpent += amount;
      } else if (h.type === 'income') {
        bal[h.acc] -= h.amount;
        income -= h.amount;
        bal[acc] += amount;
        income += amount;
      } else {
        bal[h.acc] += h.amount;
        bal[h.to!] -= h.amount;
        bal[acc] -= amount;
        bal[h.to!] += amount;
      }
      await saveTxn(db, { ...x, amount, account_id: ids[acc], note: `edited ${i}` });
      h.amount = amount;
      h.acc = acc;
    }
  } else if (roll < 0.91) {
    // delete a hand entry
    const h = hand.length ? pick(hand) : null;
    if (h) {
      await deleteTxn(db, h.id);
      if (h.type === 'expense') {
        bal[h.acc] += h.amount;
        expense -= h.amount;
        if (h.mess) messSpent -= h.amount;
      } else if (h.type === 'income') {
        bal[h.acc] -= h.amount;
        income -= h.amount;
      } else {
        bal[h.acc] += h.amount;
        bal[h.to!] -= h.amount;
      }
      hand.splice(hand.indexOf(h), 1);
    }
  } else if (roll < 0.95) {
    // EMI: the NACH debit SMS on HDFC (marks the EMI paid by itself)
    let b = (await listRecurring(db)).find((x) => x.kind === 'emi')!;
    // missed EMIs: the user taps Skip until the next one is ahead (Skip does not count as paid)
    while (b.active && b.next_date < t - 4 * 864e5) {
      await skipRecurring(db, b);
      b = (await listRecurring(db)).find((x) => x.kind === 'emi')!;
    }
    // the bank takes it on its due date (only when that date is still ahead / within the last few days)
    if (b.active && b.next_date >= t - 4 * 864e5) {
      if (b.next_date > t) t = b.next_date + 3600e3;
      bal.HDFC -= 3200;
      expense += 3200;
      emiPaid++;
      await sms('AD-HDFCBK-S', `Sent Rs.3,200.00 From HDFC Bank A/C *4321 To BAJAJ FINANCE LOAN EMI On ${dayjs(t).format('DD/MM/YY')} Ref ${ref}`, { kind: 'debit', amount: 3200 });
    }
  } else {
    // rent bill "Mark paid" (hand, Cash)
    const b = (await listRecurring(db)).find((x) => x.id === rentBill)!;
    await markRecurringPaid(db, b, t);
    const e = (await listTxns(db)).find((x) => x.source === 'recurring' && Math.abs(x.date - t) < 1000)!;
    hand.push({ id: e.id, type: 'expense', amount: 4500.5, acc: 'Cash', mess: true });
    bal.Cash -= 4500.5;
    expense += 4500.5;
    messSpent += 4500.5;
  }
}

// ---- checks ----------------------------------------------------------------------------------------
const appBal = async (d: DB) => Object.fromEntries((await listAccounts(d)).map((a) => [nameOf[a.id] ?? a.name, r2(a.balance)]));
const want = Object.fromEntries(Object.entries(bal).map(([k, v]) => [k, r2(v)]));
const range = { from: dayjs('2026-01-01').valueOf(), to: dayjs('2040-01-01').valueOf() };
const totals = async (d: DB) => {
  const s = await summary(d, range.from, range.to);
  return { income: r2(s.income), expense: r2(s.expense) };
};
const records = (await listTxns(db)).length;
check('balances (each account)', await appBal(db), want);
check('net worth', r2(Object.values(await appBal(db)).reduce((s, v) => s + v, 0)), r2(Object.values(want).reduce((s, v) => s + v, 0)));
check('reports: income / expense', await totals(db), { income: r2(income), expense: r2(expense) });
const mb = (await listBudgets(db, range.from, range.to)).find((b) => b.category_id === mess);
check('budget: Hostel mess spent', r2(mb?.spent ?? 0), r2(messSpent));
const ls = await listLendings(db);
check(
  'money reminders: due',
  r2(ls.filter((l) => !l.settled_at).reduce((s, l) => s + l.amount - l.returned, 0)),
  r2(rems.filter((r) => !r.closed).reduce((s, r) => s + r.amount - r.returned, 0)),
);
check('EMI paid count', (await listRecurring(db)).find((x) => x.kind === 'emi')!.paid_count, Math.min(24, emiPaid));
check('no orphan money-reminder rows', (await lendingRows(db)).filter((r) => !ls.some((l) => l.id === r.lending_id)).length, 0);

// backup → restore on a new phone
const bk = JSON.parse(JSON.stringify(await exportAll(db)));
const db2 = openTestDb() as unknown as DB;
await migrateDb(db2);
await useSettings.getState().load(db2);
await importAll(db2, bk);
check('restore: balances', await appBal(db2), await appBal(db));
check('restore: reports', await totals(db2), await totals(db));
check('restore: records', (await listTxns(db2)).length, records);

// CSV export → import into an empty app: same income / expense
const rows = await transactionTable(db);
const csv = rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
const db3 = openTestDb() as unknown as DB;
await migrateDb(db3);
await useSettings.getState().load(db3);
const imp = await importTransactionsCsvText(db3, csv);
check('CSV round trip: rows', imp.added + imp.existing, records);
check('CSV round trip: reports', await totals(db3), await totals(db));

console.log(`seed ${process.argv[2] ?? 1}: ${N} actions → ${records} records, ${rems.length} money reminders, EMI ${emiPaid} paid`);
console.log(problems.length ? `${problems.length} MISMATCH\n` + problems.join('\n') : 'ALL MATCH ✓ balances, net worth, reports, budget, reminders, EMI, restore, CSV');

process.exit(problems.length ? 1 : 0);
