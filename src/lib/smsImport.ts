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
  saveAccount,
  saveTxn,
  setSmsStatus,
  smsExists,
  updateAccountSmsBalance,
  findSmsMatches,
  linkSmsToTxn,
  openLendings,
  receiveLendingTxn,
  applySmsRepayments,
  type AutoRepayment,
  type TxnInput,
} from '@/db/repo';
import { pickLending } from './lendMatch';
import { syncLendReminder } from './notify';
import type { SmsMessage } from '@/db/types';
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
  addedTxns: { id?: string; amount: number; type: string; merchant?: string }[];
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

async function resolveAccount(db: SQLiteDatabase, t: ParsedTxn, autoCreate: boolean, fallbackId: string | null = null): Promise<string | null> {
  if (!t.accountTail) return fallbackId;
  const found = await findAccountByTail(db, t.accountTail);
  if (found) return found.id;
  if (fallbackId) return fallbackId;
  if (!autoCreate) return null;
  const isCard = t.mode === 'card';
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
      const accountId = await resolveAccount(db, t, settings.smsAutoCreateAccounts, rule?.accountId ?? null);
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

      // Already added by hand? Link the SMS to that entry instead of adding it twice.
      const matches = await findSmsMatches(db, { type, amount: t.amount, date: when, account_id: accountId });
      if (matches.length === 1) {
        const m = matches[0];
        await linkSmsToTxn(db, m.id, id, { account_id: accountId, merchant: t.merchant, category_id: draft.category_id, payment_mode: t.mode });
        await insertSms(db, { id, sms_id: sms.id, address: sms.address, body: sms.body, date: when, status: 'imported', parsed: JSON.stringify({ ...draft, matched: true }), txn_id: m.id });
        res.matched++;
        res.matchedTxns.push({ id: m.id, amount: t.amount, type, merchant: m.merchant ?? t.merchant });
        continue;
      }
      if (matches.length > 1) {
        // can't tell which one: ask in Review
        draft.dupOf = matches.map((x) => x.id);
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
        res.added++;
        res.addedTxns.push({ id: txnId, amount: t.amount, type, merchant: t.merchant });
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
  if (!opts.addNew) {
    const matches = await findSmsMatches(db, { type: draft.type, amount: draft.amount, date: draft.date, account_id: draft.account_id });
    if (matches.length === 1) return { id: await linkPendingSms(db, msg, matches[0].id), linked: true };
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
