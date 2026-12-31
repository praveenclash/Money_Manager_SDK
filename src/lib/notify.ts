import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import dayjs from 'dayjs';
import type { SQLiteDatabase } from 'expo-sqlite';
import { addDueReminders, addNotification, billNotifId, billRemindAt, getLending, lendNotifId, listBudgets, setLendingNotification } from '@/db/repo';
import type { NotifKind, Recurring } from '@/db/types';
import type { ImportResult } from './smsImport';
import { formatMoney, monthPeriod } from './format';
import { installmentNumber } from './emi';
import { loadCards } from './creditCard';
import { getSettings } from '@/store/settings';

const CHANNEL = 'money';

/** Reconcile only card reminders. A payment, archive or changed due day invalidates the old dates. */
export async function syncCardAlerts(db: SQLiteDatabase, now = Date.now()) {
  if (Platform.OS === 'web') return;
  const scheduled = await scheduledReminderIds();
  if (!scheduled) return;
  const active = await db.getFirstAsync("SELECT 1 FROM accounts WHERE type='card' AND card_alerts=1 AND archived=0");
  const wanted = new Map<string, { at: Date; title: string; url: string }>();
  for (const ledger of active ? await loadCards(db, now) : []) {
    if (!ledger.card.card_alerts) continue;
    const bills = ledger.statements.filter(s => s.remaining > 0).map(({ close, due }) => ({ close, due }));
    if (ledger.unbilled) bills.push({ close: ledger.next, due: ledger.nextDue });
    for (const s of bills) {
      for (const offset of [7, 3, 1, 0, -1]) {
        const at = dayjs(s.due).startOf('day').subtract(offset, 'day').hour(10);
        if (at.valueOf() <= Math.max(now, s.close)) continue;
        const id = 'card:' + ledger.card.id + ':' + at.valueOf() + ':' + offset;
        const when = offset < 0 ? 'overdue' : offset === 0 ? 'due today' : 'due ' + dayjs(s.due).format('D MMM');
        wanted.set(id, { at: at.toDate(), title: 'Card payment ' + when, url: '/credit-cards?id=' + encodeURIComponent(ledger.card.id) });
      }
    }
  }
  for (const id of scheduled) if (id.startsWith('card:') && !wanted.has(id)) await cancelNotification(id);
  for (const [identifier, item] of wanted) {
    if (scheduled.has(identifier)) continue;
    await Notifications.scheduleNotificationAsync({
      identifier,
      content: { title: item.title, body: 'Check the remaining amount on your card.', data: { kind: 'bill', nid: identifier, url: item.url } },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: item.at, channelId: CHANNEL },
    });
  }
}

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

/** What a phone notification carries: the screen to open, and its entry in the Notifications list. */
type NotifData = { url?: string; kind?: NotifKind; nid?: string };

export async function notifyNow(title: string, body: string, data?: NotifData) {
  try {
    await Notifications.scheduleNotificationAsync({ content: { title, body, data }, trigger: Platform.OS === 'android' ? { channelId: CHANNEL } : null });
  } catch (e) {
    console.warn('notifyNow', e);
  }
}

export async function scheduleDailyReminder(hour: number): Promise<string | null> {
  if (!(await ensureNotificationPermission())) return null;
  return Notifications.scheduleNotificationAsync({
    content: { title: 'Log today’s spends 📝', body: 'Cash spends are not in SMS — add them in 10 seconds.', data: { url: '/transaction/new' } },
    trigger: { type: Notifications.SchedulableTriggerInputTypes.DAILY, hour, minute: 0, channelId: CHANNEL },
  });
}

/** Cancels a scheduled reminder. A bill keeps several ids joined by "," (due reminder + overdue repeats). */
/**
 * Card reminders the other v16 build scheduled (ids in accounts.card_notification_id). Nothing keeps them up to date
 * any more, so a paid bill would still say "overdue": cancel them once and forget the ids.
 */
export async function cancelOldCardReminders(db: SQLiteDatabase) {
  const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(accounts)');
  if (!cols.some((c) => c.name === 'card_notification_id')) return 0;
  const rows = await db.getAllAsync<{ id: string; ids: string }>('SELECT id, card_notification_id ids FROM accounts WHERE card_notification_id IS NOT NULL');
  for (const r of rows) {
    await cancelNotification(r.ids);
    await db.runAsync('UPDATE accounts SET card_notification_id = NULL WHERE id = ?', [r.id]);
  }
  return rows.length;
}

