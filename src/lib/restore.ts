import type { SQLiteDatabase } from 'expo-sqlite';
import { importAll, listLendings, listRecurring } from '@/db/repo';
import { useSettings } from '@/store/settings';
import { cancelAllNotifications, scheduleDailyReminder, syncLendReminder } from './notify';
import { syncBillReminder } from './recurring';
import { restoreBorrowAlerts } from '@/db/extra';

export async function restoreBackup(db: SQLiteDatabase, backup: Parameters<typeof importAll>[1]) {
  await importAll(db, backup);
  await useSettings.getState().load(db);
  // Only cancel the old device's alarms after the replacement transaction commits.
  await cancelAllNotifications();
  await restoreBorrowAlerts(db);
  const settings = useSettings.getState();
  if (settings.dailyReminder) {
    const id = await scheduleDailyReminder(settings.reminderHour).catch(() => null);
    await settings.set(db, 'reminderNotificationId', id ?? '');
    if (!id) await settings.set(db, 'dailyReminder', false);
  }
  for (const b of await listRecurring(db)) if (b.active) await syncBillReminder(db, b.id);
  for (const l of await listLendings(db)) if (!l.settled_at && l.remind_at) await syncLendReminder(db, l.id);
}
