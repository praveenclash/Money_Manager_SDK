import { PermissionsAndroid, Platform } from 'react-native';
import { create } from 'zustand';
import type { SQLiteDatabase } from 'expo-sqlite';
import { SmsReader, type RawSms } from '@modules/sms-reader';
import { write } from '@/db/write';
import { bankFromSms, cardNotice, findRef, findTxnAmount, classifySms, isPhoneNumberSender, isPromoSender, senderCode, type ParsedTxn } from './smsParser';
import { saveCardEvent } from './creditCard';
import { findSenderRule, isBlockedSender, keyMatches, senderKey } from './senders';
import { guessCategory } from './categorize';
import { bankKey, banksIn, hashString } from './format';
import {
  accountTailMatches,
  findAccountByTail,
  insertSms,
  listCategories,
  listRecurring,
  findBillTwins,
  saveAccount,
  saveTxn,
  setSmsStatus,
  smsExists,
  updateAccountSmsBalance,
  findSmsMatches,
  SMS_MATCH_WINDOW_MS,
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
import { loadPersonAliases } from '@/db/people';
import { afterAdd } from '@/db/move';
import { personIn, pickLending } from './lendMatch';
import { syncLendReminder } from './notify';
import { billNameMatches, installmentAmount, markRecurringPaid, postInTransaction, syncBillReminder } from './recurring';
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
  needsAccount?: boolean;
};

export type UpcomingInfo = {
  amount: number;
  merchant?: string;
  accountTail?: string;
  bank?: string;
  dueDate?: number;
};

export type ImportResult = {
  cardNotices?: number;
  scanned: number;
  errors?: number;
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
  if (!t.accountTail) return fallbackId && await db.getFirstAsync('SELECT 1 FROM accounts WHERE id=? AND archived=0', [fallbackId]) ? fallbackId : null;
  const matches = await accountTailMatches(db, t.accountTail);
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) return matches.find(a => a.id === fallbackId)?.id ?? null;
  if (fallbackId && await db.getFirstAsync('SELECT 1 FROM accounts WHERE id=? AND archived=0', [fallbackId])) return fallbackId;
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

function merchantConflict(entry: Transaction | undefined, merchant: string | null | undefined, body: string) {
  return !!(entry?.merchant && merchant && !personIn(entry.merchant, merchant) &&
    !personIn(merchant, entry.merchant) && !entry.lending_id &&
    !(entry.recurring_id && billNameMatches(entry.merchant, body)));
}

/**
 * Classifies and stores a batch of SMS. Safe to call many times with the same
 * messages: each SMS is keyed by a hash of sender + body.
 */
/** A spend from an add-on card's digits (Cardholders on the credit card): tag who used the card. */
async function tagCardUser(db: SQLiteDatabase, txnId: string, accountId: string | null | undefined, tail: string | null | undefined) {
  if (!accountId || !tail) return;
  const user = await db.getFirstAsync<{ id: string }>(
    "SELECT id FROM card_users WHERE account_id = ? AND archived = 0 AND last4 IS NOT NULL AND ? LIKE '%' || last4 LIMIT 1", [accountId, tail]);
  if (user) await db.runAsync('UPDATE transactions SET card_user_id = ? WHERE id = ? AND card_user_id IS NULL', [user.id, txnId]);
}

