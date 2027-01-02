import dayjs from 'dayjs';
import type { SQLiteDatabase } from 'expo-sqlite';
import type { Account, Transaction } from '@/db/types';
import { bumpData } from '@/store/dataVersion';
import { billedPrincipal, lockedPrincipal, type CardEmiPlan } from './cardEmi';
import { checkLimitOwner } from '@/db/cardUsers';

export type CardEvent = {
  id: string;
  account_id: string;
  kind: 'statement' | 'receipt';
  date: number;
  amount: number;
  minimum?: number | null;
  due?: number | null;
};

type Row = Pick<Transaction, 'id' | 'date' | 'type' | 'account_id' | 'to_account_id' | 'amount' | 'merchant' | 'note'> & {
  bank_destination?: string | null;
  card_user_name?: string | null;
  coupon_name?: string | null;
  coupon_discount?: number | null;
};
export type Statement = {
  close: number;
  due: number;
  billed: number;
  remaining: number;
  totalAtClose: number;
  reported?: CardEvent;
  allocations: { id: string; date: number; amount: number }[];
};

const cents = (value: number) => Math.round(value * 100);
const money = (value: number) => value / 100;

/** Accept plain numbers and correctly grouped Indian or international currency amounts. */
export function parseLimit(input: string): number | null {
  const text = input.trim();
  if (!/^(?:\d+|\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text)) return null;
  const value = Number(text.replace(/,/g, ''));
  return Number.isSafeInteger(cents(value)) ? money(cents(value)) : null;
}

/** The available amount is a snapshot at account creation. Later entries move it automatically. */
export function initialCardBalance(total: string, available: string) {
  const limit = parseLimit(total);
  if (!limit) return { error: 'Enter a positive total credit limit.' } as const;
  const left = available.trim() ? parseLimit(available) : limit;
  if (left == null || left > limit) return { error: 'Available limit must be between zero and the total limit.' } as const;
  const used = money(cents(limit) - cents(left));
  return { limit, available: left, used, opening: used ? -used : 0 } as const;
}

const dateIn = (month: dayjs.Dayjs, day: number) => month.startOf('month').date(Math.min(day, month.daysInMonth()));
export function closingAt(time: number, day: number) {
  const month = dayjs(time).startOf('month');
  const end = dateIn(month, day).endOf('day');
  return (time <= end.valueOf() ? end : dateIn(month.add(1, 'month'), day).endOf('day')).valueOf();
}
export function dueAt(close: number, day: number) {
  const month = dayjs(close).startOf('month');
  const due = dateIn(month, day).endOf('day');
  return (due.valueOf() > close ? due : dateIn(month.add(1, 'month'), day).endOf('day')).valueOf();
}

// Rebuild from the ledger so backdated entries, edits, deletions and restores all use the same allocation.
/**
 * The card bill from its entries. `plans` = purchases converted to EMI: such a purchase is not billed at once; its
 * principal is billed instalment by instalment and the rest stays locked (it still uses the limit).
 */
