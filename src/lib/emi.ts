/**
 * Loan / EMI maths (reducing balance, monthly EMI). Pure: no React Native imports (Node tests use it).
 *   EMI = P·r·(1+r)^n / ((1+r)^n − 1), r = yearly rate / 12 / 100
 */

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Monthly EMI for a loan of `principal` at `yearlyRate` % for `months` months (0 % = principal / months). */
export function emiFor(principal: number, yearlyRate: number, months: number): number {
  if (!(principal > 0) || !(months > 0)) return 0;
  const r = (yearlyRate || 0) / 1200;
  if (r <= 0) return round2(principal / months);
  const f = Math.pow(1 + r, months);
  return round2((principal * r * f) / (f - 1));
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
  if (!(principal > 0) || !(emi > 0) || !(months > 0) || emi * months <= principal + 0.005) return 0;
  let lo = 0;
  let hi = 100;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (emiFor(principal, mid, months) > emi) hi = mid;
    else lo = mid;
  }
  return Math.round(((lo + hi) / 2) * 100) / 100;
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
  const a = new Date(firstDue);
  const b = new Date(now);
  let n = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  if (b.getDate() >= a.getDate()) n += 1;
  return Math.max(0, n);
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
};

/** Everything the EMI card shows. */
export function loanInfo(l: { emi: number; months: number; paid: number; principal?: number | null; yearlyRate?: number | null }): LoanInfo {
  const months = Math.max(0, Math.round(l.months));
  const paid = Math.min(months, Math.max(0, Math.round(l.paid)));
  const totalCost = round2(l.emi * months);
  const principal = l.principal && l.principal > 0 ? l.principal : null;
  const rate = l.yearlyRate ?? (principal ? rateForEmi(principal, l.emi, months) : 0);
  const outstanding = principal ? (paid >= months ? 0 : outstandingAfter(principal, rate, l.emi, paid)) : null;
  const paidSoFar = round2(l.emi * paid);
  return {
    emi: l.emi,
    months,
    paid,
    left: months - paid,
    totalCost,
    totalInterest: principal ? Math.max(0, round2(totalCost - principal)) : 0,
    paidSoFar,
    remaining: round2(l.emi * (months - paid)),
    outstanding,
    interestPaid: principal && outstanding != null ? Math.max(0, round2(paidSoFar - (principal - outstanding))) : null,
    progress: months ? paid / months : 0,
    done: months > 0 && paid >= months,
  };
}
