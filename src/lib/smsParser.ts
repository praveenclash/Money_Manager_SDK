/**
 * Bank / UPI SMS parser for Indian banks.
 *
 * Pure TypeScript with no imports, so it can be unit-tested with plain Node
 * (`node scripts/test-parser.ts`).
 *
 * classifySms() returns one of:
 *  - txn      → money really moved (debited / credited)
 *  - upcoming → a future debit alert (UPI AutoPay, "will be debited", "due on")
 *  - ignore   → OTP, promo, balance-rule notices, failed transactions, personal SMS
 */

export type PaymentMode = 'upi' | 'card' | 'netbanking' | 'cash' | 'other';

export type ParsedTxn = {
  kind: 'debit' | 'credit';
  amount: number;
  accountTail?: string;
  merchant?: string;
  balance?: number;
  ref?: string;
  mode: PaymentMode;
  bank?: string;
  /** Date written inside the SMS body (ms), if any. */
  bodyDate?: number;
};

export type SmsClassification =
  | { status: 'txn'; txn: ParsedTxn }
  | {
      status: 'upcoming';
      amount: number;
      merchant?: string;
      accountTail?: string;
      bank?: string;
      dueDate?: number;
    }
  | { status: 'ignore'; reason: string };

/* ------------------------------------------------------------------ */
/* Sender → bank                                                        */
/* ------------------------------------------------------------------ */

const BANK_CODES: [RegExp, string][] = [
  [/IOB/, 'IOB'],
  [/TMB/, 'TMB'],
  [/HDFC/, 'HDFC Bank'],
  [/ICICI/, 'ICICI Bank'],
  [/SBI|SBIN|CBSSBI|ATMSBI/, 'SBI'],
  [/AXIS/, 'Axis Bank'],
  [/KOTAK|KOTAKB/, 'Kotak'],
  [/CANBNK|CANARA/, 'Canara Bank'],
  [/INDBNK|INDIAN/, 'Indian Bank'],
  [/PNB/, 'PNB'],
  [/BOI|BOIIND/, 'Bank of India'],
  [/BOB|BARODA/, 'Bank of Baroda'],
  [/UNION|UBOI/, 'Union Bank'],
  [/YES/, 'Yes Bank'],
  [/IDFC/, 'IDFC First'],
  [/IDBI/, 'IDBI Bank'],
  [/FED/, 'Federal Bank'],
  [/CUB/, 'City Union Bank'],
  [/KVB/, 'Karur Vysya Bank'],
  [/AUBANK|AUSFB/, 'AU Bank'],
  [/PAYTM/, 'Paytm'],
  [/AIRBNK|AIRTEL/, 'Airtel Payments'],
  [/JUPITER|JUPITR/, 'Jupiter'],
  [/SLICE/, 'Slice'],
  [/FI(MONY|BNK)/, 'Fi'],
  [/INDUS/, 'IndusInd'],
  [/RBL/, 'RBL Bank'],
  [/AMEX/, 'Amex'],
  [/SCB|STANCH/, 'Standard Chartered'],
];

/** "JK-IOBCHN-S" → "IOBCHN". Returns undefined for phone numbers. */
export function senderCode(address: string): string | undefined {
  const a = (address || '').trim().toUpperCase();
  if (!a || /^\+?\d[\d\s-]{6,}$/.test(a)) return undefined;
  const parts = a.split('-').filter(Boolean);
  if (parts.length >= 2) {
    // XX-CODE or XX-CODE-S (S/T/P/G = service / transactional / promo / govt)
    return parts[1];
  }
  return parts[0];
}

export function isPhoneNumberSender(address: string): boolean {
  return /^\+?\d[\d\s-]{6,}$/.test((address || '').trim());
}

/** Header suffix "-P" means promotional in India's DLT system. */
export function isPromoSender(address: string): boolean {
  return /-P$/i.test((address || '').trim());
}

