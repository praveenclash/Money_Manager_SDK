import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import dayjs from 'dayjs';
import type { SQLiteDatabase } from 'expo-sqlite';
import { listBudgets } from '@/db/repo';
import type { Recurring } from '@/db/types';
import type { ImportResult } from './smsImport';
import { formatMoney, monthPeriod } from './format';
import { getSettings } from '@/store/settings';

const CHANNEL = 'money';

export async function configureNotifications() {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  });
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(CHANNEL, {
      name: 'Money alerts',
      // eslint-disable-next-line import/namespace -- re-exported enum; tsc verifies it
      importance: Notifications.AndroidImportance.DEFAULT,
    });
  }
}

export async function ensureNotificationPermission(): Promise<boolean> {
  const cur = await Notifications.getPermissionsAsync();
  if (cur.granted) return true;
  if (!cur.canAskAgain) return false;
  const next = await Notifications.requestPermissionsAsync();
  return next.granted;
}

export async function notifyNow(title: string, body: string) {
  try {
    await Notifications.scheduleNotificationAsync({ content: { title, body }, trigger: null });
  } catch (e) {
    console.warn('notifyNow', e);
  }
}

export async function scheduleDailyReminder(hour: number): Promise<string | null> {
  if (!(await ensureNotificationPermission())) return null;
  return Notifications.scheduleNotificationAsync({
    content: { title: 'Log today’s spends 📝', body: 'Cash spends are not in SMS — add them in 10 seconds.' },
    trigger: { type: Notifications.SchedulableTriggerInputTypes.DAILY, hour, minute: 0, channelId: CHANNEL },
  });
}

export async function cancelNotification(id: string | null | undefined) {
  if (!id) return;
  try {
    await Notifications.cancelScheduledNotificationAsync(id);
  } catch {
    // already gone
  }
}

/** Every scheduled reminder (daily, bills, money reminders): used by Reset app. */
export async function cancelAllNotifications() {
  try {
    await Notifications.cancelAllScheduledNotificationsAsync();
  } catch {
    // nothing scheduled / not supported
  }
}

/** Reminder at 9 AM, `remind_days_before` days before the bill's next date. */
export async function scheduleBillReminder(r: Pick<Recurring, 'title' | 'amount' | 'next_date' | 'remind_days_before'>): Promise<string | null> {
  const at = dayjs(r.next_date).subtract(r.remind_days_before, 'day').hour(9).minute(0).second(0);
  if (at.isBefore(dayjs())) return null;
  if (!(await ensureNotificationPermission())) return null;
  const currency = getSettings().currency;
  const when = r.remind_days_before === 0 ? 'today' : `on ${dayjs(r.next_date).format('D MMM')}`;
  return Notifications.scheduleNotificationAsync({
    content: { title: `Bill due: ${r.title}`, body: `${formatMoney(r.amount, currency)} is due ${when}.` },
    trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: at.toDate(), channelId: CHANNEL },
  });
}

/** Opened when the user taps a money reminder. */
export const LEND_NOTIFY_URL = '/lent';

/** `Collect ₹500 from Ravi` at the chosen time. Null when the time has passed or notifications are off. */
export async function scheduleLendReminder(l: { person: string; amount: number; returned: number; note: string | null; remind_at: number | null }): Promise<string | null> {
  if (!l.remind_at || l.remind_at <= Date.now()) return null;
  if (!(await ensureNotificationPermission())) return null;
  const currency = getSettings().currency;
  const due = formatMoney(l.amount - l.returned, currency);
  try {
    return await Notifications.scheduleNotificationAsync({
      content: {
        title: `Collect ${due} from ${l.person}`,
        body: l.note ? `Note: ${l.note}` : 'Money you lent. Tap to mark it received.',
        data: { url: LEND_NOTIFY_URL },
      },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(l.remind_at), channelId: CHANNEL },
    });
  } catch (e) {
    console.warn('scheduleLendReminder', e);
    return null;
  }
}

/**
 * After new expenses: alert once per budget per period at 80% and at 100%.
 * Sent levels are remembered in the settings table (key budget_alerts_sent).
 */