export function cardLedger(card: Account, rows: Row[], events: CardEvent[], now: number, plans: CardEmiPlan[] = []) {
  const day = card.statement_day || 7;
  const start = card.cycle_start != null ? dayjs(card.cycle_start).startOf('day').valueOf() : null;
  const end = card.cycle_end != null ? dayjs(card.cycle_end).endOf('day').valueOf() : null;
  // Explicit first cycles can span two occurrences of the statement day. Later
  // cycles resume the monthly cadence immediately after the chosen close.
  const closeFor = (time: number) => {
    if (start != null && end != null) {
      if (time < start) return Math.min(closingAt(time, day), start - 1);
      if (time <= end) return end;
    }
    return closingAt(time, day);
  };
  const next = closeFor(now);
  const cycleStart = next === end && start != null ? start :
    next === (start ?? 0) - 1 ? lastClosing(next - 1, day) + 1 :
      dateIn(dayjs(next).subtract(1, 'month'), day).endOf('day').valueOf() + 1;
  const cycles = new Map<number, Statement>();
  const cycle = (close: number) => {
    let s = cycles.get(close);
    if (!s) {
      s = { close, due: dueAt(close, card.payment_day || 27), billed: 0, remaining: 0, totalAtClose: 0, allocations: [] };
      cycles.set(close, s);
    }
    return s;
  };
  for (const e of events.filter(e => e.kind === 'statement')) {
    const regular = dateIn(dayjs(e.date), day).endOf('day').valueOf();
    const s = cycle(start != null && end != null && e.date >= start && e.date <= end ? end : regular);
    s.reported = e;
    if (e.due) s.due = dayjs(e.due).endOf('day').valueOf();
  }
  const history = rows.filter(r => r.date <= now).sort((a, b) => a.date - b.date);
  let credit = cents(card.opening_balance);
  let debt = 0;
  const pending: Statement[] = [];
  let firstUnpaid = 0;
  const add = (s: Statement, delta: number) => {
    const used = Math.min(credit, delta);
    credit -= used;
    s.remaining += delta - used;
    debt += delta - used;
  };
  let openingAt: number | undefined;
  if (credit < 0) {
    const opening = -credit;
    credit = 0;
    // The opening snapshot already includes unpaid purchases on the latest closed statement.
    // Use its due date for that part, leaving only the excess in the opening cycle.
    const opened = Math.min(now, card.created_at, history[0]?.date ?? card.created_at);
    openingAt = opened;
    const prior = [...cycles.values()].filter(s => s.reported && s.close < opened)
      .sort((a, b) => b.close - a.close)[0];
    const billed = prior?.reported ? Math.min(opening, cents(prior.reported.amount)) : 0;
    if (billed) add(prior, billed);
    if (opening > billed) add(cycle(closeFor(opened)), opening - billed);
  }
  const converted = new Set(plans.map(p => p.txn_id));
  const instalments = plans.flatMap(p => billedPrincipal(p, now)).map(v => ({ id: v.id, date: v.date, type: 'expense', account_id: card.id, to_account_id: null,
    amount: v.amount, merchant: null, note: 'EMI principal' }) as Row);
  const charges = [...history.filter(r => !converted.has(r.id)), ...instalments].sort((a, b) => a.date - b.date);
  const groups = new Map<number, Row[]>();
  for (const row of charges) {
    const close = closeFor(row.date);
    cycle(close);
    if (!groups.has(close)) groups.set(close, []);
    groups.get(close)!.push(row);
  }
  const ordered = [...cycles.values()].sort((a, b) => a.close - b.close);
  for (const s of ordered) {
    pending.push(s);
    for (const r of groups.get(s.close) ?? []) {
      const amount = cents(r.amount);
      if (r.account_id === card.id && r.type !== 'income') {
        add(s, amount);
        continue;
      }
      let left = amount;
      while (left && firstUnpaid < pending.length) {
        const bill = pending[firstUnpaid];
        const applied = Math.min(left, bill.remaining);
        if (applied && bill !== s) bill.allocations.push({ id: r.id, date: r.date, amount: money(applied) });
        bill.remaining -= applied;
        debt -= applied;
        left -= applied;
        if (bill === s) break;
        if (!bill.remaining) firstUnpaid++;
      }
      credit += left;
    }
    s.billed = money(s.remaining);
    s.totalAtClose = money(debt - credit);
    if (openingAt !== undefined && s.close < openingAt && s.reported) {
      // Historical totals predate the snapshot. Do not recreate debt already paid before setup.
      s.totalAtClose = s.reported.amount;
      continue;
    }
    // An issuer total includes any carry-over. Only fill the shortfall for payment
    // allocation and alerts. Backfilled entries replace it on the next rebuild.
    if (s.reported && s.close < now && cents(s.reported.amount) > debt) {
      add(s, cents(s.reported.amount) - debt + credit);
    }
  }
  // EMI principal not billed yet: owed and using the limit, but on no bill
  const locked = plans.reduce((n, p) => n + cents(lockedPrincipal(p, now)), 0);
  debt += locked;
  let overdue = 0, payable = 0, unbilled = 0;
  for (const s of ordered) {
    if (s.close >= now) unbilled += s.remaining;
    else if (now > s.due) overdue += s.remaining;
    else payable += s.remaining;
    s.remaining = money(s.remaining);
  }
  const statements = ordered.filter(s => s.close < now && (s.billed || s.reported)).reverse();
  // A bank transfer can satisfy one issuer receipt, even when SMS arrive in reverse order.
  const payments = history.filter(r => r.type === 'transfer' && r.to_account_id === card.id && r.account_id);
  const used = new Set<string>();
  const receipts = events.filter(e => e.kind === 'receipt').filter(e => {
    const matches = payments.filter(r => !used.has(r.id) && cents(r.amount) === cents(e.amount) && Math.abs(r.date - e.date) <= 2 * 86400000);
    if (matches.length !== 1) return true;
    used.add(matches[0].id);
    return false;
  });
  return { card, statements, history: history.reverse(), next, cycleStart, nextDue: cycles.get(next)?.due ?? dueAt(next, card.payment_day || 27), receipts, overdue: money(overdue), payable: money(payable),
    sharedLimit: card.credit_limit ?? null, sharedUsed: money(debt), sharedNames: [] as string[],
    unbilled: money(unbilled), liability: money(debt), advance: money(credit), emiLocked: money(locked),
    available: card.credit_limit ? money(cents(card.credit_limit) - debt + credit) : null };
}

