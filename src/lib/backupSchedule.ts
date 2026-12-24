/**
 * Auto backup schedule: every day / week (on a weekday) / month (on a date) at a time.
 * A backup is due once the latest scheduled time has passed and no backup was made since;
 * missed times (phone off, app closed) catch up the next time the app is open.
 */
import dayjs, { type Dayjs } from 'dayjs';

export type BackupEvery = 'daily' | 'weekly' | 'monthly';

export type BackupPlan = {
  every: BackupEvery;
  /** 0 = Sunday … 6 = Saturday (weekly). */
  weekday: number;
  /** 1–28, or 0 = last day of the month (monthly). */
  monthDay: number;
  hour: number;
  minute: number;
};

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const planFromSettings = (s: {
  driveBackupEvery: BackupEvery;
  driveBackupWeekday: number;
  driveBackupMonthDay: number;
  driveBackupHour: number;
  driveBackupMinute: number;
}): BackupPlan => ({ every: s.driveBackupEvery, weekday: s.driveBackupWeekday, monthDay: s.driveBackupMonthDay, hour: s.driveBackupHour, minute: s.driveBackupMinute });

const at = (d: Dayjs, p: BackupPlan) => d.hour(p.hour).minute(p.minute).second(0).millisecond(0);

/** The plan's day in the month of `d` (clamped: the 28th+ / last day fit short months). */
const monthSlot = (d: Dayjs, p: BackupPlan) => {
  const days = d.daysInMonth();
  return at(d.date(p.monthDay <= 0 ? days : Math.min(p.monthDay, days)), p);
};

/** The latest scheduled time at or before `now`. */
export function lastSlot(p: BackupPlan, now: number): number {
  const n = dayjs(now);
  if (p.every === 'daily') {
    const s = at(n, p);
    return (s.valueOf() > now ? s.subtract(1, 'day') : s).valueOf();
  }
  if (p.every === 'weekly') {
    const s = at(n.day(p.weekday), p);
    return (s.valueOf() > now ? s.subtract(7, 'day') : s).valueOf();
  }
  const s = monthSlot(n, p);
  return (s.valueOf() > now ? monthSlot(n.startOf('month').subtract(1, 'month'), p) : s).valueOf();
}

/** The next scheduled time after `now`. */
export function nextSlot(p: BackupPlan, now: number): number {
  const n = dayjs(now);
  if (p.every === 'daily') {
    const s = at(n, p);
    return (s.valueOf() > now ? s : s.add(1, 'day')).valueOf();
  }
  if (p.every === 'weekly') {
    const s = at(n.day(p.weekday), p);
    return (s.valueOf() > now ? s : s.add(7, 'day')).valueOf();
  }
  const s = monthSlot(n, p);
  return (s.valueOf() > now ? s : monthSlot(n.startOf('month').add(1, 'month'), p)).valueOf();
}

/** A backup is due when none was made since the latest scheduled time. */
export const backupDue = (p: BackupPlan, lastBackup: number, now: number) => lastBackup < lastSlot(p, now);

const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** "Every day at 2:00 AM", "Every Monday at 9:00 PM", "On the 1st of every month at 9:00 PM". */
export function describePlan(p: BackupPlan): string {
  const time = dayjs().hour(p.hour).minute(p.minute).format('h:mm A');
  if (p.every === 'daily') return `Every day at ${time}`;
  if (p.every === 'weekly') return `Every ${WEEKDAYS[p.weekday] ?? 'week'} at ${time}`;
  return `${p.monthDay <= 0 ? 'On the last day' : `On the ${ordinal(p.monthDay)}`} of every month at ${time}`;
}
