import dayjs, { type Dayjs } from 'dayjs';
import type { AccountType, PaymentMode } from '@/db/types';

const nf = (digits: number) => new Intl.NumberFormat('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const nf0 = nf(0);
const nf2 = nf(2);

/** Money is kept to paise: 0.1 + 0.2 → 0.3, 99.999 → 100. */
export function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function formatMoney(
  n: number,
  currency = '₹',
  opts: { sign?: boolean; hide?: boolean; decimals?: boolean } = {},
): string {
  if (opts.hide) return `${currency} ••••`;
  // sums of floats (100.00000000000001, -0.0000001) must not print as ₹100.00 / -₹0.00
  n = roundMoney(n);
  const abs = Math.abs(n);
  const showDecimals = opts.decimals ?? abs % 1 !== 0;
  const body = (showDecimals ? nf2 : nf0).format(abs);
  const sign = n < 0 ? '-' : opts.sign && n > 0 ? '+' : '';
  return `${sign}${currency}${body}`;
}

/** Indian compact: 950, 1.2K, 3.4L, 1.1Cr */
export function compactMoney(n: number, currency = '₹'): string {
  n = roundMoney(n);
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  const fmt = (v: number, s: string) => `${sign}${currency}${v >= 100 ? Math.round(v) : Number(v.toFixed(1))}${s}`;
  if (abs >= 1e7) return fmt(abs / 1e7, 'Cr');
  if (abs >= 1e5) return fmt(abs / 1e5, 'L');
  if (abs >= 1e3) return fmt(abs / 1e3, 'K');
  return `${sign}${currency}${Math.round(abs)}`;
}

export const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);

/** % change from a to b; null when a is 0. */
export const change = (prev: number, curr: number) => (prev > 0 ? ((curr - prev) / prev) * 100 : null);

/**
 * A reporting window. `to` is exclusive (start of the day after the last day).
 * kind 'month' = (salary-)month; kind 'range' = any user-picked dates.
 */
export type Period = { kind: 'month' | 'range'; from: number; to: number; start: Dayjs; label: string; short: string };

/**
 * Budget month that may start on any day (salary-day cycles):
 * startDay = 1 → calendar month; startDay = 25 → 25th to 24th.
 */
export function monthPeriod(anchor: Dayjs, startDay = 1): Period {
  const sd = Math.min(Math.max(1, startDay), 28);
  let start = anchor.date(sd).startOf('day');
  if (anchor.date() < sd) start = start.subtract(1, 'month');
  const end = start.add(1, 'month');
  const label = sd === 1 ? start.format('MMMM YYYY') : `${start.format('D MMM')} – ${end.subtract(1, 'day').format('D MMM YYYY')}`;
  return { kind: 'month', from: start.valueOf(), to: end.valueOf(), start, label, short: start.format('MMM YY') };
}

/** Custom date range, both days inclusive. Dates are swapped if picked backwards. */
export function rangePeriod(fromDay: Dayjs | number, toDay: Dayjs | number): Period {
  let a = dayjs(fromDay).startOf('day');
  let b = dayjs(toDay).startOf('day');
  if (b.isBefore(a)) [a, b] = [b, a];
  const end = b.add(1, 'day');
  const sameYear = a.year() === b.year();
  const sameMonth = sameYear && a.month() === b.month();
  const label = a.isSame(b, 'day')
    ? a.format('ddd, D MMM YYYY')
    : `${a.format(sameYear ? 'D MMM' : 'D MMM YYYY')} – ${b.format('D MMM YYYY')}`;
  const yr = b.year() !== dayjs().year() || !sameYear ? ` '${b.format('YY')}` : '';
  const short = (a.isSame(b, 'day') ? a.format('D MMM') : sameMonth ? `${a.date()}–${b.format('D MMM')}` : `${a.format('D MMM')}–${b.format('D MMM')}`) + yr;
  return { kind: 'range', from: a.valueOf(), to: end.valueOf(), start: a, label, short };
}

/** Number of calendar days in a period. */
export const periodDays = (p: Period) => Math.max(1, Math.round(dayjs(p.to).diff(dayjs(p.from), 'day', true)));

/** Previous / next period: months move by month, ranges move by their own length. */
export function shiftPeriod(p: Period, steps: number, startDay = 1): Period {
  if (p.kind === 'range') {
    const n = periodDays(p) * steps;
    return rangePeriod(dayjs(p.from).add(n, 'day'), dayjs(p.to).subtract(1, 'day').add(n, 'day'));
  }
  return monthPeriod(p.start.add(steps, 'month'), startDay);
}

/** Same period one year earlier (e.g. Dec 2026 → Dec 2025). */
export function lastYearPeriod(p: Period, startDay = 1): Period {
  if (p.kind === 'month') return monthPeriod(p.start.subtract(1, 'year'), startDay);
  return rangePeriod(dayjs(p.from).subtract(1, 'year'), dayjs(p.to).subtract(1, 'day').subtract(1, 'year'));
}

/** File-name-safe version of a period label. */
export const periodSlug = (p: Period) => p.short.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

export type PeriodPreset = { key: string; label: string; make: (now: Dayjs) => Period };

