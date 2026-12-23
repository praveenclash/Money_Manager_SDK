/**
 * Backup to / restore from the user's own Google Drive (REST v3, drive.file scope).
 * The backup is one JSON file "Money Manager Backup.json" in My Drive, so the
 * user can also see / download it from drive.google.com.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import { exportAll, importAll } from '@/db/repo';
import { googleAccessToken } from './google';

const FILE_NAME = 'Money Manager Backup.json';
const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

type DriveFile = { id: string; name: string; modifiedTime: string; size?: string };

async function call(url: string, init: RequestInit = {}) {
  const token = await googleAccessToken();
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

/** Creates the backup file the first time, then overwrites it. */
export async function backupToDrive(db: SQLiteDatabase): Promise<DriveFile> {
  const body = JSON.stringify(await exportAll(db));
  const existing = await findBackup();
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
  return (await res.json()) as DriveFile;
}

/** Replaces local data with the Drive backup. Returns false if there is none. */
export async function restoreFromDrive(db: SQLiteDatabase): Promise<boolean> {
  const file = await findBackup();
  if (!file) return false;
  const res = await call(`${API}/${file.id}?alt=media`);
  await importAll(db, (await res.json()) as Parameters<typeof importAll>[1]);
  return true;
}