export async function cancelNotification(id: string | null | undefined) {
  if (!id) return;
  for (const one of id.split(',').filter(Boolean)) {
    try {
      await Notifications.cancelScheduledNotificationAsync(one);
    } catch {
      // already gone
    }
  }
}

/** Ids of the reminders still waiting to fire (null when the phone cannot tell). */
export async function scheduledReminderIds(): Promise<Set<string> | null> {
  try {
    return new Set((await Notifications.getAllScheduledNotificationsAsync()).map((n) => n.identifier));
  } catch {
    return null;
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

/** Opened when the user taps a bill reminder. */
export const BILL_NOTIFY_URL = '/bills';

/** Overdue repeats set at a time; when they have all fired and it is still not paid, app open sets the next ones. */
export const OVERDUE_REPEAT_DAYS = 7;

/**
 * When the "still not paid" repeats fire: once a day at the reminder time, from the day after the due date (or the
 * next such time from now, when that has passed), `days` of them.
 */
export function overdueRemindTimes(nextDate: number, minute: number | null | undefined, now: number, days = OVERDUE_REPEAT_DAYS): number[] {
  const m = minute ?? 540;
  let d = dayjs(nextDate).add(1, 'day').startOf('day').add(m, 'minute');
  const today = dayjs(now).startOf('day').add(m, 'minute');
  if (d.isBefore(today)) d = today;
  if (!d.isAfter(dayjs(now))) d = d.add(1, 'day');
  return Array.from({ length: days }, (_, i) => d.add(i, 'day').valueOf());
}

/** Bills that get "overdue" repeats: monthly / yearly payments you mark paid yourself (EMIs, rent, EB…). */
const repeatsWhenOverdue = (r: Partial<Pick<Recurring, 'type' | 'frequency' | 'auto_add'>>) =>
  (r.type ?? 'expense') === 'expense' && !r.auto_add && (r.frequency ?? 'monthly') !== 'daily' && r.frequency !== 'weekly';

/**
 * A bill / EMI reminder: once `remind_days_before` days before the due date at the reminder time, then, while it is
 * not marked paid, once a day after the due date ("EMI overdue"). Returns the scheduled ids joined by ",", or null.
 * Marking it paid / editing / deleting reschedules and cancels them all.
 */
export async function scheduleBillReminder(
  r: Pick<Recurring, 'title' | 'amount' | 'next_date' | 'remind_days_before'> &
    Partial<Pick<Recurring, 'kind' | 'paid_count' | 'first_due' | 'tenure_months' | 'remind_minute' | 'type' | 'frequency' | 'auto_add'>> & { id?: string },
  now = Date.now(),
): Promise<string | null> {
  const at = dayjs(billRemindAt(r.next_date, r.remind_days_before, r.remind_minute));
  const late = repeatsWhenOverdue(r) ? overdueRemindTimes(r.next_date, r.remind_minute, now) : [];
  if (!at.isAfter(dayjs(now)) && !late.length) return null;
  if (!(await ensureNotificationPermission())) return null;
  const currency = getSettings().currency;
  const money = formatMoney(r.amount, currency);
  const when = r.remind_days_before === 0 ? 'today' : `on ${dayjs(r.next_date).format('D MMM')}`;
  const emi = r.kind === 'emi' && r.tenure_months ? ` EMI ${installmentNumber(r)} of ${r.tenure_months}.` : '';
  const what = emi ? 'EMI' : 'Bill';
  const ids: string[] = [];
  if (at.isAfter(dayjs(now)))
    ids.push(
      await Notifications.scheduleNotificationAsync({
        content: {
          title: `${what} due: ${r.title}`,
          body: `${money} is due ${when}.${emi}`,
          data: { url: BILL_NOTIFY_URL, kind: 'bill', nid: r.id ? billNotifId(r.id, r.next_date) : undefined } satisfies NotifData,
        },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: at.toDate(), channelId: CHANNEL },
      }),
    );
  for (const t of late)
    ids.push(
      await Notifications.scheduleNotificationAsync({
        content: {
          title: `${what} overdue: ${r.title}`,
          body: `${money} was due on ${dayjs(r.next_date).format('D MMM')}.${emi} Paid already? Tap to mark it paid.`,
          data: { url: BILL_NOTIFY_URL, kind: 'bill', nid: r.id ? `${billNotifId(r.id, r.next_date)}:late:${dayjs(t).format('YYYYMMDD')}` : undefined } satisfies NotifData,
        },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(t), channelId: CHANNEL },
      }),
    );
  return ids.length ? ids.join(',') : null;
}

