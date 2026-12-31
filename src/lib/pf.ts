/**
 * Provident fund figures (pure): financial years (April–March), EPF-style interest (on each month's closing balance at
 * rate / 1200, credited once after 31 March), year summaries and a retirement projection. Amounts in rupees; worked in
 * paise so totals do not drift.
 */
import dayjs from 'dayjs';
import type { PFEntry } from '@/db/extra';

const p = (n: number) => Math.round(n * 100);
const r = (paise: number) => Math.round(paise) / 100;
/** + for money into PF, − for a withdrawal. */
const signed = (e: Pick<PFEntry, 'kind' | 'amount'>) => (e.kind === 'withdrawal' ? -p(e.amount) : p(e.amount));

/** The financial year an entry falls in, by its starting year (10 Feb 2027 → 2026 = FY 2026-27). */
export const fyOf = (ms: number) => {
  const d = dayjs(ms);
  return d.month() >= 3 ? d.year() : d.year() - 1;
};
export const fyLabel = (fy: number) => `FY ${fy}-${String((fy + 1) % 100).padStart(2, '0')}`;
export const fyStart = (fy: number) => dayjs(new Date(fy, 3, 1)).valueOf();
/** The last moment of 31 March that ends the year. */
export const fyEnd = (fy: number) => dayjs(new Date(fy + 1, 2, 31)).endOf('day').valueOf();

export function pfBalance(rows: Pick<PFEntry, 'kind' | 'amount'>[]) {
  return r(rows.reduce((n, e) => n + signed(e), 0));
}

/**
 * EPF interest of a financial year: opening balance (everything before 1 April) plus each month's money in / out,
 * summed month by month at the month's close, × rate / 1200. Interest entries dated in that year are not counted (the
 * interest is what they are). `now` inside the year: the months still to come use the balance as it is now.
 */
export function fyInterest(rows: Pick<PFEntry, 'kind' | 'amount' | 'date'>[], fy: number, rate: number) {
  const start = fyStart(fy);
  let bal = rows.filter((e) => e.date < start).reduce((n, e) => n + signed(e), 0);
  let sum = 0;
  for (let m = 0; m < 12; m++) {
    const from = dayjs(start).add(m, 'month').valueOf();
    const to = dayjs(start).add(m + 1, 'month').valueOf();
    bal += rows.filter((e) => e.kind !== 'interest' && e.date >= from && e.date < to).reduce((n, e) => n + signed(e), 0);
    sum += Math.max(bal, 0);
  }
  return r((sum * rate) / 1200);
}

export type FySummary = { fy: number; label: string; opening: number; employee: number; employer: number; interest: number; withdrawal: number; openingEntry: number; closing: number; count: number };

/** Every financial year with entries, newest first: what came in by kind, what went out, opening and closing balance. */
export function fySummaries(rows: Pick<PFEntry, 'kind' | 'amount' | 'date'>[]): FySummary[] {
  const years = [...new Set(rows.map((e) => fyOf(e.date)))].sort((a, b) => a - b);
  let carry = 0;
  const out: FySummary[] = [];
  for (const fy of years) {
    const list = rows.filter((e) => fyOf(e.date) === fy);
    const sum = (k: PFEntry['kind']) => list.filter((e) => e.kind === k).reduce((n, e) => n + p(e.amount), 0);
    const closing = carry + list.reduce((n, e) => n + signed(e), 0);
    out.push({
      fy,
      label: fyLabel(fy),
      opening: r(carry),
      employee: r(sum('employee')),
      employer: r(sum('employer')),
      interest: r(sum('interest')),
      withdrawal: r(sum('withdrawal')),
      openingEntry: r(sum('opening')),
      closing: r(closing),
      count: list.length,
    });
    carry = closing;
  }
  return out.reverse();
}

/** Finished financial years (after the first entry, before `now`) with money in PF but no interest entry yet. */
export function missingInterest(rows: Pick<PFEntry, 'kind' | 'amount' | 'date'>[], rate: number, now: number) {
  if (!rows.length) return [];
  const first = fyOf(Math.min(...rows.map((e) => e.date)));
  const out: { fy: number; label: string; estimate: number }[] = [];
  for (let fy = first; fyEnd(fy) < now; fy++) {
    // interest for a year is credited in the next one (EPFO credits it months later): look in both
    const credited = rows.some((e) => e.kind === 'interest' && (fyOf(e.date) === fy || (fyOf(e.date) === fy + 1 && dayjs(e.date).month() < 9)));
    const estimate = fyInterest(rows, fy, rate);
    if (!credited && estimate > 0) out.push({ fy, label: fyLabel(fy), estimate });
  }
  return out;
}

/** Money put in each of the last `months` months (mine + employer), oldest first, for the chart. */
export function monthlyIn(rows: Pick<PFEntry, 'kind' | 'amount' | 'date'>[], now: number, months = 12) {
  const out: { label: string; value: number; mine: number; employer: number }[] = [];
  for (let i = months - 1; i >= 0; i--) {
    const m = dayjs(now).subtract(i, 'month').startOf('month');
    const inMonth = rows.filter((e) => dayjs(e.date).isSame(m, 'month'));
    const mine = inMonth.filter((e) => e.kind === 'employee').reduce((n, e) => n + p(e.amount), 0);
    const employer = inMonth.filter((e) => e.kind === 'employer').reduce((n, e) => n + p(e.amount), 0);
    out.push({ label: m.format('MMM'), value: r(mine + employer), mine: r(mine), employer: r(employer) });
  }
  return out;
}

/** Average monthly money put in over the last 3 months with any (a starting point for the projection). */
export function recentMonthly(rows: Pick<PFEntry, 'kind' | 'amount' | 'date'>[], now: number) {
  const withMoney = monthlyIn(rows, now, 12).filter((m) => m.value > 0).slice(-3);
  return withMoney.length ? r(withMoney.reduce((n, m) => n + p(m.value), 0) / withMoney.length) : 0;
}

export type Projection = { months: number; corpus: number; contributed: number; interest: number; byYear: { year: number; balance: number }[] };

/**
 * PF at retirement: starting balance, `monthly` put in every month (raised by `hike` % every 12 months), interest at
 * `rate` on each month's closing balance credited every 12 months. Rounded to the rupee.
 */
export function projectPF(o: { balance: number; monthly: number; rate: number; hike: number; months: number; startYear: number }): Projection {
  let bal = p(o.balance);
  let monthly = p(o.monthly);
  let sumBal = 0;
  let contributed = 0;
  let interest = 0;
  const byYear: { year: number; balance: number }[] = [];
  const months = Math.max(0, Math.min(Math.round(o.months), 600));
  for (let m = 1; m <= months; m++) {
    bal += monthly;
    contributed += monthly;
    sumBal += bal;
    if (m % 12 === 0 || m === months) {
      const credit = Math.round((sumBal * o.rate) / 1200);
      bal += credit;
      interest += credit;
      sumBal = 0;
      byYear.push({ year: o.startYear + Math.ceil(m / 12), balance: Math.round(bal / 100) });
    }
    if (m % 12 === 0) monthly = Math.round(monthly * (1 + o.hike / 100));
  }
  return { months, corpus: Math.round(bal / 100), contributed: Math.round(contributed / 100), interest: Math.round(interest / 100), byYear };
}