export function bankFromSms(address: string, body: string): string | undefined {
  const code = senderCode(address) ?? '';
  for (const [re, name] of BANK_CODES) if (re.test(code)) return name;
  // Some banks sign the body: "... 21:31:56.IOB."
  const sig = body.match(/\.\s*-?\s*([A-Z]{2,6})\.?\s*$/);
  if (sig) for (const [re, name] of BANK_CODES) if (re.test(sig[1])) return name;
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                              */
/* ------------------------------------------------------------------ */

const num = (s: string) => parseFloat(s.replace(/,/g, ''));

const CUR = String.raw`(?:rs\.?|inr|₹)`;
const AMT = String.raw`(\d[\d,]*(?:\.\d{1,2})?)`;

/** Words that, right before an amount, mean "this is a balance / limit, not the txn". */
const NOT_TXN_AMOUNT_BEFORE = /(bal|balance|avl|available|limit|clr|lmt|total due|min(imum)? due)[\s.:a-z]*$/i;

function findAmounts(body: string): { value: number; index: number }[] {
  const out: { value: number; index: number }[] = [];
  const re = new RegExp(`${CUR}\\s*${AMT}`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const before = body.slice(Math.max(0, m.index - 18), m.index);
    if (NOT_TXN_AMOUNT_BEFORE.test(before)) continue;
    const v = num(m[1]);
    if (v > 0) out.push({ value: v, index: m.index });
  }
  return out;
}

function findTxnAmount(body: string): number | undefined {
  const withCurrency = findAmounts(body);
  if (withCurrency.length) return withCurrency[0].value;
  // SBI style: "debited by 20.0", IOB AutoPay: "Alert: 139.00 will be"
  const verb = body.match(
    new RegExp(`(?:debited|credited|deducted|spent|paid|sent|received|withdrawn|transferred)\\s+(?:by|with|for|of)?\\s*${CUR}?\\s*${AMT}`, 'i'),
  );
  if (verb) return num(verb[1]);
  const bare = body.match(/(?:alert|amount|amt)[:\s]+(?:rs\.?|inr|₹)?\s*(\d[\d,]*\.\d{1,2})/i);
  if (bare) return num(bare[1]);
  return undefined;
}

function findAccountTail(body: string): string | undefined {
  const masked = body.match(/(?:a\/?c|acct|account|card|sb|ca|od)[\s\-:.no]*?(?:[x*]+|\.{2,})\s*-?(\d{2,6})/i);
  if (masked) return masked[1];
  const anyMasked = body.match(/[x*]{2,}(\d{2,6})\b/i);
  if (anyMasked) return anyMasked[1];
  const ending = body.match(/ending\s*(?:with|in)?\s*(\d{4})/i);
  if (ending) return ending[1];
  return undefined;
}

function findBalance(body: string): number | undefined {
  const m = body.match(
    /(?:avl\.?\s*bal(?:ance)?|available\s+bal(?:ance)?|ac\s*bal|a\/c\s*bal|acbal|bal(?:ance)?)\s*(?:is|:|-|of)?\s*(?:rs\.?|inr|₹)?\s*(-?\d[\d,]*(?:\.\d{1,2})?)/i,
  );
  return m ? num(m[1]) : undefined;
}

function findRef(body: string): string | undefined {
  const neft = body.match(/(?:NEFT|IMPS|RTGS)[-\/][A-Z]{4}[-\/]?([A-Z0-9]{8,})/i);
  if (neft) return neft[1];
  const m = body.match(/(?:ref(?:erence)?|utr|rrn|txn\s*id|upi\s*ref)\.?\s*(?:no\.?|num(?:ber)?|id)?\s*[:\-.]?\s*([A-Z0-9]{6,})/i);
  return m ? m[1] : undefined;
}

const MERCHANT_STOP = String.raw`(?=\s+(?:on|ref|refno|via|for|upi|avl|bal|from|using|thru|through|at|info|dt|date|not|if|txn|imps|neft)\b|\s*[.,;(\[]|\s+rs\.?|\s+inr|$)`;

function cleanMerchant(s: string | undefined): string | undefined {
  if (!s) return undefined;
  let m = s
    .replace(/\s+/g, ' ')
    .replace(/[-_/]+$/g, '')
    .replace(/^[-_/\s]+/g, '')
    .trim();
  // drop company suffixes that banks truncate
  m = m.replace(/\b(pvt|private|ltd|limited|lim|llp|inc)\b\.?/gi, '').trim();
  if (!m || m.length < 2 || /^\d+$/.test(m)) return undefined;
  // a currency word is never the payee ("credited by Rs.500")
  if (/^(rs|inr|rupees?)$/i.test(m)) return undefined;
  // VPA → readable name: "swiggy.upi@axisbank" → "swiggy"
  if (m.includes('@')) m = m.split('@')[0].replace(/[._-]?(upi|pay|payu|razorpay)$/i, '').replace(/[._]/g, ' ');
  return m
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .slice(0, 40);
}

function findMerchant(body: string, kind: 'debit' | 'credit'): string | undefined {
  // IOB / many PSU banks: [NEFT-UTIB-AXISCN1575357793-SWIGGY LIM-/CUST/ ...]
  const neft = body.match(/(?:NEFT|IMPS|RTGS)[-\/][A-Z]{4}[-\/][A-Z0-9]+[-\/]([^-\/\]]+)/i);
  if (neft) return cleanMerchant(neft[1]);
  // IOB: "debited for payee We chai for Rs. 20.00"
  const payee = body.match(new RegExp(`payee\\s+(.+?)${MERCHANT_STOP}`, 'i'));
  if (payee) return cleanMerchant(payee[1]);
  // UPI/P2M/123456789/MERCHANT NAME/...
  const upiPath = body.match(/UPI\/(?:P2[AM]\/|DR\/|CR\/)?\d+\/([^\/]+)/i);
  if (upiPath) return cleanMerchant(upiPath[1]);
  // SBI: "trf to NAME Refno"
  const trf = body.match(new RegExp(`trf\\s+to\\s+(.+?)${MERCHANT_STOP}`, 'i'));
  if (trf) return cleanMerchant(trf[1]);
  // IOB UPI credit: "from SASI KUMAR-romansasi001-1@okicici(UPI Ref…": the name written before the UPI id
  const named = body.match(/(?:\bfrom|\bto)\s+([A-Za-z][A-Za-z .']{1,40}?)\s*-\s*[A-Za-z0-9._-]+@[A-Za-z]+/i);
  if (named) return cleanMerchant(named[1]);
  if (kind === 'debit') {
    const vpa = body.match(/(?:to|vpa)\s+([a-z0-9._-]+@[a-z]+)/i);
    if (vpa) return cleanMerchant(vpa[1]);
    const at = body.match(new RegExp(`(?:\\bat|\\bto|towards|\\bin)\\s+([A-Za-z0-9][A-Za-z0-9 &.'*_-]{1,40}?)${MERCHANT_STOP}`, 'i'));
    if (at && !/^(a\/?c|account|your|xx)/i.test(at[1])) return cleanMerchant(at[1]);
    // Cards: "spent ... on 20-Dec-26 on AMAZON PAY."
    const onRe = new RegExp(`\\bon\\s+(?!date\\b)([A-Za-z][A-Za-z0-9 &.'*_-]{1,40}?)${MERCHANT_STOP}`, 'gi');
    let on: RegExpExecArray | null;
    while ((on = onRe.exec(body))) {
      if (!/^(a\/?c|account|your|xx|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(on[1])) return cleanMerchant(on[1]);
    }
  } else {
    const vpa = body.match(/(?:from|by|vpa)\s+([a-z0-9._-]+@[a-z]+)/i);
    if (vpa) return cleanMerchant(vpa[1]);
    // IOB: "credited by Rs.1,111.00 … by UPI ref no … from RAVI": skip the amount / channel words, take the name
    const fromRe = new RegExp(`(?:\\bfrom|\\bby)\\s+([A-Za-z][A-Za-z0-9 &.'_-]{1,40}?)${MERCHANT_STOP}`, 'gi');
    let from: RegExpExecArray | null;
    while ((from = fromRe.exec(body))) {
      if (!/^(a\/?c|account|your|xx|neft|imps|upi|rs|inr|rupees?)\b/i.test(from[1])) return cleanMerchant(from[1]);
    }
  }
  return undefined;
}

function findMode(body: string): PaymentMode {
  if (/\bupi\b|vpa|@[a-z]+\b|autopay/i.test(body)) return 'upi';
  if (/\b(neft|imps|rtgs|net\s*banking|netbanking|mb\b|mobile banking)/i.test(body)) return 'netbanking';
  if (/\batm\b|cash\s*withdraw/i.test(body)) return 'cash';
  if (/\bcard\b|\bpos\b|swipe|debit card|credit card/i.test(body)) return 'card';
  return 'other';
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** Reads dates like 22-12-2026 21:31:56, 2026-12-21, 22Dec26, 22-Dec-2026, 22/12/26. */
export function findBodyDate(body: string): number | undefined {
  const fullYear = (y: string) => (y.length === 2 ? 2000 + parseInt(y, 10) : parseInt(y, 10));
  const time = (h?: string, mi?: string, s?: string) => [h ? parseInt(h, 10) : 12, mi ? parseInt(mi, 10) : 0, s ? parseInt(s, 10) : 0] as const;

  let m = body.match(/\b(\d{4})-(\d{2})-(\d{2})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const [h, mi, s] = time(m[4], m[5], m[6]);
    return new Date(+m[1], +m[2] - 1, +m[3], h, mi, s).getTime();
  }
  m = body.match(/\b(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4}|\d{2})\b(?:[ ,]+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const [h, mi, s] = time(m[4], m[5], m[6]);
    const d = new Date(fullYear(m[3]), +m[2] - 1, +m[1], h, mi, s);
    if (!isNaN(d.getTime()) && +m[2] <= 12) return d.getTime();
  }
  m = body.match(/\b(\d{1,2})[-\s]?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[-\s,]?(\d{4}|\d{2})\b/i);
  if (m) {
    const d = new Date(fullYear(m[3]), MONTHS[m[2].toLowerCase()], +m[1], 12, 0, 0);
    if (!isNaN(d.getTime())) return d.getTime();
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Classification                                                       */
/* ------------------------------------------------------------------ */

const IGNORE_RULES: [RegExp, string][] = [
  [/\b(otp|one[\s-]?time[\s-]?password|verification code)\b.*\b(is|for)\b|\bis your otp\b/i, 'otp'],
  [/\b(failed|declined|unsuccessful|could not be processed|has been rejected)\b/i, 'failed'],
  [/\b(pre-?approved|apply now|click here to apply|get up to|upto \d+% off|flat \d+% off|win |congratulations|offer valid|loan of)\b/i, 'promo'],
  [/\b(monthly average balance|minimum (?:contracted )?(?:monthly )?(?:average )?balance|\bmab\b)/i, 'balance-rule'],
  [/\b(requested money|has requested|collect request|payment request)\b/i, 'collect-request'],
];

const UPCOMING_RE = /\b(will be (?:debited|deducted|charged|auto[- ]?debited)|autopay alert|is due on|due date|payment due|scheduled for|mandate.*(?:will|scheduled)|upcoming)\b/i;

const DEBIT_RE = /\b(debited|debit(?:ed)? (?:for|by|with)|spent|withdrawn|withdrawal|paid|sent|deducted|purchase|transferred to|txn of|dr\.?)\b/i;
const CREDIT_RE = /\b(credited|received|deposited|refund(?:ed)?|cashback credited|cr\.?)\b/i;

/**
 * `trusted`: the user added this sender ID themselves, so promo ("-P") and
 * phone-number senders are read too (OTP / failed / promo text is still skipped).
 */
export function classifySms(address: string, body: string, opts: { trusted?: boolean } = {}): SmsClassification {
  const text = (body || '').replace(/\s+/g, ' ').trim();
  if (!text) return { status: 'ignore', reason: 'empty' };
  if (!opts.trusted && isPromoSender(address)) return { status: 'ignore', reason: 'promo-sender' };
  // Banks never send alerts from a personal 10-digit number: treat as spoof / chat.
  if (!opts.trusted && isPhoneNumberSender(address)) return { status: 'ignore', reason: 'personal-number' };

  for (const [re, reason] of IGNORE_RULES) if (re.test(text)) return { status: 'ignore', reason };

  const bank = bankFromSms(address, text);

  if (UPCOMING_RE.test(text)) {
    const amount = findTxnAmount(text);
    if (!amount) return { status: 'ignore', reason: 'upcoming-no-amount' };
    const payee = text.match(/(?:towards|for|to)\s+([A-Za-z][A-Za-z0-9 &.'_-]{1,30}?)(?=\s+(?:on|from|via|using|mandate|umn|ref)\b|\s*[.,]|$)/i);
    return {
      status: 'upcoming',
      amount,
      merchant: cleanMerchant(payee?.[1]),
      accountTail: findAccountTail(text),
      bank,
      dueDate: findBodyDate(text),
    };
  }

  const d = text.search(DEBIT_RE);
  const c = text.search(CREDIT_RE);
  if (d < 0 && c < 0) return { status: 'ignore', reason: 'no-txn-verb' };
  // Earliest verb wins: "Rs 500 debited from A/c X and credited to VPA" is a debit.
  const kind: 'debit' | 'credit' = d >= 0 && (c < 0 || d < c) ? 'debit' : 'credit';

  const amount = findTxnAmount(text);
  if (!amount) return { status: 'ignore', reason: 'no-amount' };

  return {
    status: 'txn',
    txn: {
      kind,
      amount,
      accountTail: findAccountTail(text),
      merchant: findMerchant(text, kind),
      balance: findBalance(text),
      ref: findRef(text),
      mode: findMode(text),
      bank,
      bodyDate: findBodyDate(text),
    },
  };
}