/** Opened when the user taps a money reminder. */
export const LEND_NOTIFY_URL = '/lent';

/** `Collect ₹500 from Ravi` at the chosen time. Null when the time has passed or notifications are off. */
export async function scheduleLendReminder(l: { id?: string; person: string; amount: number; returned: number; note: string | null; remind_at: number | null }, borrowed = false): Promise<string | null> {
  if (!l.remind_at || l.remind_at <= Date.now()) return null;
  if (!(await ensureNotificationPermission())) return null;
  const currency = getSettings().currency;
  const due = formatMoney(l.amount - l.returned, currency);
  try {
    return await Notifications.scheduleNotificationAsync({
      content: {
        title: borrowed ? `Repay ${due} to ${l.person}` : `Collect ${due} from ${l.person}`,
        body: l.note ? `Note: ${l.note}` : borrowed ? 'Tap to record a repayment.' : 'Money you lent. Tap to mark it received.',
        data: { url: borrowed ? '/borrow' : LEND_NOTIFY_URL, kind: 'lend', nid: l.id ? lendNotifId(l.id, l.remind_at) : undefined } satisfies NotifData,
      },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(l.remind_at), channelId: CHANNEL },
    });
  } catch (e) {
    console.warn('scheduleLendReminder', e);
    return null;
  }
}

/** (Re)schedules the phone reminder of one money reminder; none once it is paid back. */
export async function syncLendReminder(db: SQLiteDatabase, id: string) {
  const l = await getLending(db, id);
  if (!l) return;
  await cancelNotification(l.notification_id);
  const next = l.settled_at ? null : await scheduleLendReminder(l);
  await setLendingNotification(db, id, next);
}

/** Opened when the user taps a budget alert. */
export const BUDGET_NOTIFY_URL = '/budgets';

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
    const title = level === 100 ? `⚠️ ${name} budget exceeded` : `${name} budget at ${Math.round(ratio * 100)}%`;
    const body = `Spent ${formatMoney(b.spent, s.currency)} of ${formatMoney(b.amount, s.currency)} this month.`;
    const nid = await addNotification(db, { id: `budget:${key}:${level}`, kind: 'budget', title, body, url: BUDGET_NOTIFY_URL });
    await notifyNow(title, body, { url: BUDGET_NOTIFY_URL, kind: 'budget', nid });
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
/** Title, text and the screen to open for what an SMS read did (one entry → that entry; review → SMS screen). */
export function smsImportMessage(r: ImportResult, currency: string): { title: string; body: string; url: string } | null {
  if (r.cardNotices && !r.added && !r.repaid && !r.pending) return { title: 'Credit card update', body: 'Review statements and payment confirmations.', url: '/credit-cards' };
  if (!r.added && !r.pending && !r.upcoming && !r.matched && !r.repaid) return null;
  const money = (n: number) => formatMoney(n, currency);
  const line = (x: ImportResult['addedTxns'][number]) =>
    `${x.type === 'income' ? 'Credited' : x.type === 'transfer' ? (x.via === 'own' ? 'Moved between your accounts' : 'Card bill paid') : 'Spent'} ${money(x.amount)}${x.merchant && x.via !== 'own' ? ` · ${x.merchant}` : ''}`;

  let title: string;
  let body: string;
  let url: string;
  const back = (x: ImportResult['repaidTxns'][number]) => `Got ${money(x.amount)} back from ${x.person}`;
  if (r.repaid && !r.added) {
    const x = r.repaidTxns[0];
    title = r.repaid === 1 && x ? back(x) : `${r.repaid} money reminders paid back`;
    body =
      r.repaid === 1 && x
        ? x.left > 0
          ? `${money(x.left)} still due · counted on Money reminders.`
          : `${x.person} paid back in full 🎉`
        : r.repaidTxns.slice(0, 3).map(back).join('\n');
    url = LEND_NOTIFY_URL;
  } else if (r.added === 1 && r.addedTxns[0]) {
    title = line(r.addedTxns[0]);
    body = 'Added from bank SMS. Tap to see it.';
    url = r.addedTxns[0].id ? `/transaction/${r.addedTxns[0].id}` : '/transactions';
  } else if (r.added > 1) {
    title = `${r.added} transactions added from SMS`;
    body = r.addedTxns.slice(0, 3).map(line).join('\n') + (r.added > 3 ? `\n+${r.added - 3} more` : '');
    url = '/transactions';
  } else if (r.matched) {
    title = r.matched === 1 && r.matchedTxns[0] ? `Matched your entry: ${line(r.matchedTxns[0])}` : `${r.matched} SMS matched your entries`;
    body = 'The bank SMS was linked to what you added, so nothing was added twice.';
    url = r.matched === 1 && r.matchedTxns[0]?.id ? `/transaction/${r.matchedTxns[0].id}` : '/transactions';
  } else if (r.pending) {
    title = r.pending === 1 ? 'Bank SMS waiting for review' : `${r.pending} bank SMS waiting for review`;
    body = 'Tap to check and add them.';
    url = SMS_NOTIFY_URL;
  } else {
    title = 'Upcoming auto-debit detected';
    body = 'Added to Bills & recurring. Tap to see it.';
    url = BILL_NOTIFY_URL;
  }
  if (r.added && r.matched) body += `\n${r.matched} more matched entries you added.`;
  if (r.added && r.repaid) body += `\n${r.repaidTxns.map(back).join('\n')}`;
  if (r.repaid && !r.added && r.matched) body += `\n${r.matched} SMS matched entries you added.`;
  if ((r.added || r.matched || r.repaid) && r.pending) body += `\n${r.pending} more waiting for review.`;
  return { title, body, url };
}

