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

  // ---- other banks (formats checked against ~400 public bank SMS samples, 26 Dec 2026) ----
  { address: 'JD-KOTAKB-S', body: 'Sent Rs.75.00 from Kotak Bank AC X4410 to teashop@ybl on 20-12-26.UPI Ref 600011112222. Not you, https://kotak.com/KBANKT/Fraud', expect: { status: 'txn', kind: 'debit', amount: 75, accountTail: '4410', bank: 'Kotak' } },
  { address: 'JD-KOTAKB-S', body: 'Cashback of Rs.25.00 has been sent to your Kotak Bank A/c x4410. Credited on 21-12-26. UPI Ref 600011113333', expect: { status: 'txn', kind: 'credit', amount: 25, accountTail: '4410' } },
  { address: 'AX-FEDBNK-S', body: 'Hi,Rs.2500credited in your A/c XX8812 on 21DEC2026 10:03:07 using cash deposit machine at FBL-MADURAI. Current Bal: Rs.3181.90 - Federal Bank', expect: { status: 'txn', kind: 'credit', amount: 2500, accountTail: '8812', balance: 3181.9, bank: 'Federal Bank' } },
  { address: 'VM-FEDBNK-S', body: 'Sample Mutual Fund has received Rs 500.00 from your A/c 8812 via NEFT on 21-Dec-2026 06:50:32. Ref no. FBBT261223158681 - Federal Bank', expect: { status: 'txn', kind: 'debit', amount: 500 } },
  { address: 'AD-FEDBNK', body: 'Hi, payment of INR 149.00 for Music via e-mandate ID: MU123ABC on Federal Bank Debit Card 8812 is processed successfully. - Federal Bank', expect: { status: 'txn', kind: 'debit', amount: 149, accountTail: '8812' } },
  { address: 'SIBSMS', body: 'UPI debit:Rs.240.00 A/c X5521, 21-12-26 16:25:29 RRN: 600526068910 Bal:Rs.8345.89 Block A/c? Call18004251809-South Indian Bank', expect: { status: 'txn', kind: 'debit', amount: 240, accountTail: '5521', balance: 8345.89 } },
  { address: 'VM-SIBSMS-S', body: 'UPI Credit:INR Rs.1500.00 in A/c X5521. Info: UPI/TGRB/600222333444/ Arun on 21-12-26 19:02:01.Final balance is Rs.9845.89 -South Indian Bank', expect: { status: 'txn', kind: 'credit', amount: 1500, accountTail: '5521' } },
  { address: 'VM-SIBSMS-S', body: 'A/c X5521 DEBIT:Rs.310.50 HOTEL SARAVANA Bal:Rs.9535.39 Block A/c? call 18004251809-South Indian Bank', expect: { status: 'txn', kind: 'debit', amount: 310.5, balance: 9535.39 } },
  { address: 'VM-DOPBNK-G', body: 'Account No. XXXXXXXX4471 CREDIT with amount Rs. 1200.00 on 02-12-2026. Balance: Rs.15000.00. [S76543210]', expect: { status: 'txn', kind: 'credit', amount: 1200, accountTail: '4471', balance: 15000 } },
  { address: 'JK-SCBANK-S', body: 'Dear Customer, there is an NEFT credit of INR 18,500.00 in your account 123xxxx4410 on 1/12/2026.Available Balance:INR 27,885.05 -StanChart', expect: { status: 'txn', kind: 'credit', amount: 18500, accountTail: '4410', balance: 27885.05 } },
  { address: 'VM-BOBTXN-S', body: 'Rs.450.00 transferred from A/c ...7781 to:Ravi Kumar. Total Bal:Rs.5000.00CR. Avlbl Amt:Rs.5000.00(10-12-2026 10:30:00) - Bank of Baroda', expect: { status: 'txn', kind: 'debit', amount: 450, accountTail: '7781', bank: 'Bank of Baroda' } },
  { address: 'VM-HDFCBK-S', body: 'Payment Successful! Rs. 1999.00 from A/c ****4321 to SAMPLEPAY via HDFC Bank NetBanking. Not you?Call 18002586161', expect: { status: 'txn', kind: 'debit', amount: 1999, accountTail: '4321' } },
  { address: 'VM-HDFCBK-S', body: 'Transaction Reversed!On HDFC Bank CREDIT Card xx7788 Amt: Rs.420.00 By SAMPLESTORE On 2026-12-21:05:20:26', expect: { status: 'txn', kind: 'credit', amount: 420, accountTail: '7788' } },
  { address: 'JM-HDFC-BK', body: 'A transaction of Rs. 1,250.50 was made using your HDFC Bank Pixel Play Credit Card at shop.pay@axis via UPI 600000000000 on 21/12/26 at 21:37.', expect: { status: 'txn', kind: 'debit', amount: 1250.5 } },
  { address: 'CP-OneCrd-S', body: "You've fueled up for Rs. 500.00 at Sample Fuels, Chennai on card ending XX7712. Check here: 1crd.in/OneCrd/txns -OneCard", expect: { status: 'txn', kind: 'debit', amount: 500, accountTail: '7712' } },
  { address: 'AD-SLCEIT-S', body: 'Your slice credit card transaction of RS. 899 on amazon.in is successful. If not you, call 08048329999 - slice', expect: { status: 'txn', kind: 'debit', amount: 899 } },
  { address: 'ATMSBI', body: 'Dear Customer, transaction number 5521 for Rs.230.00 by SBI Debit Card 5521 done at merchant on 21Dec26 at 21:38:26. Your updated available balance is Rs.4500.', expect: { status: 'txn', kind: 'debit', amount: 230 } },
  { address: 'SBICRD', body: 'Rs.90.00 𝗌𝗉𝖾𝗇𝗍 𝗈𝗇 𝗒𝗈𝗎𝗋 𝖲𝖡𝖨 𝖢𝗋𝖾𝖽𝗂𝗍 𝖢𝖺𝗋𝖽 𝖾𝗇𝖽𝗂𝗇𝗀 5667 at SAMPLECAFE on 21/12/26.', expect: { status: 'txn', kind: 'debit', amount: 90, accountTail: '5667' } },
  { address: 'VM-UCOBNK-S', body: 'Your UCO Bank A/c XX4471 has been Debited with Rs..50 by Transfer.Avl Bal in your A/c is Rs.1,992.54.', expect: { status: 'txn', kind: 'debit', amount: 0.5, accountTail: '4471' } },
  { address: 'VM-PNBSMS-S', body: 'Dear Customer, auto pay facility has been successfully activated on your Punjab National Bank Card XX4356 for Rs. 15000.00, from Sample Cloud. An initial amount of Rs. 2.00 has been debited from your account.', expect: { status: 'txn', kind: 'debit', amount: 2 } },
  { address: 'VK-PNBSMS-S', body: 'Ac XXXXXXXX00345521 Debited with Rs.1000.00, 20-12-2026 08:18:35. Aval Bal Rs.7000.00 CR. Helpline 18001800-PNB', expect: { status: 'txn', kind: 'debit', amount: 1000, accountTail: '5521', balance: 7000 } },
  { address: 'VA-CANBNK-S', body: 'An amount of INR 5,000.00 has been credited to XXXX6785 on 02/12/2026 towards NEFT by Sender SAMPLE TRADERS, IFSC UTIB0000004, Sender A/c XXXX9108, UTR UTIBR72026120200011461, Total Avail. Bal INR 25000.00- Canara Bank', expect: { status: 'txn', kind: 'credit', amount: 5000, accountTail: '6785', balance: 25000, merchant: 'Sample Traders' } },
  { address: 'JM-ICICIT-S', body: 'USD 12.50 spent using ICICI Bank Card XX7004 on 03-Dec-26 on SAMPLE APP. Avl Limit: INR 95,899.53.', expect: { status: 'txn', kind: 'debit', amount: 12.5, currency: 'USD', accountTail: '7004' } },
  { address: 'AX-ICICIT-S', body: 'Your account has been debited with Rs 199.00 towards Sample Music for AutoPay MERCHANTMANDATE. RRN 600723106963. Duplicate request not processed as bill already paid.', expect: { status: 'txn', kind: 'debit', amount: 199 } },
  // an AutoPay debit that also tells the next date is a real debit, not an alert
  { address: 'JK-IOBCHN-S', body: 'UPI AutoPay: Rs.139.00 has been debited from your a/c XXXXX27 towards NETFLIX. Next debit is scheduled for 24-01-2027 -IOB', expect: { status: 'txn', kind: 'debit', amount: 139, accountTail: '27' } },
  { address: 'AX-ICICIT-S', body: 'Your account will be debited with Rs 649.00 on 03-Jan-27 towards Sample Music for AutoPay MERCHANTMANDATE, RRN 421723106963-ICICI Bank.', expect: { status: 'upcoming', amount: 649 } },
  // not money in / out of your account
  { address: 'AD-ICICIT-S', body: 'Payment of Rs 5,266.00 has been received on your ICICI Bank Credit Card XX9006 through Bharat Bill Payment System on 06-DEC-26.', expect: { status: 'ignore', reason: 'card-bill-paid' } },
  { address: 'VA-PNBCCD-S', body: 'Thank you Rs.668.79/- has been received as payment towards your PNB credit card XX1234 via Online Payment. - PNB', expect: { status: 'ignore', reason: 'card-bill-paid' } },
  { address: 'JK-SLCBNK-T', body: 'Repayment of Rs.1,418 received for the slice credit card. The amount has been credited to your card account - slice', expect: { status: 'ignore', reason: 'card-bill-paid' } },
  { address: 'JD-PHONPE-S', body: "You've paid Rs.120.00 to SAMPLE SHOP via UPI from your bank account. Not you? Call us.", expect: { status: 'ignore', reason: 'app-copy' } },
  { address: 'VM-HDFCBK-S', body: 'Auto Pay HDFC Bank NACH Mandate : Rs. 50000.00 UMRN:HDFC7031703262015557 To:SampleClearing Freq ADHO received today for processing.', expect: { status: 'ignore', reason: 'mandate-setup' } },
  { address: 'BP-ICICIT-S', body: 'Auto debit of SAMPLEFIBER bill of Rs 799.00 for 100000000001 not processed as bill already paid via ICICI Bank on 01-Dec-26', expect: { status: 'ignore', reason: 'failed' } },
  { address: 'JD-ICICIT-S', body: 'ICICI BANK NEFT Transaction with reference number IN00000000000000 for Rs. 2050.00 has been credited to the beneficiary account on 01-12-2026 at 10:32:51', expect: { status: 'ignore', reason: 'beneficiary-copy' } },
  { address: 'AD-INDUSIND-S', body: 'Net interest INR 148.07 paid on your IndusInd Deposit No 300***123456 on 17/12/26. Call 18602677777 for assistance - IndusInd Bank', expect: { status: 'ignore', reason: 'deposit-interest' } },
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
