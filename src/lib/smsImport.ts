import { PermissionsAndroid, Platform } from 'react-native';
import { create } from 'zustand';
import type { SQLiteDatabase } from 'expo-sqlite';
import { SmsReader, type RawSms } from '@modules/sms-reader';
import { bankFromSms, classifySms, isPhoneNumberSender, isPromoSender, senderCode, type ParsedTxn } from './smsParser';
import { findSenderRule, isBlockedSender, senderKey } from './senders';
import { guessCategory } from './categorize';
import { hashString } from './format';
import {
  findAccountByTail,
  insertSms,
  listCategories,
  listRecurring,
  saveAccount,
  saveTxn,
  setSmsStatus,
  smsExists,
  updateAccountSmsBalance,
  findSmsMatches,
  findSmsTwins,
  linkSmsToTxn,
  openLendings,
  receiveLendingTxn,
  applySmsRepayments,
  findLendRowForSms,
  findTransferForSms,
  linkLendRowToSms,
  type AutoRepayment,
  smsEntriesToTransfer,
  type TxnInput,
} from '@/db/repo';
import { personIn, pickLending } from './lendMatch';
import { syncLendReminder } from './notify';
import { markRecurringPaid } from './recurring';
import type { SmsMessage, Transaction } from '@/db/types';
import { getSettings, type Settings, type SmsSenderRule } from '@/store/settings';
import { bumpData } from '@/store/dataVersion';

export { findSenderRule, isBlockedSender, senderKey };

/** What we store in sms_messages.parsed for a transaction SMS. */
export type SmsDraft = TxnInput & {
  bank?: string;
  accountTail?: string;
  balance?: number;
  /** Linked to an entry the user had already added (no new transaction). */
  matched?: boolean;
  /** Several entries could be this SMS: the user picks one in Review. */
  dupOf?: string[];
  /** A friend paying back this money reminder (not added as income). */
  lendingId?: string;
  /** Spent in another currency: amount is in it, the user changes it to rupees. */
  currency?: string;
};

export type UpcomingInfo = {
  amount: number;
  merchant?: string;
  accountTail?: string;
  bank?: string;
  dueDate?: number;
};

export type ImportResult = {
  scanned: number;
  added: number;
  pending: number;
  upcoming: number;
  ignored: number;
  duplicates: number;
  /** SMS linked to an entry the user had already added. */
  matched: number;
  /** id: the entry, so a notification can open it. */
  /** via: a transfer that is a card bill payment / money moved between your own accounts. */
  addedTxns: { id?: string; amount: number; type: string; merchant?: string; via?: 'card' | 'own' }[];
  matchedTxns: { id?: string; amount: number; type: string; merchant?: string }[];
  /** Credits counted as money back for a money reminder. */
  repaid: number;
  repaidTxns: { id?: string; lendingId: string; amount: number; person: string; left: number }[];
};

export const emptyResult = (): ImportResult => ({
  scanned: 0,
  added: 0,
  pending: 0,
  upcoming: 0,
  ignored: 0,
  duplicates: 0,
  matched: 0,
  addedTxns: [],
  matchedTxns: [],
  repaid: 0,
  repaidTxns: [],
});

export const smsHash = (address: string, body: string) => hashString(`${senderCode(address) ?? address}|${body.replace(/\s+/g, ' ').trim()}`);

/* ------------------------------------------------------------------ */
/* Sender IDs (user list + blocked)                                     */
/* ------------------------------------------------------------------ */

export type SenderDecision = { allowed: true; rule?: SmsSenderRule } | { allowed: false; reason: 'blocked-sender' | 'not-in-my-senders' };

/** Should SMS from this sender be read at all (before looking at the text)? */
export function senderDecision(address: string, s: Pick<Settings, 'smsSenderMode' | 'smsSenders' | 'smsBlocked'> = getSettings()): SenderDecision {
  if (isBlockedSender(address, s.smsBlocked)) return { allowed: false, reason: 'blocked-sender' };
  const rule = findSenderRule(address, s.smsSenders);
  if (s.smsSenderMode === 'only' && !rule) return { allowed: false, reason: 'not-in-my-senders' };
  return { allowed: true, rule };
}