/**
 * Lists what an SMS read did on the Notifications screen (when `db` is given), then shows a phone notification.
 * Returns false when no phone notification was sent (setting off, no permission, nothing new)
 * so the caller can fall back to an in-app toast.
 */
export async function notifySmsImport(r: ImportResult, db?: SQLiteDatabase): Promise<boolean> {
  const s = getSettings();
  const msg = smsImportMessage(r, s.currency);
  if (!msg) return false;
  const { title, body, url } = msg;
  const nid = db ? await addNotification(db, { kind: 'sms', title, body, url }) : undefined;
  if (!s.smsNotify) return false;
  try {
    if (!(await Notifications.getPermissionsAsync()).granted) return false;
  } catch {
    return false;
  }
  try {
    await Notifications.scheduleNotificationAsync({
      content: { title, body, data: { url, kind: 'sms', nid } satisfies NotifData },
      trigger: Platform.OS === 'android' ? { channelId: CHANNEL } : null,
    });
    return true;
  } catch (e) {
    console.warn('notifySmsImport', e);
    return false;
  }
}

/** Opens the screen a tapped notification points to (and hands over the notification). Returns an unsubscribe function. */
export function onNotificationTap(open: (url: string, n: Notifications.Notification) => void): () => void {
  const handle = (res: Notifications.NotificationResponse | null) => {
    const url = res?.notification.request.content.data?.url;
    if (res && typeof url === 'string' && url.startsWith('/')) open(url, res.notification);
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

/**
 * Puts a phone notification on the Notifications screen: reminders that fired while the app
 * was closed / open. Only ours (they carry kind + nid); the same nid is listed once.
 */
export async function captureNotification(db: SQLiteDatabase, n: Notifications.Notification): Promise<string | null> {
  const c = n.request.content;
  const data = (c.data ?? {}) as NotifData;
  if (!data.kind || !data.nid || !c.title) return null;
  await addNotification(db, { id: data.nid, kind: data.kind, title: c.title, body: c.body ?? null, url: data.url ?? null, created_at: n.date || Date.now() });
  return data.nid;
}

/** On app open: list reminders still in the phone's tray, and reminders whose time came while the app was closed. */
export async function syncNotificationList(db: SQLiteDatabase) {
  try {
    const shown = await Notifications.getPresentedNotificationsAsync();
    for (const n of shown) await captureNotification(db, n);
  } catch {
    // not supported here (web)
  }
  await addDueReminders(db, Date.now(), getSettings().currency, formatMoney);
}

/** Phone notifications shown while the app is open go on the list too. Returns an unsubscribe function. */
export function onNotificationShown(db: SQLiteDatabase): () => void {
  const sub = Notifications.addNotificationReceivedListener((n) => {
    captureNotification(db, n).catch(() => {});
  });
  return () => sub.remove();
}