export async function processSmsBatch(db: SQLiteDatabase, list: RawSms[], opts: { autoImport?: boolean } = {}): Promise<ImportResult> {
  const settings = getSettings();
  const autoImport = settings.smsAutoImport;
  const res = emptyResult();
  // the names each person's bank SMS use (People & SMS names), for money back / loans / splits
  await loadPersonAliases(db);
  const categories = await listCategories(db);

  // oldest first, so balances end on the latest value
  const sorted = [...list].sort((a, b) => a.date - b.date);

  for (const sms of sorted) {
    res.scanned++;
    try {
      const base = smsHash(sms.address, sms.body);
      // Legacy IDs and near-simultaneous live/inbox copies represent one event.
      let id = base;
      if (sms.date && !findRef(sms.body)) {
        const recent = await db.getFirstAsync<{id:string}>(
          "SELECT id FROM sms_messages WHERE (id=? OR id GLOB ?) AND ABS(date - ?) <= 120000 LIMIT 1",
          [base, base + ':*', sms.date]);
        if (recent) id = recent.id;
        else if (await smsExists(db, base)) {
          const old = await db.getFirstAsync('SELECT 1 FROM sms_messages WHERE id=?', [base]);
          if (old) id = base + ':' + sms.date;
        }
      }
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
      const notice = cardNotice(sms.body);
      if (notice && (c.status !== 'ignore' || ['card-bill-paid', 'no-txn-verb', 'upcoming-no-amount'].includes(c.reason))) {
        const cards = await db.getAllAsync<{ id: string; last4: string | null }>("SELECT id,last4 FROM accounts WHERE type='card' AND archived=0");
        const hits = cards.filter(card => notice.tail ? card.last4?.endsWith(notice.tail) : rule?.accountId ? card.id === rule.accountId : cards.length === 1);
        if (hits.length === 1) {
          await saveCardEvent(db, { ...notice, id, account_id: hits[0].id, date: notice.date ?? (sms.date || Date.now()) });
          await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: '', date: sms.date || Date.now(), status: 'ignored', parsed: null, txn_id: null });
          res.cardNotices = (res.cardNotices ?? 0) + 1;
          continue;
        }
        if (notice.kind === 'receipt') { res.ignored++; continue; }
      }

      if (c.status === 'ignore') {
        // the lender saying an EMI was received: marks that loan's EMI paid (when its SMS sender is set on the loan)
        if (c.reason === 'loan-emi-received') await loanEmiReceived(db, sms, id);
        res.ignored++;
        continue; // not stored: keeps personal SMS off the device DB
      }

      if (c.status === 'upcoming') {
        // a loan's own notice ("EMI … will be processed on 03-JAN"): shown under that loan's name
        const loan = await loanForSms(db, sms.address, sms.body);
        const info: UpcomingInfo = { amount: c.amount, merchant: loan?.title ?? c.merchant, accountTail: c.accountTail, bank: rule?.label || c.bank, dueDate: c.dueDate };
        await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: sms.date || Date.now(), status: 'upcoming', parsed: JSON.stringify(info), txn_id: null });
        res.upcoming++;
        continue;
      }

      const t = rule?.label ? { ...c.txn, bank: rule.label } : c.txn;
      const type = t.kind === 'debit' ? 'expense' : 'income';
      const accountId = await resolveAccount(db, t, settings.smsAutoCreateAccounts, rule?.accountId ?? null, sms.body);
      // a spend in USD / EUR…: the rupee amount is not in the SMS, so the user fills it in Review
      const cardTo = type === 'expense' && accountId ? await cardPaymentTarget(db, sms.body, accountId) : null;
      const unresolvedCard = !cardTo && type === 'expense' && CARD_PAY_RE.test(sms.body) &&
        !!await db.getFirstAsync("SELECT 1 FROM accounts WHERE type='card' AND archived=0");
      const needsAccount = unresolvedCard || (!!t.accountTail && !accountId && (await accountTailMatches(db, t.accountTail)).length > 1);
      const autoAdd = !needsAccount && !t.currency && (opts.autoImport ?? (rule?.mode === 'auto' ? true : rule?.mode === 'review' ? false : autoImport));
      const when = sms.date || t.bodyDate || Date.now();
      // A balance belongs to the account the SMS names (its last digits). An SMS with no / unknown digits
      // that went to a sender's default account must not set that account's balance.
      if (autoAdd && accountId && t.balance != null && t.accountTail && (await findAccountByTail(db, t.accountTail))?.id === accountId) {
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
        ...(needsAccount ? { needsAccount } : {}),
        ...(t.currency ? { currency: t.currency } : {}),
      };
      // Card bill paid from a bank account: the money moves bank → card (the card's own spends are the expenses),
      // so the card's balance comes back to 0 and reports do not count the bill and its spends twice.
      if (cardTo || unresolvedCard) {
        draft.type = 'transfer';
        draft.to_account_id = cardTo;
        draft.category_id = null;
        draft.merchant = draft.merchant ?? 'Credit card bill';
      }
      const kind = draft.type;

      // Already added by hand? Link the SMS to that entry instead of adding it twice.
      const matches = (await findSmsMatches(db, { type: kind, amount: t.amount, date: when, account_id: accountId }))
        .filter(m => !cardTo || m.to_account_id === cardTo);
      if (autoAdd && matches.length === 1 && !matches[0].cash_review_mode && (cardTo || !merchantConflict(matches[0], t.merchant, sms.body))) {
        const m = matches[0];
        await linkSmsToTxn(db, m.id, id, { account_id: accountId, merchant: t.merchant, category_id: draft.category_id, payment_mode: t.mode });
        await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'imported', parsed: JSON.stringify({ ...draft, matched: true }), txn_id: m.id });
        if (type === 'expense') {
          await resolveUpcoming(db, { amount: t.amount, date: when, accountTail: t.accountTail }, m.id);
          // a bill's own "Mark paid" / auto-added entry is not a second payment of it
          if (m.type === 'expense' && !m.recurring_id && m.source !== 'recurring') await payBillFromSms(db, { amount: t.amount, date: when, text: `${t.merchant ?? ''} ${sms.body}` }, m.id);
        }
        res.matched++;
        res.matchedTxns.push({ id: m.id, amount: t.amount, type, merchant: m.merchant ?? t.merchant });
        continue;
      }
      if (matches.length && !t.currency && !needsAccount) {
        // can't tell which one: ask in Review
        draft.dupOf = matches.map((x) => x.id);
      }
      // A money reminder typed by hand on another account (e.g. Cash) for this UPI payment / money back: the SMS
      // names the person, so it is that entry. It moves to the bank account instead of the money counting twice.
      if (autoAdd && !matches.length && kind !== 'transfer') {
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
          // A transfer converted from an incoming SMS already owns that hash.
          // Both sides are tracked independently by sms_messages.txn_id.
          if (type === 'expense' && !tr.sms_hash) await linkSmsToTxn(db, tr.id, id);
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
        await tagCardUser(db, txnId, draft.account_id, t.accountTail);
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
        // a spend on a card someone else uses = money they owe you; their lump-sum payback clears their reminders
        const routed = kind === 'expense' || kind === 'income' ? await afterAdd(db, txnId, `${t.merchant ?? ''} ${sms.body}`) : { id: txnId, kind: null };
        if (routed.kind === 'moneyBack') {
          res.repaid++;
          res.repaidTxns.push({ id: routed.id, lendingId: routed.lendingId ?? '', amount: t.amount, person: routed.person ?? '', left: routed.left ?? 0 });
          continue;
        }
        res.added++;
        res.addedTxns.push({ id: routed.id, amount: t.amount, type: kind, merchant: t.merchant, ...(cardTo ? { via: 'card' as const } : {}) });
      } else {
        await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'pending', parsed: JSON.stringify(draft), txn_id: null });
        res.pending++;
      }
    } catch (e) {
      res.errors = (res.errors ?? 0) + 1;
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
  const pending = await readPending(db, msg.id);
  const original = JSON.parse(pending.parsed!) as SmsDraft;
  if (original.currency && !(override.amount && override.amount > 0)) throw new Error('Edit this SMS and enter the amount in rupees.');
  const { matched: _m, dupOf: _d, currency: _c, needsAccount: _a, ...draft } = { ...original, ...override };
  if (_a && !draft.account_id) throw new Error('Choose the bank account in Edit.');
  if (draft.type === 'transfer' && (!draft.to_account_id || draft.to_account_id === draft.account_id)) throw new Error('Choose the destination account in Edit.');
  await validateDraft(db, draft);
  if (_d?.length && !opts.addNew) throw new Error('Choose an entry or select Add as new.');
  const text = `${draft.merchant ?? ''} ${msg.body}`;
  // the same follow-ups as an SMS added on its own: its auto-debit alert, the bill / EMI it pays
  const paidOut = async (txnId: string, bySelf = true) => {
    if (draft.type !== 'expense') return; // Only debits can settle an upcoming charge.
    await resolveUpcoming(db, { amount: draft.amount, date: draft.date, accountTail: draft.accountTail }, txnId);
    if (bySelf) await payBillFromSms(db, { amount: draft.amount, date: draft.date, text }, txnId);
  };
  if (!opts.addNew) {
    const matches = (await findSmsMatches(db, { type: draft.type, amount: draft.amount, date: draft.date, account_id: draft.account_id }))
      .filter(m => draft.type !== 'transfer' || draft.to_account_id === m.to_account_id);
    if (matches.length > 1 || matches[0]?.cash_review_mode || merchantConflict(matches[0], draft.merchant, pending.body)) {
      // A matching manual entry may have appeared after this SMS first entered Review.
      const updated = { ...original, dupOf: matches.map(t => t.id) };
      await db.runAsync("UPDATE sms_messages SET parsed=? WHERE id=? AND status='pending'", [JSON.stringify(updated), msg.id]);
      bumpData();
      throw new Error('Possible duplicate. Choose an entry or select Add as new.');
    }
    if (matches.length === 1) {
      const id = await linkPendingSms(db, msg, matches[0].id);
      await paidOut(id, matches[0].source !== 'recurring');
      return { id, linked: true };
    }
    if (!matches.length) {
      if (draft.account_id && draft.type !== 'transfer') {
        const transfer = await findTransferForSms(db, { ...draft, account_id: draft.account_id });
        if (transfer) {
          await write(db, async () => {
            await readPending(db, msg.id);
            const current = await findTransferForSms(db, { ...draft, account_id: draft.account_id! });
            if (current?.id !== transfer.id) throw new Error('Transfer changed. Review the SMS again.');
            if (draft.type === 'expense' && !current.sms_hash) await linkSmsToTxn(db, current.id, msg.id);
            await setSmsStatus(db, msg.id, 'imported', current.id);
            await applyReviewedBalance(db, draft, msg.id);
          });
          bumpData();
          return { id: transfer.id, linked: true };
        }
      }
      const lendRow = await findLendRowForSms(db, { type: draft.type, amount: draft.amount, date: draft.date, text: `${draft.merchant ?? ''} ${msg.body}` });
      if (lendRow) {
        await linkLendRowToSms(db, lendRow, msg.id, draft.account_id ?? null);
        await setSmsStatus(db, msg.id, 'imported', lendRow.id);
        return { id: lendRow.id, linked: true };
      }
    }
  }
  // a friend paying back a money reminder: counted there, as a new credit SMS would be
  if (!opts.addNew && draft.type === 'income' && draft.account_id) {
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
  const txnId = await write(db, async () => {
    await readPending(db, msg.id);
    await validateDraft(db, draft);
    const reviewed = { ...draft, id: undefined, source: 'sms' as const, sms_hash: msg.id };
    const id = await saveTxn(db, reviewed, { silent: true });
    await tagCardUser(db, id, reviewed.account_id, draft.accountTail);
    await db.runAsync("UPDATE sms_messages SET status='imported', parsed=?, txn_id=? WHERE id=?", [JSON.stringify(reviewed), id, msg.id]);
    await applyReviewedBalance(db, draft, msg.id);
    return id;
  });
  bumpData();
  await paidOut(txnId);
  // the other side of a move between your own accounts already added: one transfer
  if (draft.type === 'expense' || draft.type === 'income') {
    const merged = await mergeSelfTransfer(db, txnId);
    if (merged) return { id: merged.id, linked: false };
    // a card someone else uses / a lump-sum payback (as when the SMS is added by itself)
    const routed = await afterAdd(db, txnId, text);
    if (routed.kind === 'moneyBack') return { id: routed.id, linked: false, repaid: { id: routed.id, lendingId: routed.lendingId ?? '', amount: draft.amount, person: routed.person ?? '', left: routed.left ?? 0 } };
    return { id: routed.id, linked: false };
  }
  return { id: txnId, linked: false };
}

/**
 * The loan / EMI whose SMS sender is this one (Bills → loan → SMS sender ID), and whose loan number digits (if set)
 * are in the SMS. Null when none or it is not clear which.
 */
export async function loanForSms(db: SQLiteDatabase, address: string, body: string) {
  const key = senderKey(address);
  const text = body.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  const loans = (await listRecurring(db)).filter((b) => b.sms_sender && keyMatches(key, b.sms_sender) && (!b.sms_ref || text.includes(b.sms_ref.toUpperCase())));
  const withRef = loans.filter((b) => b.sms_ref);
  const list = withRef.length ? withRef : loans;
  return list.length === 1 ? list[0] : list.find((b) => b.active && Math.abs(installmentAmount(b) - (findTxnAmount(body) ?? -1)) < 1) ?? null;
}

/**
 * "We have received your EMI payment of Rs.6112" from the lender: that loan's EMI is paid. Uses the bank debit SMS
 * entry already in Activity (else records the payment; a bank SMS coming later links to it, not a second entry). Does
 * nothing when this EMI is already recorded (its bank debit marked it) or the amount is not the EMI.
 */
export async function loanEmiReceived(db: SQLiteDatabase, sms: RawSms, id: string) {
  const bill = await loanForSms(db, sms.address, sms.body);
  const amount = findTxnAmount(sms.body);
  if (!bill || !bill.active || !amount || Math.abs(amount - installmentAmount(bill)) > 1) return null;
  const when = sms.date || Date.now();
  const done = await db.getFirstAsync<{ id: string }>('SELECT id FROM transactions WHERE recurring_id = ? AND ABS(date - ?) <= ?', [bill.id, when, 10 * 864e5]);
  if (!done) {
    const twin = (await findBillTwins(db, { ...bill, amount: installmentAmount(bill) }, when))[0];
    const r = await markRecurringPaid(db, bill, when, { fromTxnId: twin?.id });
    if (!r.changed) return null;
  }
  // remembered (no text kept), so reading the inbox again does not mark it twice
  await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: '', date: when, status: 'ignored', parsed: null, txn_id: null });
  return bill.title;
}

