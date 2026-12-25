// Run: node scripts/test-parser.ts   (Node 23.6+ strips TypeScript types natively)
import { classifySms } from '../src/lib/smsParser.ts';

type Case = { address: string; body: string; expect: Record<string, unknown> };

const cases: Case[] = [
  {
    address: 'JK-IOBCHN-S',
    body: 'Rs.390.00 Credited to SB-xxx0327 AcBal:1111.00 CLRBal: 1122.80 [NEFT-UTIB-AXISCN1575357793-SWIGGY LIM-/CUST/ SWI ] ERAL on 22-12-2026 21:31:56.IOB.',
    expect: { status: 'txn', kind: 'credit', amount: 390, accountTail: '0327', balance: 1111, merchant: 'Swiggy', bank: 'IOB', mode: 'netbanking' },
  },
  {
    // IOB UPI credit: name before the UPI id
    address: 'JK-IOBCHN-S',
    body: 'Your a/c no. XXXXX27 is credited by Rs.80.00 on 2026-12-25 15:41:28.180  from SASI KUMAR-romansasi001-1@okicici(UPI Ref no 635994968012)- IOB',
    expect: { status: 'txn', kind: 'credit', amount: 80, accountTail: '27', merchant: 'Sasi Kumar', bank: 'IOB', mode: 'upi' },
  },
  {
    address: 'JK-IOBCHN-S',
    body: 'Your a/c XXXXX27 debited for payee SASI KUMAR for Rs. 100.00 on 2026-12-24, ref 672427567690.If not you, report to your bank immediately-IOB.',
    expect: { status: 'txn', kind: 'debit', amount: 100, accountTail: '27', merchant: 'Sasi Kumar', bank: 'IOB' },
  },
  {
    // "credited by Rs." must not make "Rs" the payee
    address: 'JK-IOBCHN-S',
    body: 'Your a/c no. XXXXXXXX0327 is credited by Rs.1,111.00 on 24-12-2026 by UPI ref no 412345678901 from RAVI. Avl Bal Rs.11,111.00 -IOB',
    expect: { status: 'txn', kind: 'credit', amount: 1111, accountTail: '0327', balance: 11111, merchant: 'Ravi', bank: 'IOB' },
  },
  {
    address: 'JX-IOBCHN-S',
    body: 'Your a/c XXXXX27 debited for payee We chai for Rs. 20.00 on 2026-12-21, ref 535612345678. If not done, SMS BLOCKUPI to 9444394443.-IOB',
    expect: { status: 'txn', kind: 'debit', amount: 20, accountTail: '27', merchant: 'We Chai', bank: 'IOB' },
  },
  {
    address: 'BV-IOBCHN-S',
    body: 'UPI AutoPay Alert: 139.00 will be deducted from your a/c XXXXX27 on 24-12-2026 towards NETFLIX for mandate UMN xyz. -IOB',
    expect: { status: 'upcoming', amount: 139, accountTail: '27' },
  },
  {
    address: 'JX-TMBANK-S',
    body: 'Minimum contracted Monthly Average Balance of Rs.1000 not maintained in your a/c XX1234. Charges of Rs.50 will be levied. -TMB',
    expect: { status: 'ignore' },
  },
  {
    address: 'AD-HDFCBK-S',
    body: 'Sent Rs.250.00 From HDFC Bank A/C *4321 To ZOMATO On 21/12/26 Ref 435678901234 Not You? Call 18002586161/SMS BLOCK UPI to 7308080808',
    expect: { status: 'txn', kind: 'debit', amount: 250, accountTail: '4321', merchant: 'Zomato', bank: 'HDFC Bank', mode: 'upi' },
  },
  {
    address: 'VM-SBIUPI-S',
    body: 'Dear UPI user A/C X9876 debited by 120.0 on date 22Dec26 trf to RAJU TEA STALL Refno 435512345678. If not u? call 1800111109. -SBI',
    expect: { status: 'txn', kind: 'debit', amount: 120, accountTail: '9876', merchant: 'Raju Tea Stall', bank: 'SBI' },
  },
  {
    address: 'AX-ICICIT-S',
    body: 'INR 1,499.00 spent using ICICI Bank Card XX5566 on 20-Dec-26 on AMAZON PAY. Avl Limit: INR 48,501.00. If not you, call 1800 2662.',
    expect: { status: 'txn', kind: 'debit', amount: 1499, accountTail: '5566', merchant: 'Amazon Pay', mode: 'card' },
  },
  {
    address: 'AD-AXISBK-S',
    body: '123456 is your OTP for txn of INR 500.00 at FLIPKART. Do not share it with anyone.',
    expect: { status: 'ignore' },
  },
  {
    address: '+919876543210',
    body: 'Hey bro send Rs 200 for dinner',
    expect: { status: 'ignore' },
  },
];

let failed = 0;
for (const c of cases) {
  const r = classifySms(c.address, c.body);
  const flat: Record<string, unknown> = { status: r.status, ...(r.status === 'txn' ? r.txn : r) };
  const bad = Object.entries(c.expect).filter(([k, v]) => flat[k] !== v);
  if (bad.length) {
    failed++;
    console.log('FAIL', c.body.slice(0, 60));
    for (const [k, v] of bad) console.log(`   ${k}: expected ${JSON.stringify(v)} got ${JSON.stringify(flat[k])}`);
  } else {
    console.log('ok  ', c.body.slice(0, 60));
  }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