export const SKIP_REASON_TEXT: Record<string, string> = {
  'blocked-sender': 'Sender is in your blocked list',
  'not-in-my-senders': 'Sender is not in your sender ID list',
  'promo-sender': 'Promotional sender (-P)',
  'personal-number': 'Sent from a phone number (add it as a sender ID to read it)',
  otp: 'OTP message',
  failed: 'Failed / declined transaction',
  promo: 'Offer / advertisement',
  'balance-rule': 'Balance rule notice',
  'collect-request': 'Payment request (no money moved)',
  'no-amount': 'No amount found',
  'no-txn-verb': 'Not a debit or credit',
  'upcoming-no-amount': 'Reminder without an amount',
  empty: 'Empty message',
};
export const skipReasonText = (r: string) => SKIP_REASON_TEXT[r] ?? r;

/** A credit card SMS (its own limit, paid by a bill), not a debit card that takes money from a bank account. */
const isCreditCardSms = (t: ParsedTxn, body: string) => {
  if (CARD_PAY_RE.test(body)) return false; // a bank debit that pays a card bill
  if (/\bavl\.?\s*(?:credit\s*)?(?:limit|lmt)\b|\bavailable\s*(?:credit\s*)?limit\b|\bavbl\s*limit\b|\bcredit\s*card\b/i.test(body)) return true;
  return t.mode === 'card' && !/\bdebit\s*card\b|\bavl\.?\s*bal|\bbalance\b/i.test(body);
};

async function resolveAccount(db: SQLiteDatabase, t: ParsedTxn, autoCreate: boolean, fallbackId: string | null = null, body = ''): Promise<string | null> {
  if (!t.accountTail) return fallbackId;
  const found = await findAccountByTail(db, t.accountTail);
  if (found) return found.id;
  if (fallbackId) return fallbackId;
  if (!autoCreate) return null;
  const isCard = isCreditCardSms(t, body);
  return saveAccount(db, {
    name: `${t.bank ?? (isCard ? 'Card' : 'Bank')} ••${t.accountTail}`,
    type: isCard ? 'card' : 'bank',
    last4: t.accountTail,
    bank: t.bank ?? null,
    opening_balance: 0,
    color: isCard ? '#7C3AED' : '#2563EB',
    icon: isCard ? 'credit-card-outline' : 'bank',
  });
}

/**
 * Classifies and stores a batch of SMS. Safe to call many times with the same
 * messages: each SMS is keyed by a hash of sender + body.
 */