export async function checkBudgetAlerts(db: SQLiteDatabase) {
  const s = getSettings();
  if (!s.budgetAlerts) return;
  const p = monthPeriod(dayjs(), s.monthStartDay);
  const budgets = await listBudgets(db, p.from, p.to);
  if (!budgets.length) return;

  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key = 'budget_alerts_sent'");
  const sent: Record<string, number> = row?.value ? JSON.parse(row.value) : {};
  let changed = false;

  for (const b of budgets) {
    if (b.amount <= 0) continue;
    const ratio = b.spent / b.amount;
    const level = ratio >= 1 ? 100 : ratio >= 0.8 ? 80 : 0;
    const key = `${b.id}:${p.short}`;
    if (!level || (sent[key] ?? 0) >= level) continue;
    sent[key] = level;
    changed = true;
    const name = b.category_name ?? 'Monthly';
    await notifyNow(
      level === 100 ? `⚠️ ${name} budget exceeded` : `${name} budget at ${Math.round(ratio * 100)}%`,
      `Spent ${formatMoney(b.spent, s.currency)} of ${formatMoney(b.amount, s.currency)} this month.`,
    );
  }
  if (changed) {
    await db.runAsync(
      "INSERT INTO settings (key, value) VALUES ('budget_alerts_sent', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [JSON.stringify(sent)],
    );
  }
}

/** Opened when the user taps an SMS-import notification. */
export const SMS_NOTIFY_URL = '/sms';

/**
 * Notification after bank SMS were read: what was added, or what waits for review.
 * Returns false when nothing was sent (setting off, no permission, nothing new)
 * so the caller can fall back to an in-app toast.
 */
export async function notifySmsImport(r: ImportResult): Promise<boolean> {
  const s = getSettings();
  if (!s.smsNotify || (!r.added && !r.pending && !r.upcoming && !r.matched)) return false;
  try {
    if (!(await Notifications.getPermissionsAsync()).granted) return false;
  } catch {
    return false;
  }
  const money = (n: number) => formatMoney(n, s.currency);
  const line = (x: ImportResult['addedTxns'][number]) =>
    `${x.type === 'income' ? 'Credited' : 'Spent'} ${money(x.amount)}${x.merchant ? ` · ${x.merchant}` : ''}`;

  let title: string;
  let body: string;
  if (r.added === 1 && r.addedTxns[0]) {
    title = line(r.addedTxns[0]);
    body = 'Added from bank SMS. Tap to see it.';
  } else if (r.added > 1) {
    title = `${r.added} transactions added from SMS`;
    body = r.addedTxns.slice(0, 3).map(line).join('\n') + (r.added > 3 ? `\n+${r.added - 3} more` : '');
  } else if (r.matched) {
    title = r.matched === 1 && r.matchedTxns[0] ? `Matched your entry: ${line(r.matchedTxns[0])}` : `${r.matched} SMS matched your entries`;
    body = 'The bank SMS was linked to what you added, so nothing was added twice.';
  } else if (r.pending) {
    title = r.pending === 1 ? 'Bank SMS waiting for review' : `${r.pending} bank SMS waiting for review`;
    body = 'Tap to check and add them.';
  } else {
    title = 'Upcoming auto-debit detected';
    body = 'Added to Bills & recurring. Tap to see it.';
  }
  if (r.added && r.matched) body += `\n${r.matched} more matched entries you added.`;
  if ((r.added || r.matched) && r.pending) body += `\n${r.pending} more waiting for review.`;
  try {
    await Notifications.scheduleNotificationAsync({
      content: { title, body, data: { url: SMS_NOTIFY_URL } },
      trigger: Platform.OS === 'android' ? { channelId: CHANNEL } : null,
    });
    return true;
  } catch (e) {
    console.warn('notifySmsImport', e);
    return false;
  }
}

/** Opens the screen a tapped notification points to. Returns an unsubscribe function. */
export function onNotificationTap(open: (url: string) => void): () => void {
  const handle = (res: Notifications.NotificationResponse | null) => {
    const url = res?.notification.request.content.data?.url;
    if (typeof url === 'string' && url.startsWith('/')) open(url);
  };
  // the tap that launched the app
  Notifications.getLastNotificationResponseAsync()
    .then((res) => {
      if (!res) return;
      handle(res);
      return Notifications.clearLastNotificationResponseAsync();
    })
    .catch(() => {});
  const sub = Notifications.addNotificationResponseReceivedListener(handle);
  return () => sub.remove();
}