/**
 * Entries an older build added from SMS that were not money moving: a loan's "EMI will be processed on…" notice
 * (now Upcoming) and a lender's "EMI received" (the bank debit has it). Removed; the SMS stays (as Upcoming).
 * Returns how many.
 */
export async function repairMisreadSms(db: SQLiteDatabase) {
  const rows = await db.getAllAsync<{ id: string; address: string; body: string; txn_id: string; date: number }>(
    `SELECT s.id, s.address, s.body, s.txn_id, s.date FROM sms_messages s JOIN transactions t ON t.id = s.txn_id
      WHERE s.status = 'imported' AND s.body <> '' AND t.source = 'sms' AND t.sms_hash = s.id AND t.type IN ('income', 'expense')
        AND t.lending_id IS NULL AND t.recurring_id IS NULL AND t.split_id IS NULL`,
  );
  let n = 0;
  for (const r of rows) {
    const decision = senderDecision(r.address);
    const rule = decision.allowed ? decision.rule : undefined;
    const c = classifySms(r.address, r.body, { trusted: !!rule });
    const upcoming = c.status === 'upcoming';
    if (!upcoming && !(c.status === 'ignore' && c.reason === 'loan-emi-received')) continue;
    const loan = upcoming ? await loanForSms(db, r.address, r.body) : null;
    await write(db, async () => {
      await db.runAsync('DELETE FROM transactions WHERE id = ?', [r.txn_id]);
      if (c.status === 'upcoming') {
        const info: UpcomingInfo = { amount: c.amount, merchant: loan?.title ?? c.merchant, accountTail: c.accountTail, bank: rule?.label || c.bank, dueDate: c.dueDate };
        await db.runAsync("UPDATE sms_messages SET status = 'upcoming', parsed = ?, txn_id = NULL WHERE id = ?", [JSON.stringify(info), r.id]);
      } else await db.runAsync("UPDATE sms_messages SET status = 'ignored', parsed = NULL, body = '', txn_id = NULL WHERE id = ?", [r.id]);
    });
    n++;
  }
  if (n) bumpData();
  return n;
}