export async function processSmsBatch(db: SQLiteDatabase, list: RawSms[], opts: { autoImport?: boolean } = {}): Promise<ImportResult> {
  const settings = getSettings();
  const autoImport = settings.smsAutoImport;
  const res = emptyResult();
  const categories = await listCategories(db);

  // oldest first, so balances end on the latest value
  const sorted = [...list].sort((a, b) => a.date - b.date);

  for (const sms of sorted) {
    res.scanned++;
    try {
      const id = smsHash(sms.address, sms.body);
      if (await smsExists(db, id)) {
        res.duplicates++;
        continue;
      }
      const decision = senderDecision(sms.address, settings);
      if (!decision.allowed) {
        res.ignored++;
        continue;
      }
      const rule = decision.rule;
      const c = classifySms(sms.address, sms.body, { trusted: !!rule });

      if (c.status === 'ignore') {
        res.ignored++;
        continue; // not stored: keeps personal SMS off the device DB
      }

      if (c.status === 'upcoming') {
        const info: UpcomingInfo = { amount: c.amount, merchant: c.merchant, accountTail: c.accountTail, bank: rule?.label || c.bank, dueDate: c.dueDate };
        await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: sms.date || Date.now(), status: 'upcoming', parsed: JSON.stringify(info), txn_id: null });
        res.upcoming++;
        continue;
      }

      const t = rule?.label ? { ...c.txn, bank: rule.label } : c.txn;
      const type = t.kind === 'debit' ? 'expense' : 'income';
      const accountId = await resolveAccount(db, t, settings.smsAutoCreateAccounts, rule?.accountId ?? null, sms.body);
      // a spend in USD / EUR…: the rupee amount is not in the SMS, so the user fills it in Review
      const autoAdd = !t.currency && (opts.autoImport ?? (rule?.mode === 'auto' ? true : rule?.mode === 'review' ? false : autoImport));
      const when = sms.date || t.bodyDate || Date.now();
      // A balance belongs to the account the SMS names (its last digits). An SMS with no / unknown digits
      // that went to a sender's default account must not set that account's balance.
      if (accountId && t.balance != null && t.accountTail && (await findAccountByTail(db, t.accountTail))?.id === accountId) {
        await updateAccountSmsBalance(db, accountId, t.balance, when, id);
      }

      const draft: SmsDraft = {
        type,
        amount: t.amount,
        account_id: accountId,
        category_id: await guessCategory(db, categories, type, t.merchant, sms.body),
        date: when,
        merchant: t.merchant ?? null,
        payment_mode: t.mode,
        note: t.currency ? `${t.currency} ${t.amount} · change to the ₹ amount` : t.bank ? `${t.bank} SMS` : 'Bank SMS',
        source: 'sms',
        sms_hash: id,
        bank: t.bank,
        accountTail: t.accountTail,
        balance: t.balance,
        ...(t.currency ? { currency: t.currency } : {}),
      };
      // Card bill paid from a bank account: the money moves bank → card (the card's own spends are the expenses),
      // so the card's balance comes back to 0 and reports do not count the bill and its spends twice.
      const cardTo = type === 'expense' && accountId ? await cardPaymentTarget(db, sms.body, accountId) : null;
      if (cardTo) {
        draft.type = 'transfer';
        draft.to_account_id = cardTo;
        draft.category_id = null;
        draft.merchant = draft.merchant ?? 'Credit card bill';
      }
      const kind = draft.type;

      // Already added by hand? Link the SMS to that entry instead of adding it twice.
      const matches = await findSmsMatches(db, { type: kind, amount: t.amount, date: when, account_id: accountId });
      if (matches.length === 1) {
        const m = matches[0];
        await linkSmsToTxn(db, m.id, id, { account_id: accountId, merchant: t.merchant, category_id: draft.category_id, payment_mode: t.mode });
        await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'imported', parsed: JSON.stringify({ ...draft, matched: true }), txn_id: m.id });
        if (type === 'expense') {
          await resolveUpcoming(db, { amount: t.amount, date: when, accountTail: t.accountTail }, m.id);
          // a bill's own "Mark paid" / auto-added entry is not a second payment of it
          if (m.source !== 'recurring') await payBillFromSms(db, { amount: t.amount, date: when, text: `${t.merchant ?? ''} ${sms.body}` }, m.id);
        }
        res.matched++;
        res.matchedTxns.push({ id: m.id, amount: t.amount, type, merchant: m.merchant ?? t.merchant });
        continue;
      }
      if (matches.length > 1) {
        // can't tell which one: ask in Review
        draft.dupOf = matches.map((x) => x.id);
      }
      // A money reminder typed by hand on another account (e.g. Cash) for this UPI payment / money back: the SMS
      // names the person, so it is that entry. It moves to the bank account instead of the money counting twice.
      if (!matches.length && kind !== 'transfer') {
        const lendRow = await findLendRowForSms(db, { type, amount: t.amount, date: when, text: `${t.merchant ?? ''} ${sms.body}` });
        if (lendRow) {
          await linkLendRowToSms(db, lendRow, id, accountId);
          await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'imported', parsed: JSON.stringify({ ...draft, matched: true }), txn_id: lendRow.id });
          res.matched++;
          res.matchedTxns.push({ id: lendRow.id, amount: t.amount, type, merchant: lendRow.merchant ?? t.merchant });
          continue;
        }
        // A transfer between your own accounts typed by hand: this is its debit (from) or credit (to) SMS.
        const tr = accountId ? await findTransferForSms(db, { type, amount: t.amount, date: when, account_id: accountId }) : null;
        if (tr) {
          if (type === 'expense') await linkSmsToTxn(db, tr.id, id);
          await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'imported', parsed: JSON.stringify({ ...draft, matched: true }), txn_id: tr.id });
          res.matched++;
          res.matchedTxns.push({ id: tr.id, amount: t.amount, type: 'transfer', merchant: tr.merchant ?? t.merchant });
          continue;
        }
      }

      // A friend paying back a money reminder (name in the SMS, not more than is due): count it there, not as income.
      if (type === 'income' && autoAdd && !draft.dupOf) {
        const lend = pickLending(await openLendings(db), { amount: t.amount, date: when, text: `${t.merchant ?? ''} ${sms.body}` });
        if (lend) {
          const { left, txnId } = await receiveLendingTxn(db, lend.id, t.amount, accountId, when, { smsHash: id, source: 'sms' });
          await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'imported', parsed: JSON.stringify({ ...draft, lendingId: lend.id }), txn_id: txnId });
          await syncLendReminder(db, lend.id).catch(() => {});
          res.repaid++;
          res.repaidTxns.push({ id: txnId ?? undefined, lendingId: lend.id, amount: t.amount, person: lend.person, left });
          continue;
        }
      }

      if (autoAdd && !draft.dupOf) {
        const txnId = await saveTxn(db, draft, { silent: true });
        await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'imported', parsed: JSON.stringify(draft), txn_id: txnId });
        // the "will be debited" alert for this money is done: off Home / the Upcoming tab
        if (kind === 'expense') {
          await resolveUpcoming(db, { amount: t.amount, date: when, accountTail: t.accountTail }, txnId);
          await payBillFromSms(db, { amount: t.amount, date: when, text: `${t.merchant ?? ''} ${sms.body}` }, txnId);
        }
        // the other side of a move between your own accounts (its SMS already read): one transfer, not spend + income
        const merged = kind === 'expense' || kind === 'income' ? await mergeSelfTransfer(db, txnId) : null;
        if (merged) {
          // the pair is one entry: if its other side was added in this run, that line now is the transfer
          const moved = { id: merged.id, amount: t.amount, type: 'transfer', merchant: t.merchant, via: 'own' as const };
          const prior = res.addedTxns.findIndex((x) => x.id === merged.removed || x.id === merged.id);
          if (prior >= 0) res.addedTxns[prior] = moved;
          else {
            res.added++;
            res.addedTxns.push(moved);
          }
          continue;
        }
        res.added++;
        res.addedTxns.push({ id: txnId, amount: t.amount, type: kind, merchant: t.merchant, ...(cardTo ? { via: 'card' as const } : {}) });
      } else {
        await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'pending', parsed: JSON.stringify(draft), txn_id: null });
        res.pending++;
      }
    } catch (e) {
      console.warn('SMS import failed', e);
    }
  }
  // credits read before their money reminder was made (e.g. both SMS in one sync): count them there now
  try {
    const later = await applyBankRepayments(db);
    res.repaid += later.length;
    res.repaidTxns.push(...later);
  } catch (e) {
    console.warn('Money back check failed', e);
  }
  if (res.added || res.pending || res.upcoming || res.matched || res.repaid) bumpData();
  return res;
}

