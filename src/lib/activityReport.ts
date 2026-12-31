import type { SQLiteDatabase } from 'expo-sqlite';
import { listRecurring, pocketSummary } from '@/db/repo';
import { loadCards } from './creditCard';
import { emiSchedule, loanInfo, loanStatus } from './emi';
import { roundMoney, type Period } from './format';

type Window = Pick<Period, 'from' | 'to'>;
const empty = () => ({
  purchases: 0, repayments: 0, credits: 0, emi: 0, principal: 0, interest: 0, unsplit: 0,
  pocketIn: 0, pocketOut: 0, lent: 0, returned: 0,
});
export type ActivityTotals = ReturnType<typeof empty>;

export const activityFields = [
  ['purchases', 'Card charges'], ['repayments', 'Card payments'], ['credits', 'Card credits'],
  ['emi', 'EMIs paid'], ['principal', 'EMI principal'], ['interest', 'EMI interest'], ['unsplit', 'EMI unsplit'],
  ['pocketIn', 'Pocket added'], ['pocketOut', 'Taken out'], ['lent', 'Lent from Pocket'], ['returned', 'Back to Pocket'],
] as const;

type Movement = {
  date: number; amount: number; purchase: number; repayment: number; credit: number;
  loan: string | null; due: number | null; pocket: string | null; reminder: number;
};

/** Independent views of the same movements. A card EMI belongs to both views. */
export async function activityTotals(db: SQLiteDatabase, windows: Window[]): Promise<ActivityTotals[]> {
  if (!windows.length) return [];
  const from = Math.min(...windows.map(w => w.from));
  const to = Math.max(...windows.map(w => w.to));
  const rows = await db.getAllAsync<Movement>(
    // a charge = anything that adds to the card debt: purchases, and money sent out of the card (friends' split
    // shares, money lent from the card, card → bank)
    `SELECT t.date, t.amount, (t.type='expense' OR t.type='transfer') AND a.type='card' AS purchase, t.type='income' AND a.type='card' AS credit,
            t.type='transfer' AND dest.type='card' AND t.account_id IS NOT NULL AS repayment,
            r.id AS loan, t.recurring_due AS due, NULL AS pocket, 0 AS reminder
       FROM transactions t
       LEFT JOIN accounts a ON a.id=t.account_id
       LEFT JOIN accounts dest ON dest.id=t.to_account_id
       LEFT JOIN recurring r ON r.id=t.recurring_id AND r.kind='emi'
      WHERE t.date>=? AND t.date<? AND
        ((t.type='expense' AND r.id IS NOT NULL) OR (a.type='card' AND t.type IN ('expense','income','transfer')) OR
         (t.type='transfer' AND dest.type='card' AND t.account_id IS NOT NULL))
     UNION ALL
     SELECT date, amount, 0, 0, 0, NULL, NULL, kind, id GLOB 'pl-*'
       FROM pocket WHERE account_id IS NULL AND date>=? AND date<?`,
    [from, to, from, to]);
  const loans = rows.some(r => r.loan) ? await listRecurring(db) : [];
  const schedules = new Map<string, Map<number, ReturnType<typeof emiSchedule>[number]>>();
  for (const id of new Set(rows.map(r => r.loan))) {
    if (!id) continue;
    const l = loans.find(b => b.id === id);
    if (!l?.first_due || !l.loan_amount || !l.tenure_months) continue;
    const schedule = emiSchedule({ firstDue: l.first_due, principal: l.loan_amount, emi: l.amount, months: l.tenure_months, yearlyRate: l.interest_rate });
    schedules.set(id, new Map(schedule.map(s => [s.due, s])));
  }
  return windows.map(w => {
    const result = empty();
    for (const row of rows) {
      if (row.date < w.from || row.date >= w.to) continue;
      if (row.purchase) result.purchases += row.amount;
      if (row.credit) result.credits += row.amount;
      if (row.repayment) result.repayments += row.amount;
      if (row.loan) {
        result.emi += row.amount;
        const s = schedules.get(row.loan)?.get(row.due ?? -1);
        if (s && s.emi === row.amount && s.principal != null && s.interest != null) {
          result.principal += s.principal;
          result.interest += s.interest;
        } else result.unsplit += row.amount;
      }
      if (row.pocket) {
        const incoming = row.pocket === 'in';
        result[incoming ? 'pocketIn' : 'pocketOut'] += row.amount;
        if (row.reminder) result[incoming ? 'returned' : 'lent'] += row.amount;
      }
    }
    for (const key of Object.keys(result) as (keyof ActivityTotals)[]) result[key] = roundMoney(result[key]);
    return result;
  });
}

/** These balances are current, independent of the report's selected dates. */
export async function currentBalances(db: SQLiteDatabase, now = Date.now()) {
  const [cards, bills, pocket, reminders] = await Promise.all([
    loadCards(db, now), listRecurring(db), pocketSummary(db),
    db.getFirstAsync<{ due: number }>("SELECT COALESCE(SUM(amount-returned),0) due FROM lendings WHERE id GLOB 'pl-*' AND settled_at IS NULL"),
  ]);
  let remaining = 0, late = 0;
  for (const b of bills) {
    if (b.kind !== 'emi' || !b.active) continue;
    const s = loanStatus(b, now);
    const info = loanInfo({ emi: b.amount, months: s.months, paid: s.paid, paidIndices: s.paidIndices, principal: b.loan_amount, yearlyRate: b.interest_rate });
    remaining += info.remaining;
    late += s.overdue === info.left ? info.remaining : b.amount * s.overdue;
  }
  const sum = (key: 'unbilled' | 'payable' | 'overdue') => roundMoney(cards.reduce((n, c) => n + c[key], 0));
  return { unbilled: sum('unbilled'), payable: sum('payable'), overdue: sum('overdue'),
    remaining: roundMoney(remaining), late: roundMoney(late), pocket: pocket.total, collect: roundMoney(reminders?.due ?? 0) };
}