export async function readPending(db: SQLiteDatabase, id: string) {
  const m = await db.getFirstAsync<SmsMessage>("SELECT * FROM sms_messages WHERE id=? AND status='pending'", [id]);
  if (!m?.parsed) throw new Error('This SMS is no longer pending.');
  return m;
}

async function validateDraft(db: SQLiteDatabase, draft: SmsDraft) {
  for (const account of [draft.account_id, draft.to_account_id]) {
    if (account && !await db.getFirstAsync('SELECT 1 FROM accounts WHERE id=? AND archived=0', [account])) {
      throw new Error('Account unavailable. Tap Edit and choose an account.');
    }
  }
  if (draft.category_id && !await db.getFirstAsync('SELECT 1 FROM categories WHERE id=? AND type=?', [draft.category_id, draft.type])) {
    throw new Error('Category unavailable. Tap Edit and choose a category.');
  }
}

async function applyReviewedBalance(db: SQLiteDatabase, draft: SmsDraft, id: string) {
  if (draft.account_id && draft.balance != null && draft.accountTail &&
      (await findAccountByTail(db, draft.accountTail))?.id === draft.account_id) {
    await updateAccountSmsBalance(db, draft.account_id, draft.balance, draft.date, id);
  }
}

/** Review → "Same as this entry": link the SMS to an existing transaction. */
export async function linkPendingSms(db: SQLiteDatabase, msg: SmsMessage, txnId: string): Promise<string> {
  return write(db, async () => {
    const pending = await readPending(db, msg.id);
    const d = JSON.parse(pending.parsed!) as SmsDraft;
    if (d.currency || d.needsAccount) throw new Error('Edit this SMS first.');
    await validateDraft(db, d);
    const candidates = await findSmsMatches(db, d);
    if (!candidates.some(t => t.id === txnId && (d.type !== 'transfer' || d.to_account_id === t.to_account_id))) throw new Error('That entry changed. Review it again.');
    const ok = await linkSmsToTxn(db, txnId, msg.id, d);
    if (!ok) throw new Error('That entry is already linked to another SMS');
    const { dupOf: _d, ...rest } = d;
    await db.runAsync('UPDATE sms_messages SET parsed = ? WHERE id = ?', [JSON.stringify({ ...rest, matched: true }), msg.id]);
    await applyReviewedBalance(db, d, msg.id);
    await setSmsStatus(db, msg.id, 'imported', txnId);
    return txnId;
  });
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
      if (d.dupOf?.length || d.currency || d.needsAccount) {
        skipped++;
        continue;
      }
      const r = await acceptPendingSms(db, m);
      if (r.linked) linked++;
      else if (r.repaid) repaid++;
      else added++;
    } catch (e) {
      skipped++;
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
  const accs = await db.getAllAsync<{ id: string; type: string; last4: string | null; bank: string | null }>('SELECT id, type, last4, bank FROM accounts WHERE archived = 0');
  const from = accs.find((a) => a.id === fromAccountId);
  if (!from || from.type === 'card') return null;
  const cards = accs.filter((a) => a.type === 'card');
  if (!cards.length) return null;
  // the number after "card" (XX1111), not a reference number further on ("card bill payment, ref 6000…")
  const digits = [...body.matchAll(/card[^0-9]{0,24}?(\d{4,})\b/gi)].filter((m) => !/\b(ref|utr|rrn|txn|imps|neft|upi|id)\b/i.test(m[0])).map((m) => m[1].slice(-4));
  // the card's own digits, or an add-on card's (its bill is the main card's)
  const users = await db.getAllAsync<{ account_id: string; last4: string }>('SELECT account_id, last4 FROM card_users WHERE archived = 0 AND last4 IS NOT NULL');
  const hits = cards.filter((c) => (c.last4 && digits.includes(c.last4.slice(-4))) || users.some((u) => u.account_id === c.id && digits.includes(u.last4)));
  if (hits.length === 1) return hits[0].id;
  if (digits.length) return null;
  if (cards.length === 1) return cards[0].id;
  // no digits: the only card of the bank the SMS names ("towards your SBI Card"); several (3 SBI cards) → Review asks
  const named = banksIn(body);
  const ofBank = cards.filter((c) => named.has(bankKey(c.bank)));
  return ofBank.length === 1 ? ofBank[0].id : null;
}