/**
 * Bank-SMS incomes that are a friend paying back an open money reminder (the credit came in before the reminder
 * was made): moved onto the reminder, its notification updated. Runs after every SMS sync and when a reminder is saved.
 */
export async function applyBankRepayments(db: SQLiteDatabase): Promise<AutoRepayment[]> {
  const done = await applySmsRepayments(db, getSettings().lendSkipped);
  for (const id of new Set(done.map((d) => d.lendingId))) await syncLendReminder(db, id).catch(() => {});
  return done;
}

/** Accept a pending SMS from the review queue (optionally edited). */
/**
 * Accept a pending SMS from the review queue (optionally edited).
 * If the user has meanwhile added the same spend by hand (one clear match), the SMS
 * is linked to that entry instead. `addNew` skips that check ("Add as new").
 */
export async function acceptPendingSms(
  db: SQLiteDatabase,
  msg: SmsMessage,
  override: Partial<SmsDraft> = {},
  opts: { addNew?: boolean } = {},
): Promise<{ id: string; linked: boolean; repaid?: AutoRepayment }> {
  const { matched: _m, dupOf: _d, currency: _c, ...draft } = { ...(JSON.parse(msg.parsed ?? '{}') as SmsDraft), ...override };
  const text = `${draft.merchant ?? ''} ${msg.body}`;
  // the same follow-ups as an SMS added on its own: its auto-debit alert, the bill / EMI it pays
  const paidOut = async (txnId: string, bySelf = true) => {
    if (draft.type !== 'expense') return;
    await resolveUpcoming(db, { amount: draft.amount, date: draft.date, accountTail: draft.accountTail }, txnId);
    if (bySelf) await payBillFromSms(db, { amount: draft.amount, date: draft.date, text }, txnId);
  };
  if (!opts.addNew) {
    const matches = await findSmsMatches(db, { type: draft.type, amount: draft.amount, date: draft.date, account_id: draft.account_id });
    if (matches.length === 1) {
      const id = await linkPendingSms(db, msg, matches[0].id);
      await paidOut(id, matches[0].source !== 'recurring');
      return { id, linked: true };
    }
    if (!matches.length) {
      const lendRow = await findLendRowForSms(db, { type: draft.type, amount: draft.amount, date: draft.date, text: `${draft.merchant ?? ''} ${msg.body}` });
      if (lendRow) {
        await linkLendRowToSms(db, lendRow, msg.id, draft.account_id ?? null);
        await setSmsStatus(db, msg.id, 'imported', lendRow.id);
        return { id: lendRow.id, linked: true };
      }
    }
  }
  // a friend paying back a money reminder: counted there, as a new credit SMS would be
  if (draft.type === 'income' && draft.account_id) {
    const lend = pickLending(await openLendings(db), { amount: draft.amount, date: draft.date, text: `${draft.merchant ?? ''} ${msg.body}` });
    if (lend) {
      const { left, txnId } = await receiveLendingTxn(db, lend.id, draft.amount, draft.account_id, draft.date, { smsHash: msg.id, source: 'sms' });
      if (txnId) {
        await setSmsStatus(db, msg.id, 'imported', txnId);
        await syncLendReminder(db, lend.id).catch(() => {});
        return { id: txnId, linked: false, repaid: { id: txnId, lendingId: lend.id, amount: draft.amount, person: lend.person, left } };
      }
    }
  }
  const txnId = await saveTxn(db, { ...draft, source: 'sms', sms_hash: msg.id });
  await setSmsStatus(db, msg.id, 'imported', txnId);
  await paidOut(txnId);
  // the other side of a move between your own accounts already added: one transfer
  if (draft.type === 'expense' || draft.type === 'income') {
    const merged = await mergeSelfTransfer(db, txnId);
    if (merged) return { id: merged.id, linked: false };
  }
  return { id: txnId, linked: false };
}

