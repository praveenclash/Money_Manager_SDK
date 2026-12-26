import { Platform } from 'react-native';
import type { SQLiteDatabase } from 'expo-sqlite';
import { Directory, File, Paths } from 'expo-file-system';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as Sharing from 'expo-sharing';
import { randomUUID } from 'expo-crypto';
import { addAttachment, deleteAttachment, pruneAttachments } from '@/db/repo';
import type { Attachment, AttachmentKind } from '@/db/types';

/**
 * Bills / receipts kept with an entry. The picked file is copied into the app's own documents folder
 * (it stays when the photo is deleted from the gallery), and only its file name is stored in the DB.
 * Files stay on this phone: the Drive / file backup has the entries, not these files.
 */

/** A file picked but not saved yet (a new entry is saved first, then its files). */
export type PickedFile = { key: string; uri: string; name: string; mime: string | null; size: number | null; kind: AttachmentKind };

const dir = () => new Directory(Paths.document, 'attachments');

const EXT_KIND: Record<string, AttachmentKind> = { jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', heic: 'image', gif: 'image', pdf: 'pdf', csv: 'csv' };

export function kindOf(name: string, mime?: string | null): AttachmentKind {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (EXT_KIND[ext]) return EXT_KIND[ext];
  if (mime?.startsWith('image/')) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/csv' || mime === 'text/comma-separated-values') return 'csv';
  return 'file';
}

const extOf = (name: string, mime: string | null, kind: AttachmentKind) => {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
  if (ext) return ext;
  if (kind === 'pdf') return 'pdf';
  if (kind === 'csv') return 'csv';
  if (mime === 'image/png') return 'png';
  return kind === 'image' ? 'jpg' : 'bin';
};

export const attachmentUri = (a: Pick<Attachment, 'path'>) => new File(dir(), a.path).uri;

export const KIND_ICON: Record<AttachmentKind, string> = { image: 'image-outline', pdf: 'file-pdf-box', csv: 'file-delimited-outline', file: 'file-outline' };

export function sizeText(n: number | null | undefined) {
  if (!n) return '';
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Photos from the gallery (several at once). */
export async function pickPhotos(): Promise<PickedFile[]> {
  const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: true, selectionLimit: 10, quality: 0.7 });
  if (res.canceled) return [];
  return res.assets.map((a, i) => {
    const name = a.fileName || `Photo ${i + 1}.jpg`;
    return { key: randomUUID(), uri: a.uri, name, mime: a.mimeType ?? 'image/jpeg', size: a.fileSize ?? null, kind: 'image' as const };
  });
}

/** A photo of the bill with the camera. Returns null when the camera permission is refused. */
export async function takePhoto(): Promise<PickedFile[] | null> {
  const perm = await ImagePicker.requestCameraPermissionsAsync();
  if (!perm.granted) return null;
  const res = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.7 });
  if (res.canceled) return [];
  const a = res.assets[0];
  return [{ key: randomUUID(), uri: a.uri, name: a.fileName || `Bill ${new Date().toISOString().slice(0, 10)}.jpg`, mime: a.mimeType ?? 'image/jpeg', size: a.fileSize ?? null, kind: 'image' }];
}

/** PDF, CSV or any other file. */
export async function pickFiles(): Promise<PickedFile[]> {
  const res = await DocumentPicker.getDocumentAsync({ type: '*/*', multiple: true, copyToCacheDirectory: true });
  if (res.canceled) return [];
  return res.assets.map((a) => ({ key: randomUUID(), uri: a.uri, name: a.name, mime: a.mimeType ?? null, size: a.size ?? null, kind: kindOf(a.name, a.mimeType) }));
}

/** Copies the picked files into the app folder and links them to the entry. */
export async function saveAttachments(db: SQLiteDatabase, txnId: string, files: PickedFile[]) {
  if (!files.length) return 0;
  const d = dir();
  d.create({ intermediates: true, idempotent: true });
  let saved = 0;
  for (const f of files) {
    const id = randomUUID();
    // the bill's own name after a short unique part: a PDF viewer shows "a1b2c3d4-hotel-bill.pdf", not a UUID
    const ext = extOf(f.name, f.mime, f.kind);
    const base = f.name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'file';
    const path = `${id.slice(0, 8)}-${base}.${ext}`;
    const dest = new File(d, path);
    await new File(f.uri).copy(dest);
    await addAttachment(db, { id, txn_id: txnId, name: f.name, mime: f.mime, kind: f.kind, size: dest.exists ? dest.size : f.size, path });
    saved++;
  }
  return saved;
}

export async function removeAttachment(db: SQLiteDatabase, id: string) {
  const path = await deleteAttachment(db, id);
  if (!path) return;
  try {
    const f = new File(dir(), path);
    if (f.exists) f.delete();
  } catch (e) {
    console.warn('attachment file delete', e);
  }
}

/** Opens a PDF / CSV / file in a phone app that can show it (falls back to the share sheet). */
export async function openFile(x: { uri: string; name: string; mime: string | null }) {
  const f = new File(x.uri);
  const mimeType = x.mime ?? undefined;
  try {
    if (Platform.OS !== 'web' && (await f.canPreview({ mimeType }))) return await f.preview({ mimeType, title: x.name });
  } catch (e) {
    console.warn('attachment preview', e);
  }
  if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(f.uri, { mimeType, dialogTitle: x.name });
}

export const openAttachmentFile = (a: Pick<Attachment, 'path' | 'name' | 'mime'>) => openFile({ uri: attachmentUri(a), name: a.name, mime: a.mime });

export async function shareAttachment(a: Pick<Attachment, 'path' | 'name' | 'mime'>) {
  const f = new File(dir(), a.path);
  if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(f.uri, { mimeType: a.mime ?? undefined, dialogTitle: a.name });
}

/**
 * Cleans up after deleted entries / restore / reset: rows without an entry go, then files no row uses.
 * Runs at app start.
 */
export async function sweepAttachments(db: SQLiteDatabase) {
  const keep = await pruneAttachments(db);
  const d = dir();
  if (!d.exists) return;
  for (const item of d.list()) {
    if (item instanceof File && !keep.has(item.name)) {
      try {
        item.delete();
      } catch {
        // in use / already gone: next start
      }
    }
  }
}