/**
 * A debit that pays an upcoming auto-debit alert (same amount, around its due date, same account digits):
 * the alert is marked done so it leaves Home and the Upcoming tab. Returns the alert's id, if any.
 */
export async function resolveUpcoming(db: SQLiteDatabase, d: { amount: number; date: number; accountTail?: string }, txnId: string) {
  const list = await db.getAllAsync<SmsMessage>("SELECT * FROM sms_messages WHERE status = 'upcoming' ORDER BY date");
  if (!list.length) return null;
  const txn = await db.getFirstAsync<Transaction>('SELECT * FROM transactions WHERE id=?', [txnId]);
  if (!txn) return null;
  const matched: SmsMessage[] = [];
  for (const m of list) {
    const u = JSON.parse(m.parsed ?? '{}') as UpcomingInfo;
    const due = u.dueDate ?? m.date;
    if (Math.abs((u.amount ?? 0) - d.amount) > 0.005) continue;
    if (d.date < due - 5 * DAY || d.date > due + 5 * DAY) continue;
    if (u.accountTail && d.accountTail && !u.accountTail.endsWith(d.accountTail) && !d.accountTail.endsWith(u.accountTail)) continue;
    if (u.accountTail) {
      const accounts = await accountTailMatches(db, u.accountTail);
      if (accounts.length > 1 || (accounts.length && accounts[0].id !== txn.account_id)) continue;
      if (!accounts.length && !d.accountTail) continue;
    }
    if (u.merchant && txn.merchant && !billNameMatches(u.merchant, txn.merchant)) continue;
    matched.push(m);
  }
  if (matched.length !== 1) return null;
  const updated = await db.runAsync("UPDATE sms_messages SET status='imported',txn_id=? WHERE id=? AND status='upcoming'", [txnId, matched[0].id]);
  if (!updated.changes) return null;
  bumpData();
  return matched[0].id;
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
  if (!me || me.recurring_id || !me.account_id || !me.sms_hash || me.lending_id || (me.type !== 'expense' && me.type !== 'income')) return null;
  const other = me.type === 'expense' ? 'income' : 'expense';
  const cands = await db.getAllAsync<Transaction & { body: string | null }>(
    `SELECT t.*, s.body FROM transactions t LEFT JOIN sms_messages s ON s.id = t.sms_hash
     WHERE t.type = ? AND t.sms_hash IS NOT NULL AND t.recurring_id IS NULL AND t.lending_id IS NULL AND t.account_id IS NOT NULL AND t.account_id != ?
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

// NACH, AutoPay and mandates also cover subscriptions. Only loan-specific language
// can substitute for a matching payee when there is exactly one eligible EMI.
const LOAN_PAYMENT = /\b(?:emi|loan\s+(?:repayment|payment|instal{1,2}ment))\b/i;

async function paymentCandidates(db: SQLiteDatabase, d: { amount: number; date: number; text: string }, account: string | null) {
  const bills = (await listRecurring(db)).filter(b =>
    b.active && b.type === 'expense' && (!b.account_id || b.account_id === account) &&
    Math.abs(installmentAmount(b) - d.amount) < 0.005 &&
    (b.frequency === 'daily' ? new Date(d.date).toDateString() === new Date(b.next_date).toDateString() : Math.abs(d.date - b.next_date) <= 5 * DAY));
  const named = bills.filter(b => billNameMatches(b.title, d.text));
  return named.length ? named : LOAN_PAYMENT.test(d.text) ? bills.filter(b => b.kind === 'emi') : [];
}

export async function payBillFromSms(db: SQLiteDatabase, d: { amount: number; date: number; text: string }, txnId: string): Promise<string | null> {
  const entry = await db.getFirstAsync<Transaction>('SELECT * FROM transactions WHERE id=?', [txnId]);
  if (!entry || entry.type !== 'expense' || entry.recurring_id || entry.lending_id) return null;
  const choices = await paymentCandidates(db, d, entry.account_id);
  if (choices.length !== 1) return null;
  const result = await markRecurringPaid(db, choices[0], d.date, { fromTxnId: txnId });
  return result.changed ? choices[0].title : null;
}

/** Reuse an existing debit or scheduled payment, and advance its bill in the same transaction. */
export async function markUpcomingPaid(db: SQLiteDatabase, msg: SmsMessage, now = Date.now()): Promise<{ id: string; linked: boolean }> {
  const result = await write(db, async () => {
    const current = await db.getFirstAsync<SmsMessage>('SELECT * FROM sms_messages WHERE id=?', [msg.id]);
    if (current?.status === 'imported' && current.txn_id) return { id: current.txn_id, linked: true };
    if (current?.status !== 'upcoming') throw new Error('This alert has changed. Refresh and try again.');
    const u = JSON.parse(current.parsed ?? '{}') as UpcomingInfo;
    if (!Number.isFinite(u.amount) || u.amount <= 0) throw new Error('Invalid payment amount.');
    const due = u.dueDate ?? current.date;
    const when = Math.min(now, due);
    const accounts = u.accountTail ? await accountTailMatches(db, u.accountTail) : [];
    if (accounts.length > 1) throw new Error('Several accounts match. Review this payment in Activity.');
    const account = accounts[0]?.id ?? null;
    const twins = await db.getAllAsync<Transaction>(
      "SELECT * FROM transactions WHERE type='expense' AND lending_id IS NULL " +
      'AND (account_id IS ? OR (account_id IS NULL AND recurring_id IS NOT NULL)) ' +
      'AND (sms_hash IS NOT NULL OR recurring_id IS NOT NULL) AND ABS(amount-?)<0.005 ' +
      'AND ABS(COALESCE(recurring_due,date)-?)<=?',
      [account, u.amount, due, SMS_MATCH_WINDOW_MS],
    );
    const matches = twins.filter(t => (!t.recurring_due || new Date(t.recurring_due).toDateString() === new Date(due).toDateString()) &&
      (!u.merchant || !t.merchant || billNameMatches(u.merchant, t.merchant)));
    if (matches.length > 1) throw new Error('Multiple possible payments. Check Activity before marking this paid.');
    const twin = matches[0];
    if (twin && account && !twin.account_id) {
      await db.runAsync('UPDATE transactions SET account_id=?,updated_at=? WHERE id=? AND account_id IS NULL', [account, now, twin.id]);
    }
    const id = twin?.id ?? await saveTxn(db, {
      type: 'expense', amount: u.amount, account_id: account, date: when,
      category_id: await guessCategory(db, await listCategories(db), 'expense', u.merchant, current.body),
      merchant: u.merchant ?? null, note: 'Auto-debit', payment_mode: 'upi', source: 'manual',
    }, { silent: true });
    const choices = twin?.recurring_id ? [] : await paymentCandidates(db,
      { amount: u.amount, date: due, text: u.merchant || current.body }, account);
    if (choices.length > 1) throw new Error('Multiple bills match. Mark the right one paid in Bills.');
    const bill = choices[0];
    if (bill && !await postInTransaction(db, bill, when, { fromTxnId: id })) {
      throw new Error('The bill changed. Review the payment and try again.');
    }
    await db.runAsync("UPDATE sms_messages SET status='imported', txn_id=? WHERE id=?", [id, current.id]);
    return { id, linked: !!twin, billId: bill?.id };
  });
  bumpData();
  if (result.billId) await syncBillReminder(db, result.billId);
  return { id: result.id, linked: result.linked };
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

/** Keyset paging includes messages sharing a timestamp. Never checkpoint an incomplete read. */
export async function readWindow(from: number, to: number, read: typeof SmsReader.readInbox, size = 1000) {
  const rows: RawSms[] = [];
  let until = to;
  let before = '0';
  for (;;) {
    const page = await read(from, size, until, before);
    rows.push(...page.filter(m => m.date >= from && m.date < to));
    if (page.length < size) return rows;
    const last = page[page.length - 1];
    if (last.date > until || (last.date === until && Number(last.id) >= Number(before))) {
      throw new Error('Inbox reader needs an updated app build. Sync was not marked complete.');
    }
    until = last.date;
    before = last.id;
  }
}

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
    const from = opts.from ?? scanSince(startedAt, s, opts);
    const raws = await readWindow(from, opts.to ?? startedAt + 1, SmsReader.readInbox);
    const res = await processSmsBatch(db, raws);
    if (opts.from == null && !res.errors) await s.set(db, 'smsLastScan', startedAt);
    if (res.errors) throw new Error('Some messages failed. Retry sync.');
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