/** Review → "Same as this entry": link the SMS to an existing transaction. */
export async function linkPendingSms(db: SQLiteDatabase, msg: SmsMessage, txnId: string): Promise<string> {
  const d = JSON.parse(msg.parsed ?? '{}') as SmsDraft;
  const ok = await linkSmsToTxn(db, txnId, msg.id, { account_id: d.account_id, merchant: d.merchant, category_id: d.category_id, payment_mode: d.payment_mode });
  if (!ok) throw new Error('That entry is already linked to another SMS');
  const { dupOf: _d, ...rest } = d;
  await db.runAsync('UPDATE sms_messages SET parsed = ? WHERE id = ?', [JSON.stringify({ ...rest, matched: true }), msg.id]);
  await setSmsStatus(db, msg.id, 'imported', txnId);
  return txnId;
}

/** "Add all" in Review. SMS that may duplicate an entry are left for the user to choose. */
export async function acceptAllPending(db: SQLiteDatabase, list: SmsMessage[]) {
  let added = 0;
  let linked = 0;
  let skipped = 0;
  let repaid = 0;
  for (const m of list) {
    try {
      const d = JSON.parse(m.parsed ?? '{}') as SmsDraft;
      // possible duplicates, and USD / EUR spends that need the rupee amount, are left for the user
      if (d.dupOf?.length || d.currency) {
        skipped++;
        continue;
      }
      const r = await acceptPendingSms(db, m);
      if (r.linked) linked++;
      else if (r.repaid) repaid++;
      else added++;
    } catch (e) {
      console.warn(e);
    }
  }
  return { added, linked, skipped, repaid };
}

