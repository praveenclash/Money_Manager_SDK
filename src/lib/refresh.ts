import type { SQLiteDatabase } from 'expo-sqlite';
import { bumpData } from '@/store/dataVersion';
import { getSettings } from '@/store/settings';
import { processDueRecurring } from './recurring';
import { scanInbox } from './smsImport';
import { runSheetSync } from './sheets';

/**
 * Pull-to-refresh on any screen: new bank SMS, due bills, Google Sheet rows,
 * then every screen reloads its data. Returns a short summary for the user.
 */
export async function refreshAll(db: SQLiteDatabase): Promise<string> {
  const parts: string[] = [];
  const failed: string[] = [];
  try {
    const bills = await processDueRecurring(db);
    if (bills) parts.push(`${bills} bill${bills > 1 ? 's' : ''} added`);
  } catch (e) {
    failed.push('bills');
    console.warn('refresh: bills', e);
  }
  try {
    const r = await scanInbox(db);
    if (r?.added) parts.push(`${r.added} from SMS`);
    if (r?.matched) parts.push(`${r.matched} SMS matched`);
    if (r?.repaid) parts.push(`${r.repaid} money back`);
    if (r?.pending) parts.push(`${r.pending} to review`);
  } catch (e) {
    failed.push('sms');
    console.warn('refresh: sms', e);
  }
  const s = getSettings();
  if (s.sheetUrl && s.sheetPull) {
    try {
      const r = await runSheetSync(db);
      if (r?.added) parts.push(`${r.added} from Sheet`);
    } catch (e) {
      failed.push('sheet');
    console.warn('refresh: sheet', e);
    }
  }
  if (failed.length) parts.push(`Failed: ${failed.join(', ')}. Pull to retry.`);
  bumpData();
  return parts.length ? parts.join(' · ') : 'Up to date';
}
