// Card sharing test: 3 SBI cards on one limit (bank written 3 ways), one given to Anna, an add-on cardholder who pays
// back (Amma) and one who does not (Wife), an HDFC card. 1000+ random bank SMS / typed entries / card bill payments
// (with and without card digits) / paybacks (single and lump sum) / refunds / Undo move, checked against an
// independent money model. Synthetic data only.
// Run: npm run test:cards -- <seed> <actions>   (default seed 1, 1000 actions)
import dayjs from 'dayjs';
import { openTestDb } from './shims/test-db.ts';
import { migrateDb } from '../src/db/schema.ts';
import { exportAll, importAll, listAccounts, listLendings, listSms, listTxns, saveAccount, saveTxn, summary } from '../src/db/repo.ts';
import * as G from '../src/db/groups.ts';
import * as E from '../src/lib/cardEmi.ts';
import { saveCardUser, setCardUsedBy } from '../src/db/cardUsers.ts';
import { afterAdd, moveTxnsToAccount, routeCardHistory, undoMove } from '../src/db/move.ts';
import { acceptPendingSms, processSmsBatch } from '../src/lib/smsImport.ts';
import { loadCards } from '../src/lib/creditCard.ts';
import { useSettings } from '../src/store/settings.ts';

type DB = Parameters<typeof migrateDb>[0];
let seed = Number(process.argv[2] ?? 1);
const N = Number(process.argv[3] ?? 1000);
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const c = (n: number) => Math.round(n * 100);
const r2 = (n: number) => Math.round(n * 100) / 100;
const problems: string[] = [];
const check = (label: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${label}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

const fresh = async () => {
  const db = openTestDb() as unknown as DB;
  await migrateDb(db);
  await useSettings.getState().load(db);
  useSettings.setState({ smsEnabled: true, smsAutoImport: true, smsSenderMode: 'all', smsSenders: [], smsBlocked: [], smsAutoCreateAccounts: false, smsNotify: false, lendSkipped: [] });
  return db;
};
const db = await fresh();

// ---- accounts ------------------------------------------------------------------------------------
const LIMIT = 100000;
const IOB_OPEN = 500000;
const id = {
  IOB: await saveAccount(db, { name: 'IOB', type: 'bank', last4: '0327', opening_balance: IOB_OPEN }),
  SBI1: await saveAccount(db, { name: 'SBI Mine', type: 'card', bank: 'SBI', last4: '1111', credit_limit: LIMIT, share_bank_limit: 1 }),
  // the same bank written two other ways: must join the shared limit by itself
  SBI2: await saveAccount(db, { name: 'SBI Second', type: 'card', bank: 'SBI Card', last4: '2222' }),
  SBIA: await saveAccount(db, { name: 'SBI Anna', type: 'card', bank: 'State Bank of India', last4: '3333' }),
  HDFC: await saveAccount(db, { name: 'HDFC', type: 'card', bank: 'HDFC Bank', last4: '9999', credit_limit: 50000 }),
};
await setCardUsedBy(db, id.SBIA, 'Anna');
const amma = await saveCardUser(db, { account_id: id.SBI1, nickname: 'Amma add-on', person: 'Amma', last4: '4444', pays_back: 1 });
const wife = await saveCardUser(db, { account_id: id.SBI1, nickname: 'Wife add-on', person: 'Wife', last4: '5555', pays_back: 0 });
const accs0 = await listAccounts(db);
check('SBI Card / State Bank of India joined the SBI shared limit', [id.SBI2, id.SBIA].map((x) => accs0.find((a) => a.id === x)?.shared_limit_id), [id.SBI1, id.SBI1]);
check('HDFC stays on its own limit', accs0.find((a) => a.id === id.HDFC)?.shared_limit_id ?? null, null);

// ---- model ---------------------------------------------------------------------------------------
const debt: Record<string, number> = { SBI1: 0, SBI2: 0, SBIA: 0, HDFC: 0 }; // paise owed per card
let iob = c(IOB_OPEN);
let mySpend = 0;
let myIncome = 0;
const due: Record<'Anna' | 'Amma', number> = { Anna: 0, Amma: 0 };
const count = { annaSpends: 0, ammaSpends: 0, undone: 0, sms: 0, pendingPicked: 0, lump: 0, typed: 0 };
const allSms: { id: string; address: string; body: string; date: number }[] = [];
const DIGITS: Record<string, { card: keyof typeof debt; who: 'me' | 'Anna' | 'Amma' }> = {
  '1111': { card: 'SBI1', who: 'me' },
  '4444': { card: 'SBI1', who: 'Amma' },
  '5555': { card: 'SBI1', who: 'me' },
  '2222': { card: 'SBI2', who: 'me' },
  '3333': { card: 'SBIA', who: 'Anna' },
  '9999': { card: 'HDFC', who: 'me' },
};
const MERCHANTS = ['SWIGGY', 'ZOMATO', 'AMAZON', 'FLIPKART', 'BIGBASKET', 'UBER', 'MYNTRA', 'DMART', 'IRCTC', 'BOOKMYSHOW'];
const spend = (who: 'me' | 'Anna' | 'Amma', card: keyof typeof debt, p: number) => {
  debt[card] += p;
  if (who === 'me') mySpend += p;
  else {
    due[who] += p;
    if (who === 'Anna') count.annaSpends++;
    else count.ammaSpends++;
  }
};
let uniq = 0;
const sms = async (address: string, body: string, date: number) => {
  const m = { id: `cs${++uniq}`, address, body, date };
  allSms.push(m);
  count.sms++;
  return processSmsBatch(db, [m], { autoImport: true });
};

// ---- actions (one every ~8 hours, oldest first) -------------------------------------------------------
const start = dayjs('2026-01-05T09:00').valueOf();
const step = Math.floor((dayjs('2026-12-29T09:00').valueOf() - start) / N);
for (let i = 0; i < N; i++) {
  const at = start + i * step + int(0, Math.floor(step / 2));
  const d = dayjs(at);
  const paise = (i % 97) + 1; // keeps amounts apart (no two identical SMS)
  const roll = rnd();
  try {
    if (roll < 0.4) {
      // card spend SMS
      const digits = pick(Object.keys(DIGITS));
      const { card, who } = DIGITS[digits];
      const amt = int(50, 4000) * 100 + paise;
      const body = digits === '9999'
        ? `Rs.${(amt / 100).toFixed(2)} spent on HDFC Bank Card x9999 at ${pick(MERCHANTS)} on ${d.format('YYYY-MM-DD')}.`
        : `Rs.${(amt / 100).toFixed(2)} spent on your SBI Credit Card ending ${digits} at ${pick(MERCHANTS)} on ${d.format('DD/MM/YY')}. Trxn. not done by you? Report at https://sbicard.com/Dispute`;
      const r = await sms(digits === '9999' ? 'AX-HDFCBK-S' : 'AD-SBICRD-S', body, at);
      if (r.added !== 1) problems.push(`#${i} card SMS not added: ${JSON.stringify(r)}`);
      spend(who, card, amt);
    } else if (roll < 0.5) {
      // typed card spend (the form runs afterAdd)
      count.typed++;
      const opt = pick([
        { card: 'SBIA' as const, who: 'Anna' as const, user: null },
        { card: 'SBI1' as const, who: 'Amma' as const, user: amma },
        { card: 'SBI1' as const, who: 'me' as const, user: wife },
        { card: 'SBI2' as const, who: 'me' as const, user: null },
        { card: 'HDFC' as const, who: 'me' as const, user: null },
      ]);
      const amt = int(20, 2500) * 100 + paise;
      const tid = await saveTxn(db, { type: 'expense', amount: amt / 100, account_id: id[opt.card], date: at, merchant: pick(MERCHANTS), payment_mode: 'card', card_user_id: opt.user });
      await afterAdd(db, tid);
      spend(opt.who, opt.card, amt);
    } else if (roll < 0.65) {
      // card bill paid from IOB (bank SMS), part or full
      const card = pick(Object.keys(debt) as (keyof typeof debt)[]);
      if (debt[card] < 20000) continue;
      const amt = Math.min(debt[card], int(100, Math.floor(debt[card] / 100)) * 100) - paise;
      const last4 = { SBI1: '1111', SBI2: '2222', SBIA: '3333', HDFC: '9999' }[card];
      const bank = card === 'HDFC' ? 'HDFC' : 'SBI';
      const withDigits = rnd() < 0.6;
      const body = `Your a/c XXXXX27 debited for Rs. ${(amt / 100).toFixed(2)} on ${d.format('YYYY-MM-DD')} towards ${bank} Credit Card ${withDigits ? `payment XX${last4}` : 'bill payment'}, ref 6${String(++uniq).padStart(11, '0')}.-IOB`;
      const r = await sms('JK-IOBCHN-S', body, at);
      if (!withDigits && bank === 'SBI') {
        // 3 SBI cards, no digits: Review asks which card (the chip)
        const pend = (await listSms(db, ['pending'])).filter((m) => m.body === body);
        if (r.pending !== 1 || pend.length !== 1) problems.push(`#${i} no-digit SBI payment should wait in Review: ${JSON.stringify(r)}`);
        else {
          await acceptPendingSms(db, pend[0], { to_account_id: id[card] });
          count.pendingPicked++;
        }
      } else if (r.added !== 1) problems.push(`#${i} card payment not added: ${JSON.stringify(r)} ${body}`);
      debt[card] -= amt;
      iob -= amt;
    } else if (roll < 0.75) {
      // Anna / Amma pays back by UPI to IOB: any amount up to what they owe (one reminder or many)
      const who = rnd() < 0.7 ? 'Anna' : 'Amma';
      if (due[who] < 10000) continue;
      const amt = Math.max(100, Math.min(due[who], int(1, Math.floor(due[who] / 100)) * 100) - paise);
      const vpa = who === 'Anna' ? 'ANNA-anna@okaxis' : 'AMMA-amma@okicici';
      const r = await sms('JK-IOBCHN-S', `Your a/c no. XXXXX27 is credited by Rs.${(amt / 100).toFixed(2)} on ${d.format('YYYY-MM-DD')} 13:00:00.000  from ${vpa}(UPI Ref no 6${String(++uniq).padStart(11, '0')})- IOB`, at);
      if (r.repaid !== 1) problems.push(`#${i} payback from ${who} ${amt / 100} (owes ${due[who] / 100}) not counted as money back: ${JSON.stringify(r)}`);
      if ((r.repaidTxns[0]?.left ?? -1) >= 0 && amt > 0) count.lump++;
      due[who] -= amt;
      iob += amt;
    } else if (roll < 0.79) {
      // Anna paid the card bill himself: typed as money into his card
      if (due.Anna < 10000 || debt.SBIA < 10000) continue;
      const amt = Math.min(due.Anna, debt.SBIA, int(50, 3000) * 100) - paise;
      const tid = await saveTxn(db, { type: 'income', amount: amt / 100, account_id: id.SBIA, date: at, merchant: 'Anna', payment_mode: 'card' });
      const res = await afterAdd(db, tid);
      if (res.kind !== 'moneyBack') problems.push(`#${i} Anna paying his card was not money back: ${JSON.stringify(res)}`);
      due.Anna -= amt;
      debt.SBIA -= amt;
    } else if (roll < 0.84) {
      // refund on my own SBI card
      const digits = pick(['1111', '2222']);
      const card = DIGITS[digits].card;
      if (debt[card] < 50000) continue;
      const amt = int(10, 400) * 100 + paise;
      const r = await sms('AD-SBICRD-S', `Refund of Rs.${(amt / 100).toFixed(2)} credited to your SBI Credit Card ending ${digits} from ${pick(MERCHANTS)} on ${d.format('DD/MM/YY')}.`, at);
      if (r.added !== 1) problems.push(`#${i} refund not added: ${JSON.stringify(r)}`);
      debt[card] -= amt;
      myIncome += amt;
    } else if (roll < 0.87) {
      // a spend moved to Anna by mistake (bought for me): Undo move → my spending again
      const open = (await listLendings(db)).filter((l) => l.person === 'Anna' && !l.returned && !l.settled_at && l.account_id === id.SBIA);
      if (!open.length) continue;
      const l = pick(open);
      await undoMove(db, 'lend-' + l.id);
      count.undone++;
      count.annaSpends--;
      due.Anna -= c(l.amount);
      mySpend += c(l.amount);
    } else {
      // salary / other income to IOB
      const amt = int(1000, 60000) * 100 + paise;
      const r = await sms('JK-IOBCHN-S', `Your a/c no. XXXXX27 is credited by Rs.${(amt / 100).toFixed(2)} on ${d.format('YYYY-MM-DD')} 10:00:00.000  from ACME TECH PVT LTD(UPI Ref no 6${String(++uniq).padStart(11, '0')})- IOB`, at);
      if (r.added !== 1) problems.push(`#${i} salary not added: ${JSON.stringify(r)}`);
      iob += amt;
      myIncome += amt;
    }
  } catch (e) {
    problems.push(`#${i} threw: ${(e as Error).message}`);
  }
  if (problems.length > 12) break;
}

const from = start - 864e5;
const to = dayjs('2026-12-31T23:59').valueOf();

// ---- account groups, entries moved between the SBI cards, card EMI on the shared limit ---------------
const gCards = await G.saveGroup(db, { name: 'SBI cards', color: '#2563EB' });
const gBanks = await G.saveGroup(db, { name: 'Banks', color: '#16A34A' });
await G.setGroupAccounts(db, gCards, [id.SBI1, id.SBI2, id.SBIA, id.IOB]);
// IOB picked for Banks leaves SBI cards
await G.setGroupAccounts(db, gBanks, [id.IOB]);
try {
  await G.saveGroup(db, { name: 'sbi CARDS', color: '#000000' });
  problems.push('a second group with the same name was allowed');
} catch {
  // expected
}
// spends that went to the wrong SBI card: moved to the right one (shared available stays the same)
const wrong = await db.getAllAsync<{ id: string; amount: number }>("SELECT id, amount FROM transactions WHERE account_id = ? AND type = 'expense' AND lending_id IS NULL LIMIT 5", [id.SBI2]);
const mv = await moveTxnsToAccount(db, wrong.map((x) => x.id), id.SBI2, id.SBI1);
check('wrong-card spends moved', mv.moved, wrong.length);
const shifted = wrong.reduce((n, x) => n + c(x.amount), 0);
debt.SBI2 -= shifted;
debt.SBI1 += shifted;
// Anna's reminder rows are not moved off his card
const annaRows = await db.getAllAsync<{ id: string }>('SELECT id FROM transactions WHERE account_id = ? AND lending_id IS NOT NULL LIMIT 3', [id.SBIA]);
const mv2 = await moveTxnsToAccount(db, annaRows.map((x) => x.id), id.SBIA, id.SBI1);
check("Anna's reminder rows stay on his card", [mv2.moved, mv2.skipped.length], [0, annaRows.length]);
// the biggest SBI purchase turned into a no-cost EMI: still spending once, the card still owes it
const big = await db.getFirstAsync<{ id: string }>("SELECT id FROM transactions WHERE account_id = ? AND type = 'expense' AND lending_id IS NULL ORDER BY amount DESC LIMIT 1", [id.SBI1]);
if (big) {
  try {
    await E.convertToEmi(db, { txnId: big.id, months: 6, rate: 0, fee: 0, gst: false, firstDue: to + 20 * 864e5 }, to);
  } catch (e) {
    problems.push(`card EMI on the shared SBI card: ${(e as Error).message}`);
  }
}

// ---- checks --------------------------------------------------------------------------------------
async function verify(d: DB, tag: string) {
  const accs = Object.fromEntries((await listAccounts(d)).map((a) => [a.id, c(a.balance)]));
  check(`${tag} IOB balance`, accs[id.IOB], iob);
  for (const k of Object.keys(debt)) check(`${tag} ${k} balance (owed)`, accs[id[k as keyof typeof id]], -debt[k]);
  check(`${tag} net worth`, Object.values(accs).reduce((n, x) => n + x, 0), iob - Object.values(debt).reduce((n, x) => n + x, 0));
  const s = await summary(d, from, to);
  check(`${tag} my spending (Anna / Amma spends not in it)`, c(s.expense), mySpend);
  check(`${tag} my income (paybacks not in it)`, c(s.income), myIncome);
  const lends = await listLendings(d);
  for (const who of ['Anna', 'Amma'] as const) check(`${tag} ${who} owes`, lends.filter((l) => l.person === who).reduce((n, l) => n + c(l.amount) - c(l.returned), 0), due[who]);
  check(`${tag} no reminder paid back more than given`, lends.filter((l) => l.returned > l.amount + 0.005).length, 0);
  check(`${tag} settled = fully paid`, lends.filter((l) => !!l.settled_at !== l.returned >= l.amount - 0.005).length, 0);
  check(`${tag} one reminder per Anna spend`, lends.filter((l) => l.person === 'Anna').length, count.annaSpends);
  check(`${tag} one reminder per Amma spend`, lends.filter((l) => l.person === 'Amma').length, count.ammaSpends);
  const plainAnna = await d.getFirstAsync<{ n: number }>("SELECT COUNT(*) n FROM transactions WHERE account_id = ? AND type = 'expense'", [id.SBIA]);
  check(`${tag} plain expenses left on Anna's card = the ones undone`, plainAnna?.n, count.undone);
  const cards = await loadCards(d, to);
  const sbi = cards.filter((l) => [id.SBI1, id.SBI2, id.SBIA].includes(l.card.id));
  // used = what the 3 cards owe (a card in credit counts 0); a card's own credit (advance) adds to its own available only
  const owedOf = (cardId: string) => debt[Object.keys(id).find((k) => id[k as keyof typeof id] === cardId) as keyof typeof debt];
  const sbiUsed = [id.SBI1, id.SBI2, id.SBIA].reduce((n, x) => n + Math.max(owedOf(x), 0), 0);
  check(`${tag} each SBI card: shared limit and available = limit − all 3 cards`, sbi.map((l) => [l.sharedLimit, c(l.available), l.sharedNames?.length]), sbi.map((l) => [LIMIT, c(LIMIT) - sbiUsed + Math.max(-owedOf(l.card.id), 0), 3]));
  check(`${tag} each card liability`, cards.map((l) => c(l.liability)), cards.map((l) => Math.max(owedOf(l.card.id), 0)));
  const hdfc = cards.find((l) => l.card.id === id.HDFC);
  check(`${tag} HDFC available on its own limit`, c(hdfc?.available ?? 0), c(50000) - debt.HDFC);
  const dupHash = await d.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM (SELECT sms_hash FROM transactions WHERE sms_hash IS NOT NULL GROUP BY sms_hash HAVING COUNT(*) > 1)');
  check(`${tag} no SMS used twice`, dupHash?.n, 0);
  const orphan = await d.getFirstAsync<{ n: number }>("SELECT COUNT(*) n FROM sms_messages WHERE status = 'imported' AND (txn_id IS NULL OR txn_id NOT IN (SELECT id FROM transactions))");
  check(`${tag} every read SMS points at its entry`, orphan?.n, 0);
  // account groups: totals = their accounts, Activity filter = entries touching them
  const totals = G.groupTotals(await listAccounts(d), await G.listGroups(d)).map((g) => [g.group?.name ?? 'none', c(g.total)]).sort();
  check(`${tag} group totals`, totals, [['Banks', iob], ['SBI cards', -(debt.SBI1 + debt.SBI2 + debt.SBIA)], ['none', -debt.HDFC]].sort());
  const shown = await listTxns(d, { groupId: gCards, limit: 1e6 });
  const want = await d.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM transactions WHERE account_id IN (?,?,?) OR to_account_id IN (?,?,?)', [id.SBI1, id.SBI2, id.SBIA, id.SBI1, id.SBI2, id.SBIA]);
  check(`${tag} Activity "SBI cards" filter`, shown.length, want?.n);
}
await verify(db, 'live');
check('nothing left in Review', (await listSms(db, ['pending'])).length, 0);

// re-reading every SMS adds nothing
const again = await processSmsBatch(db, allSms, { autoImport: true });
check('re-scan: all duplicates, nothing added / repaid / pending', [again.added, again.repaid, again.pending, again.duplicates], [0, 0, 0, allSms.length]);
// the undone spends stay yours (not moved back to Anna by "move earlier spends too")
check('moving earlier spends again moves nothing', await routeCardHistory(db, id.SBIA), 0);
await verify(db, 'after re-scan');

// backup → restore on a new phone gives the same money
const next = await fresh();
await importAll(next, await exportAll(db) as never);
await verify(next, 'restored');

console.log(`seed ${process.argv[2] ?? 1} · ${N} actions · ${count.sms} SMS · ${count.typed} typed · Anna spends ${count.annaSpends} (undone ${count.undone}) · Amma spends ${count.ammaSpends} · no-digit SBI payments picked in Review ${count.pendingPicked}`);
console.log(`model: IOB ${r2(iob / 100)} · owed ${Object.entries(debt).map(([k, v]) => `${k} ${r2(v / 100)}`).join(' · ')} · Anna owes ${r2(due.Anna / 100)} · Amma owes ${r2(due.Amma / 100)} · my spend ${r2(mySpend / 100)}`);
if (problems.length) {
  console.log(`\n${problems.length} PROBLEM(S):\n - ${problems.slice(0, 15).join('\n - ')}`);
  process.exit(1);
}
console.log('ALL MATCH ✓ shared SBI limit, Anna card, add-on payback, card payments, lump paybacks, undo, re-scan, restore');