/* ------------------------------------------------------------------ */
/* Upcoming auto-debit alerts ("will be debited on …")                  */
/* ------------------------------------------------------------------ */

const DAY = 864e5;

/** A bank debit that pays a credit card bill ("towards ICICI Credit Card XX5566 payment", CRED). */
const CARD_PAY_RE = /\bcredit\s*card\b[^.]{0,40}\b(?:payment|bill|dues?)\b|\b(?:payment|bill|dues?)\b[^.]{0,30}\bcredit\s*card\b|\bcc\s*(?:payment|bill)\b|\bcred\s*club\b/i;

/**
 * The card account a bank debit pays, if it is a card bill payment: the card whose last digits are in the SMS,
 * else the only card account. Null when the money did not leave a bank / wallet, or no card account is tracked.
 */
export async function cardPaymentTarget(db: SQLiteDatabase, body: string, fromAccountId: string): Promise<string | null> {
  if (!CARD_PAY_RE.test(body)) return null;
  const accs = await db.getAllAsync<{ id: string; type: string; last4: string | null }>('SELECT id, type, last4 FROM accounts WHERE archived = 0');
  const from = accs.find((a) => a.id === fromAccountId);
  if (!from || from.type === 'card') return null;
  const cards = accs.filter((a) => a.type === 'card');
  if (!cards.length) return null;
  const digits = [...body.matchAll(/card[^0-9]{0,24}?(\d{4,})\b/gi)].map((m) => m[1].slice(-4));
  const hit = cards.find((c) => c.last4 && digits.some((d) => d.endsWith(c.last4!.slice(-4)) || c.last4!.endsWith(d)));
  return hit?.id ?? (cards.length === 1 ? cards[0].id : null);
}

/**
 * A debit that pays an upcoming auto-debit alert (same amount, around its due date, same account digits):
 * the alert is marked done so it leaves Home and the Upcoming tab. Returns the alert's id, if any.
 */
export async function resolveUpcoming(db: SQLiteDatabase, d: { amount: number; date: number; accountTail?: string }, txnId: string) {
  const list = await db.getAllAsync<SmsMessage>("SELECT * FROM sms_messages WHERE status = 'upcoming' ORDER BY date");
  for (const m of list) {
    const u = JSON.parse(m.parsed ?? '{}') as UpcomingInfo;
    const due = u.dueDate ?? m.date;
    if (Math.abs((u.amount ?? 0) - d.amount) > 0.005) continue;
    if (d.date < due - 5 * DAY || d.date > due + 5 * DAY) continue;
    if (u.accountTail && d.accountTail && !u.accountTail.endsWith(d.accountTail) && !d.accountTail.endsWith(u.accountTail)) continue;
    await setSmsStatus(db, m.id, 'imported', txnId);
    return m.id;
  }
  return null;
}

/**
 * Money moved between your own accounts by UPI / NEFT (IOB → SBI): the debit SMS of one and the credit SMS of the
 * other, same amount within an hour, and the payee of one is the payer of the other (your own name). The two
 * entries become one transfer, so reports do not count it as spending and income. Returns the transfer's id.
 */
export async function mergeSelfTransfer(db: SQLiteDatabase, txnId: string): Promise<{ id: string; removed: string } | null> {
  const me = await db.getFirstAsync<Transaction & { body: string | null }>(
    'SELECT t.*, s.body FROM transactions t LEFT JOIN sms_messages s ON s.id = t.sms_hash WHERE t.id = ?',
    [txnId],
  );
  if (!me || !me.account_id || !me.sms_hash || me.lending_id || (me.type !== 'expense' && me.type !== 'income')) return null;
  const other = me.type === 'expense' ? 'income' : 'expense';
  const cands = await db.getAllAsync<Transaction & { body: string | null }>(
    `SELECT t.*, s.body FROM transactions t LEFT JOIN sms_messages s ON s.id = t.sms_hash
     WHERE t.type = ? AND t.sms_hash IS NOT NULL AND t.lending_id IS NULL AND t.account_id IS NOT NULL AND t.account_id != ?
       AND ABS(t.amount - ?) < 0.005 AND ABS(t.date - ?) <= 3600000 ORDER BY ABS(t.date - ?) LIMIT 3`,
    [other, me.account_id, me.amount, me.date, me.date],
  );
  const named = (a: { merchant: string | null }, b: { merchant: string | null; body: string | null }) => !!a.merchant && personIn(a.merchant, `${b.merchant ?? ''} ${b.body ?? ''}`);
  const hit = cands.find((c) => named(me, c) || named(c, me));
  if (!hit) return null;
  const out = me.type === 'expense' ? me : hit;
  const inn = me.type === 'expense' ? hit : me;
  const id = await smsEntriesToTransfer(db, { outId: out.id, inId: inn.id, from: out.account_id!, to: inn.account_id!, note: 'Own accounts (bank SMS)' });
  return id ? { id, removed: inn.id } : null;
}