export type CardLedger = ReturnType<typeof cardLedger>;

export async function loadCards(db: SQLiteDatabase, now = Date.now()) {
  const cards = await db.getAllAsync<Account>("SELECT * FROM accounts WHERE type='card' AND (archived=0 OR shared_limit_id IS NOT NULL) ORDER BY sort, created_at");
  const ledgers = await Promise.all(cards.map(async card => {
    const rows = await db.getAllAsync<Row>(
      `SELECT t.id,t.date,t.type,t.account_id,t.to_account_id,t.amount,t.merchant,t.note,b.name bank_destination,
       t.coupon_discount,t.coupon_name,(SELECT nickname || ' · ' || person FROM card_users WHERE id=t.card_user_id) card_user_name
       FROM transactions t LEFT JOIN accounts b ON t.type='transfer' AND b.id=t.to_account_id AND b.type='bank'
       WHERE (t.account_id=? OR (t.type='transfer' AND t.to_account_id=?)) AND t.date<=? ORDER BY t.date,t.created_at`,
      [card.id, card.id, now]);
    const events = await db.getAllAsync<CardEvent>('SELECT * FROM card_events WHERE account_id=? AND dismissed=0 ORDER BY date', [card.id]);
    const plans = await db.getAllAsync<CardEmiPlan>('SELECT * FROM card_emis WHERE account_id=?', [card.id]);
    return cardLedger(card, rows, events, now, plans);
  }));
  const groups = new Map<string, CardLedger[]>();
  for (const ledger of ledgers) {
    const id = ledger.card.shared_limit_id || ledger.card.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(ledger);
  }
  for (const [id, members] of groups) {
    if (members.length < 2) continue;
    const limit = members.find(l => l.card.id === id)?.card.credit_limit;
    if (!limit) continue;
    const used = members.reduce((n, m) => n + cents(m.liability), 0);
    for (const m of members) {
      m.sharedLimit = limit;
      m.sharedUsed = money(used);
      m.sharedNames = members.map(x => x.card.name + (x.card.archived ? ' (hidden)' : ''));
      m.available = money(cents(limit) - used + cents(m.advance));
    }
  }
  return ledgers.filter(l => !l.card.archived);
}

/** The latest statement close on or before `now` (the end of that statement day). */
export function lastClosing(now: number, day: number) {
  const close = closingAt(now, day);
  return close <= now ? close : closingAt(dayjs(close).subtract(1, 'month').startOf('month').valueOf(), day);
}

/**
 * A card added after its latest statement that is not paid yet: that bill (part of what was owed when it was added)
 * becomes that statement, due on the card's due day, instead of waiting as unbilled for the next one. Same as the
 * issuer's statement SMS would do.
 */
export async function saveOpeningBill(db: SQLiteDatabase, card: Pick<Account, 'id' | 'statement_day' | 'payment_day'>, amount: number, now = Date.now()) {
  const close = lastClosing(now, card.statement_day || 7);
  await saveCardEvent(db, { id: 'manual-' + card.id + '-' + close, account_id: card.id, kind: 'statement', date: close, due: dueAt(close, card.payment_day || 27), amount, minimum: null });
  return close;
}

export async function saveCardEvent(db: SQLiteDatabase, e: CardEvent) {
  await db.runAsync(
    `INSERT INTO card_events(id,account_id,kind,date,amount,minimum,due) VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET amount=excluded.amount,minimum=excluded.minimum,due=excluded.due,date=excluded.date`,
    [e.id, e.account_id, e.kind, e.date, e.amount, e.minimum ?? null, e.due ?? null]);
  bumpData();
}

export async function saveCardSettings(db: SQLiteDatabase, id: string, day: number, due: number, limit: number, alerts: boolean) {
  if (![day, due].every(n => Number.isInteger(n) && n >= 1 && n <= 31)) throw new Error('Choose days from 1 to 31');
  if (!Number.isFinite(limit) || limit < 0) throw new Error('Enter a valid credit limit');
  const current = await db.getFirstAsync<Account>('SELECT * FROM accounts WHERE id=?', [id]);
  if (current?.cycle_end != null && day !== dayjs(current.cycle_end).date()) throw new Error('Change the billing cycle in Accounts.');
  if (current?.shared_limit_id && limit) throw new Error('Edit the limit on the primary card.');
  if (!limit && !current?.shared_limit_id) {
    if (current?.share_bank_limit) throw new Error('Turn off bank-wide sharing before clearing the limit.');
    await checkLimitOwner(db, id);
  }
  await db.runAsync("UPDATE accounts SET statement_day=?, payment_day=?, credit_limit=?, card_alerts=? WHERE id=? AND type='card'",
    [day, due, limit || null, alerts ? 1 : 0, id]);
  bumpData();
}
