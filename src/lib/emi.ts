/**
 * Loan / EMI maths (reducing balance, monthly EMI). Pure: no React Native imports (Node tests use it).
 *   EMI = P·r·(1+r)^n / ((1+r)^n − 1), r = yearly rate / 12 / 100
 */
import dayjs from 'dayjs';
import type { Recurring } from '@/db/types';

export const MAX_EMI_MONTHS = 1200;

/** Reconcile the final paise when principal / months rounds to a regular zero-interest EMI. */
export function finalAdjustment(principal: number | null | undefined, emi: number, months: number) {
  if (!principal || !months || round2(principal / months) !== round2(emi)) return 0;
  return round2(principal - round2(emi * months));
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Monthly EMI for a loan of `principal` at `yearlyRate` % for `months` months (0 % = principal / months). */
export function emiFor(principal: number, yearlyRate: number, months: number): number {
  if (!(principal > 0) || !(months > 0)) return 0;
  const r = (yearlyRate || 0) / 1200;
  if (r <= 0) return round2(principal / months);
  return round2(principal * r / -Math.expm1(-months * Math.log1p(r)));
}

/** Principal still owed after `paid` EMIs (never below 0). */
export function outstandingAfter(principal: number, yearlyRate: number, emi: number, paid: number): number {
  if (!(principal > 0)) return 0;
  const r = (yearlyRate || 0) / 1200;
  if (r <= 0) return Math.max(0, round2(principal - emi * paid));
  const f = Math.pow(1 + r, paid);
  return Math.max(0, round2(principal * f - (emi * (f - 1)) / r));
}

/**
 * The yearly rate that gives this EMI (when the bank told the EMI but not the rate). 0 when the EMI does not
 * cover the principal; bisection, good to 0.01 %.
 */
export function rateForEmi(principal: number, emi: number, months: number): number {
  return Math.round(solveRate(principal, emi, months) * 100) / 100;
}

/** rateForEmi, not rounded (the schedule uses it, so it ends at 0 to the paisa). */
function solveRate(principal: number, emi: number, months: number): number {
  if (!(principal > 0) || !(emi > 0) || !(months > 0) || emi * months <= principal + 0.005) return 0;
  const exact = (rate: number) => {
    const x = rate / 1200;
    if (x <= 0) return principal / months;
    return principal * x / -Math.expm1(-months * Math.log1p(x));
  };
  let lo = 0;
  let hi = Math.max(100, 1200 * emi / principal);
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (exact(mid) > emi) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Use the stated rate when it gives the same EMI to the paise, otherwise use the
 * rate your EMI works out to (the bank's EMI can include insurance / fees). Card and schedule both use it, so they
 * always add up to EMI × months.
 */
export function effectiveRate(principal: number | null | undefined, emi: number, months: number, stated?: number | null): number {
  if (!principal || !(principal > 0) || finalAdjustment(principal, emi, months)) return 0;
  if (stated != null && stated >= 0 && Math.abs(emiFor(principal, stated, months) - emi) < 0.005) return stated;
  return solveRate(principal, emi, months);
}

type Amort = { principal: number; interest: number; balance: number };

/**
 * Reducing-balance rows. Each EMI pays the month's interest first, the rest cuts the principal; the last EMI clears
 * what is left, so principal adds up to the loan and principal + interest to EMI × months.
 */
function amortize(principal: number, rate: number, emi: number, months: number): Amort[] {
  // Project each balance directly. Feeding rounded monthly interest back into
  // the next month compounds paise errors over long tenures.
  const log = Math.log1p(rate / 1200);
  const factor = -Math.expm1(-months * log);
  const original = Math.round(principal * 100);
  const regular = Math.round(emi * 100);
  const last = regular + Math.round(finalAdjustment(principal, emi, months) * 100);
  let left = original;
  const rows: Amort[] = [];
  for (let i = 0; i < months; i++) {
    const remaining = months - i - 1;
    const payment = remaining ? regular : last;
    const target = factor ? Math.round(original * -Math.expm1(-remaining * log) / factor) : left - payment;
    const capacity = remaining ? (remaining - 1) * regular + last : 0;
    const balance = Math.max(0, left - payment, Math.min(left, target, capacity));
    const part = left - balance;
    rows.push({ principal: part / 100, interest: (payment - part) / 100, balance: balance / 100 });
    left = balance;
  }
  return rows;
}

/** "3 years 6 months" / "18 months" / "1 year". */
export function tenureText(months: number): string {
  if (!(months > 0)) return '';
  const y = Math.floor(months / 12);
  const m = months % 12;
  const ys = y ? `${y} year${y > 1 ? 's' : ''}` : '';
  const ms = m ? `${m} month${m > 1 ? 's' : ''}` : '';
  return y && m ? `${ys} ${ms}` : ys || ms;
}

/** Whole EMI dates from the first EMI up to `now` (both included): a loan already running when it is added. */
export function emisDueBy(firstDue: number, now: number): number {
  if (firstDue > now) return 0;
  const a = dayjs(firstDue);
  const b = dayjs(now);
  const n = (b.year() - a.year()) * 12 + b.month() - a.month();
  return n + Number(emiDueDate(firstDue, n) <= now);
}

/** Due date of EMI number `index` + 1 (0 = the first EMI): same day every month, 31st → 28 Feb → 31 Mar. */
export function emiDueDate(firstDue: number, index: number): number {
  const first = dayjs(firstDue);
  const d = first.add(Math.max(0, index), 'month');
  return d.date(Math.min(first.date(), d.daysInMonth())).valueOf();
}

export function installmentAmount(r: Recurring) {
  if (r.kind !== 'emi' || !r.first_due || !r.tenure_months || r.next_date !== emiDueDate(r.first_due, r.tenure_months - 1)) return r.amount;
  return round2(r.amount + finalAdjustment(r.loan_amount, r.amount, r.tenure_months));
}

export function installmentNumber(r: Pick<Recurring, 'first_due' | 'next_date' | 'paid_count'>) {
  return r.first_due ? Math.max(1, emisDueBy(r.first_due, r.next_date)) : (r.paid_count ?? 0) + 1;
}

export type ScheduleRow = {
  /** 1-based EMI number */
  n: number;
  due: number;
  emi: number;
  /** principal / interest inside this EMI (null when the loan amount is not known) */
  principal: number | null;
  interest: number | null;
  /** principal still owed after this EMI */
  balance: number | null;
};

/** Month-by-month EMI schedule (reducing balance). Without the loan amount only the dates and EMIs are known. */
export function emiSchedule(l: { emi: number; months: number; firstDue: number; principal?: number | null; yearlyRate?: number | null }): ScheduleRow[] {
  const months = Number.isFinite(l.months) ? Math.min(MAX_EMI_MONTHS, Math.max(0, Math.round(l.months))) : 0;
  const principal = l.principal && l.principal > 0 ? l.principal : null;
  const am = principal ? amortize(principal, effectiveRate(principal, l.emi, months, l.yearlyRate), l.emi, months) : [];
  return Array.from({ length: months }, (_, i) => ({
    n: i + 1,
    due: emiDueDate(l.firstDue, i),
    emi: i === months - 1 ? round2(l.emi + finalAdjustment(principal, l.emi, months)) : l.emi,
    principal: am[i]?.principal ?? null,
    interest: am[i]?.interest ?? null,
    balance: am[i]?.balance ?? null,
  }));
}

export type LoanInfo = {
  emi: number;
  months: number;
  paid: number;
  left: number;
  /** EMI × months */
  totalCost: number;
  /** total cost − loan amount (0 when the loan amount is not known) */
  totalInterest: number;
  paidSoFar: number;
  remaining: number;
  /** principal still owed after the EMIs paid (null when the loan amount is not known) */
  outstanding: number | null;
  /** interest inside the EMIs already paid */
  interestPaid: number | null;
  progress: number;
  done: boolean;
  /** down payment (0 when not given) */
  down: number;
  /** what it cost: loan amount + down payment (null when the loan amount is not known) */
  price: number | null;
  /** all you pay for it: down payment + every EMI */
  totalPay: number;
  /** the yearly rate the schedule runs at (null when the loan amount is not known) */
  rate: number | null;
  /** the stated rate does not give this EMI (the bank's EMI has more in it): `rate` is what the EMI works out to */
  rateDiffers: boolean;
};

/** Everything the EMI card shows. */
export function loanInfo(l: { emi: number; months: number; paid: number; paidIndices?: ReadonlySet<number>; principal?: number | null; yearlyRate?: number | null; down?: number | null }): LoanInfo {
  const months = Number.isFinite(l.months) ? Math.min(MAX_EMI_MONTHS, Math.max(0, Math.round(l.months))) : 0;
  const paid = Math.min(months, Math.max(0, Math.round(l.paid)));
  const totalCost = round2(l.emi * months + finalAdjustment(l.principal, l.emi, months));
  const principal = l.principal && l.principal > 0 ? l.principal : null;
  const rate = principal ? effectiveRate(principal, l.emi, months, l.yearlyRate) : null;
  // the same rows as the schedule, so the card and the schedule always agree
  const am = principal && rate != null ? amortize(principal, rate, l.emi, months) : [];
  const included = (i: number) => l.paidIndices?.has(i) ?? (i < paid);
  const payments = am.filter((_, i) => included(i));
  const outstanding = principal ? round2(principal - payments.reduce((n, x) => n + x.principal, 0)) : null;
  const paidSoFar = round2(l.emi * paid + (included(months - 1) ? finalAdjustment(principal, l.emi, months) : 0));
  const down = l.down && l.down > 0 ? round2(l.down) : 0;
  return {
    emi: l.emi,
    months,
    paid,
    left: months - paid,
    totalCost,
    totalInterest: principal ? Math.max(0, round2(totalCost - principal)) : 0,
    paidSoFar,
    remaining: round2(totalCost - paidSoFar),
    outstanding,
    interestPaid: principal ? round2(payments.reduce((n, x) => n + x.interest, 0)) : null,
    progress: months ? paid / months : 0,
    done: months > 0 && paid >= months,
    down,
    price: principal ? round2(principal + down) : null,
    totalPay: round2(down + totalCost),
    rate: rate == null ? null : Math.round(rate * 100) / 100,
    rateDiffers: !!principal && l.yearlyRate != null && rate !== l.yearlyRate,
  };
}

export type LoanState = 'active' | 'overdue' | 'closed' | 'paused';

/**
 * Where a loan EMI stands today: the next unpaid EMI (number + date), how many EMIs are past their date and not
 * marked paid, the last EMI's date. The EMI card and its schedule both use this.
 */
export function loanStatus(
  b: { tenure_months?: number | null; paid_count?: number | null; first_due?: number | null; next_date: number; active: number; paidDueDates?: number[] },
  now: number,
): { state: LoanState; paid: number; months: number; overdue: number; paidIndices: Set<number>; nextN: number | null; next: number | null; end: number | null } {
  const months = Math.min(MAX_EMI_MONTHS, Math.max(0, b.tenure_months ?? 0));
  const paid = Math.min(months, Math.max(0, b.paid_count ?? 0));
  const first = b.first_due ?? b.next_date;
  const nextIndex = b.first_due ? Math.max(0, emisDueBy(first, b.next_date) - 1) : paid;
  const paidIndices = new Set<number>();
  for (const due of b.paidDueDates ?? []) {
    const i = emisDueBy(first, due) - 1;
    if (i >= 0 && i < months && paidIndices.size < paid) paidIndices.add(i);
  }
  // Existing payments entered as a count precede the payments recorded in Activity.
  for (let i = 0; i < months && paidIndices.size < paid; i++) paidIndices.add(i);
  let overdue = 0;
  if (b.active) {
    const due = Math.min(months, emisDueBy(first, dayjs(now).startOf('day').valueOf() - 1));
    for (let i = nextIndex; i < due; i++) if (!paidIndices.has(i)) overdue++;
  }
  const state: LoanState = months > 0 && paid >= months ? 'closed' : !b.active ? 'paused' : overdue ? 'overdue' : 'active';
  return {
    state,
    paid,
    months,
    overdue,
    paidIndices,
    nextN: paid < months ? nextIndex + 1 : null,
    next: paid < months ? b.next_date : null,
    end: months ? emiDueDate(first, months - 1) : null,
  };
}