/** Words that say a debit is a repeating payment (EMI / loan / mandate). */
const REPEAT_PAY_RE = /\b(?:emi|loan|nach|e?ach|ecs|auto\s*-?pay|mandate|standing instruction|si)\b|infonach/i;
const GENERIC_TITLE = new Set(['loan', 'emi', 'bill', 'bills', 'monthly', 'payment', 'the', 'for', 'and', 'my', 'new', 'home', 'card']);

/**
 * A bank debit that pays a bill / EMI on its due date (same amount, within 5 days, and the SMS says EMI / loan /
 * NACH / AutoPay or names the bill): that bill is marked paid with this entry, so the EMI count moves on and the next
 * month's reminder is set without tapping "Mark paid". Returns the bill's title, if any.
 */
export async function payBillFromSms(db: SQLiteDatabase, d: { amount: number; date: number; text: string }, txnId: string): Promise<string | null> {
  const bills = await listRecurring(db);
  const text = d.text.toLowerCase();
  for (const b of bills) {
    if (!b.active || b.type !== 'expense' || Math.abs(b.amount - d.amount) > 0.005) continue;
    if (d.date < b.next_date - 5 * DAY || d.date > b.next_date + 5 * DAY) continue;
    const named = b.title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((w) => w.length >= 3 && !GENERIC_TITLE.has(w) && text.includes(w));
    if (!named && !REPEAT_PAY_RE.test(d.text)) continue;
    await markRecurringPaid(db, b, d.date, { fromTxnId: txnId });
    return b.title;
  }
  return null;
}

/**
 * "Paid" on an auto-debit alert:the bank-SMS entry of that debit if one is there (same amount around the due
 * date), else a new expense (the debit SMS that comes later links to it instead of adding it again).
 */
export async function markUpcomingPaid(db: SQLiteDatabase, msg: SmsMessage, now = Date.now()): Promise<{ id: string; linked: boolean }> {
  const u = JSON.parse(msg.parsed ?? '{}') as UpcomingInfo;
  const when = Math.min(now, u.dueDate ?? msg.date);
  const twin = (await findSmsTwins(db, { type: 'expense', amount: u.amount, date: when }))[0];
  if (twin) {
    await setSmsStatus(db, msg.id, 'imported', twin.id);
    return { id: twin.id, linked: true };
  }
  const account = u.accountTail ? await findAccountByTail(db, u.accountTail) : null;
  const categories = await listCategories(db);
  const id = await saveTxn(db, {
    type: 'expense',
    amount: u.amount,
    account_id: account?.id ?? null,
    category_id: await guessCategory(db, categories, 'expense', u.merchant, msg.body),
    date: when,
    merchant: u.merchant ?? null,
    note: 'Auto-debit',
    payment_mode: 'upi',
    source: 'manual',
  });
  await setSmsStatus(db, msg.id, 'imported', id);
  return { id, linked: false };
}

/* ------------------------------------------------------------------ */
/* Permissions + inbox scan                                             */
/* ------------------------------------------------------------------ */

export const smsSupported = () => Platform.OS === 'android' && SmsReader.available;

/** Re-render trigger after the user grants SMS permission (starts the live listener). */
export const useSmsPermission = create<{ granted: boolean; refresh: () => void }>((set) => ({
  granted: SmsReader.hasReadPermission(),
  refresh: () => set({ granted: SmsReader.hasReadPermission() }),
}));