export const PERIOD_PRESETS: PeriodPreset[] = [
  { key: 'today', label: 'Today', make: (n) => rangePeriod(n, n) },
  { key: '7d', label: 'Last 7 days', make: (n) => rangePeriod(n.subtract(6, 'day'), n) },
  { key: '30d', label: 'Last 30 days', make: (n) => rangePeriod(n.subtract(29, 'day'), n) },
  { key: 'week', label: 'This week', make: (n) => rangePeriod(n.startOf('week'), n.endOf('week')) },
  { key: 'lweek', label: 'Last week', make: (n) => rangePeriod(n.subtract(1, 'week').startOf('week'), n.subtract(1, 'week').endOf('week')) },
  { key: 'quarter', label: 'This quarter', make: (n) => rangePeriod(n.month(Math.floor(n.month() / 3) * 3).startOf('month'), n.month(Math.floor(n.month() / 3) * 3 + 2).endOf('month')) },
  { key: '90d', label: 'Last 3 months', make: (n) => rangePeriod(n.subtract(2, 'month').startOf('month'), n.endOf('month')) },
  { key: 'year', label: 'This year', make: (n) => rangePeriod(n.startOf('year'), n.endOf('year')) },
  { key: 'lyear', label: 'Last year', make: (n) => rangePeriod(n.subtract(1, 'year').startOf('year'), n.subtract(1, 'year').endOf('year')) },
];

export const dayLabel = (ms: number) => {
  const d = dayjs(ms);
  if (d.isSame(dayjs(), 'day')) return 'Today';
  if (d.isSame(dayjs().subtract(1, 'day'), 'day')) return 'Yesterday';
  return d.format(d.isSame(dayjs(), 'year') ? 'ddd, D MMM' : 'ddd, D MMM YYYY');
};

export const timeLabel = (ms: number) => dayjs(ms).format('h:mm A');

export const PAYMENT_MODES = [
  { key: 'upi', label: 'UPI', icon: 'qrcode-scan' },
  { key: 'card', label: 'Card', icon: 'credit-card-outline' },
  { key: 'netbanking', label: 'Net banking', icon: 'bank-transfer' },
  { key: 'cash', label: 'Cash', icon: 'cash' },
  { key: 'other', label: 'Other', icon: 'dots-horizontal-circle-outline' },
] as const;

export const paymentModeLabel = (k: string) => PAYMENT_MODES.find((m) => m.key === k)?.label ?? 'Other';

export function paymentModesFor(type?: AccountType) {
  return PAYMENT_MODES.filter(({ key }) => {
    if (type === 'cash') return key === 'cash';
    if (type === 'wallet') return key === 'upi' || key === 'other';
    if (type === 'card') return key === 'card' || key === 'upi' || key === 'other';
    return type !== 'bank' || key !== 'cash';
  });
}

const BANK_ALIASES: [RegExp, string][] = [
  [/\bstate bank\b|\bsbi\b/, 'sbi'],
  [/\bindian overseas\b|\biob\b/, 'iob'],
  [/\bunion bank\b/, 'union'],
  [/\bcentral bank\b/, 'cbi'],
  [/\bbank of india\b|\bboi\b/, 'boi'],
  [/\bbank of baroda\b|\bbob\b/, 'bob'],
  [/\bpunjab national\b|\bpnb\b/, 'pnb'],
  [/\bindian bank\b/, 'indianbank'],
  [/\bhdfc\b/, 'hdfc'],
  [/\bicici\b/, 'icici'],
  [/\baxis\b/, 'axis'],
  [/\bkotak\b/, 'kotak'],
  [/\bidfc\b/, 'idfc'],
  [/\byes bank\b/, 'yes'],
  [/\bindusind\b/, 'indusind'],
  [/\bamerican express\b|\bamex\b/, 'amex'],
  [/\bstandard chartered\b/, 'sc'],
  [/\bcanara\b/, 'canara'],
  [/\bfederal\b/, 'federal'],
  [/\bhsbc\b/, 'hsbc'],
  [/\brbl\b/, 'rbl'],
  [/\bau small\b|\bau bank\b/, 'au'],
];

/** Every bank a text names ("…towards your SBI Card" → sbi). */
export function banksIn(text: string) {
  const s = ' ' + text.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  return new Set(BANK_ALIASES.filter(([re]) => re.test(s)).map(([, key]) => key));
}

/** One key per bank however it is written: "SBI Card", "State Bank of India", " sbi" → "sbi" ('' = no bank). */
export function bankKey(name?: string | null) {
  const s = ' ' + (name ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  for (const [re, key] of BANK_ALIASES) if (re.test(s)) return key;
  return s.replace(/\b(credit|debit|cards?|bank|ltd|limited|of|india|the)\b/g, ' ').replace(/\s+/g, '');
}

export function paymentForAccount(type?: AccountType, choice?: PaymentMode | null): PaymentMode {
  if (choice && paymentModesFor(type).some(m => m.key === choice)) return choice;
  return type === 'cash' ? 'cash' : type === 'card' ? 'card' : 'upi';
}

export function transferMode(type?: AccountType): PaymentMode {
  return type === 'card' ? 'card' : type === 'cash' ? 'cash' : type === 'wallet' ? 'other' : 'netbanking';
}

/** Small stable string hash (FNV-1a, 32-bit) → hex. */
export function hashString(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + s.length.toString(16);
}

/** Inclusive of today, exclusive of the next cycle. */
export const spendingDaysLeft = (to: number, now: number) => Math.max(1, dayjs(to).diff(dayjs(now).startOf('day'), 'day'));

export function trendPeriods(period: Period, size: number, startDay: number) {
  const last = monthPeriod(dayjs(period.to - 1), startDay);
  return Array.from({ length: size }, (_, i) => {
    const p = shiftPeriod(last, i + 1 - size, startDay);
    return { ...p, to: Math.min(p.to, period.to) };
  });
}
