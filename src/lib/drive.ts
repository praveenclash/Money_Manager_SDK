/**
 * Backup to / restore from the user's own Google Drive (REST v3, drive.file scope).
 * The backup is one JSON file "Money Manager Backup.json" in My Drive, so the
 * user can also see / download it from drive.google.com.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import { restoreBackup } from './restore';
import { exportAll } from '@/db/repo';
import { useSettings } from '@/store/settings';
import { googleAccessToken } from './google';
import { isOwnBackup } from './driveSync';

const FILE_NAME = 'Money Manager Backup.json';
const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

export type DriveFile = { id: string; name: string; modifiedTime: string; size?: string };

async function call(url: string, init: RequestInit = {}) {
  const token = await googleAccessToken(useSettings.getState().authUser?.id);
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Google Drive error ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
  }
  return res;
}

export async function findBackup(): Promise<DriveFile | null> {
  const q = encodeURIComponent(`name = '${FILE_NAME}' and trashed = false`);
  const res = await call(`${API}?q=${q}&spaces=drive&orderBy=modifiedTime desc&pageSize=1&fields=files(id,name,modifiedTime,size)`);
  const json = (await res.json()) as { files?: DriveFile[] };
  return json.files?.[0] ?? null;
}

/** This phone wrote (or restored) the Drive file: the daily auto backup may overwrite it again. */
async function markSynced(db: SQLiteDatabase, file: DriveFile) {
  const s = useSettings.getState();
  await s.set(db, 'driveSeenModified', file.modifiedTime);
  await s.set(db, 'driveLastBackup', Date.now());
  await s.set(db, 'driveAskedFor', '');
}

/** The Drive backup, and whether it came from another phone / an earlier install (then it must not be overwritten silently). */
export async function driveBackupStatus(): Promise<{ file: DriveFile | null; fromOtherPhone: boolean }> {
  const file = await findBackup();
  const s = useSettings.getState();
  return { file, fromOtherPhone: !isOwnBackup(file, s.driveSeenModified, s.driveLastBackup) };
}

/** Creates the backup file the first time, then overwrites it. */
export async function backupToDrive(db: SQLiteDatabase, known?: DriveFile | null): Promise<DriveFile> {
  const body = JSON.stringify(await exportAll(db));
  const existing = known === undefined ? await findBackup() : known;
  const boundary = `mm${Date.now()}`;
  const meta = existing ? {} : { name: FILE_NAME, mimeType: 'application/json', description: 'Money Manager app backup' };
  const multipart =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
  const url = existing
    ? `${UPLOAD}/${existing.id}?uploadType=multipart&fields=id,name,modifiedTime,size`
    : `${UPLOAD}?uploadType=multipart&fields=id,name,modifiedTime,size`;
  const res = await call(url, {
    method: existing ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: multipart,
  });
  const file = (await res.json()) as DriveFile;
  await markSynced(db, file);
  return file;
}

/**
 * Deletes the backup from Google Drive: every "Money Manager Backup.json" goes to Drive's Trash (Google deletes
 * it for good after 30 days; until then it can be put back on drive.google.com). Data on the phone is not touched.
 * Returns how many files were removed (0 = there was none).
 */
export async function deleteDriveBackup(db: SQLiteDatabase): Promise<number> {
  const q = encodeURIComponent(`name = '${FILE_NAME}' and trashed = false`);
  const res = await call(`${API}?q=${q}&spaces=drive&pageSize=50&fields=files(id)`);
  const files = ((await res.json()) as { files?: { id: string }[] }).files ?? [];
  for (const f of files)
    await call(`${API}/${f.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
  // nothing in Drive now: no "backup from another phone" prompt, and the next backup makes a new file
  const s = useSettings.getState();
  await s.set(db, 'driveSeenModified', '');
  await s.set(db, 'driveAskedFor', '');
  return files.length;
}

/** Replaces local data with the Drive backup. Returns null if there is none. */
export async function restoreFromDrive(db: SQLiteDatabase): Promise<DriveFile | null> {
  const file = await findBackup();
  if (!file) return null;
  const res = await call(`${API}/${file.id}?alt=media`);
  await restoreBackup(db, (await res.json()) as Parameters<typeof restoreBackup>[1]);
  await useSettings.getState().load(db);
  await markSynced(db, file);
  return file;
}