export async function requestSmsPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const res = await PermissionsAndroid.requestMultiple([PermissionsAndroid.PERMISSIONS.READ_SMS, PermissionsAndroid.PERMISSIONS.RECEIVE_SMS]);
  useSmsPermission.getState().refresh();
  return res[PermissionsAndroid.PERMISSIONS.READ_SMS] === PermissionsAndroid.RESULTS.GRANTED;
}

let scanning = false;

/**
 * From when an inbox scan reads: the history window on the first scan (or a full re-scan), else since
 * the last scan with 1 h overlap (an SMS that came during the last scan is never skipped).
 */
export function scanSince(startedAt: number, s: { smsLastScan: number; smsHistoryDays: number }, opts: { full?: boolean; days?: number } = {}) {
  const historyFrom = startedAt - (opts.days ?? s.smsHistoryDays) * 86_400_000;
  return opts.full || !s.smsLastScan ? historyFrom : Math.max(historyFrom, s.smsLastScan - 3_600_000);
}

/**
 * Reads new inbox SMS since the last scan (first time: smsHistoryDays back).
 * `full` re-reads the whole history window; duplicates are skipped by hash.
 */

export async function scanInbox(db: SQLiteDatabase, opts: { full?: boolean; days?: number; from?: number; to?: number } = {}): Promise<ImportResult | null> {
  const s = getSettings();
  if (!smsSupported() || !s.smsEnabled || !SmsReader.hasReadPermission() || scanning) return null;
  scanning = true;
  try {
    const startedAt = Date.now();
    if (opts.from != null) {
      // Custom date range: read only that window; the incremental sync point is left alone.
      const to = opts.to ?? startedAt;
      const from = opts.from;
      const raws = (await SmsReader.readInbox(from, 10000)).filter((m) => m.date >= from && m.date < to);
      return await processSmsBatch(db, raws);
    }
    const raws = await SmsReader.readInbox(scanSince(startedAt, s, opts), 5000);
    const res = await processSmsBatch(db, raws);
    await s.set(db, 'smsLastScan', startedAt);
    return res;
  } finally {
    scanning = false;
  }
}

/* ------------------------------------------------------------------ */
/* Sender discovery                                                     */
/* ------------------------------------------------------------------ */

export type FoundSender = {
  key: string;
  /** A real address seen, e.g. "JK-IOBCHN-S". */
  address: string;
  bank?: string;
  total: number;
  /** How many of its SMS look like a debit / credit / auto-debit. */
  money: number;
  last: number;
  promo: boolean;
};

/**
 * Groups the inbox (last `days`) by sender ID so the user can pick which ones to
 * read. Falls back to already-stored bank SMS when the inbox cannot be read.
 */
export async function discoverSenders(db: SQLiteDatabase, days = 90): Promise<FoundSender[]> {
  let raws: RawSms[] = [];
  if (smsSupported() && SmsReader.hasReadPermission()) raws = await SmsReader.readInbox(Date.now() - days * 86_400_000, 10000);
  else
    raws = (await db.getAllAsync<{ id: string; address: string; body: string; date: number }>('SELECT id, address, body, date FROM sms_messages ORDER BY date DESC LIMIT 2000')).map(
      (m) => ({ ...m }),
    );
  const map = new Map<string, FoundSender>();
  for (const m of raws) {
    if (isPhoneNumberSender(m.address)) continue; // personal chats: never listed
    const key = senderKey(m.address);
    if (!key) continue;
    let f = map.get(key);
    if (!f) {
      f = { key, address: m.address, bank: bankFromSms(m.address, m.body), total: 0, money: 0, last: 0, promo: isPromoSender(m.address) };
      map.set(key, f);
    }
    f.total++;
    if (m.date > f.last) {
      f.last = m.date;
      f.address = m.address;
    }
    if (!f.bank) f.bank = bankFromSms(m.address, m.body);
    if (classifySms(m.address, m.body, { trusted: true }).status !== 'ignore') f.money++;
  }
  return [...map.values()].sort((a, b) => b.money - a.money || b.total - a.total);
}
