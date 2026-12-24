/**
 * Who wrote the Google Drive backup? Pure helpers (no native imports) so tests can run them.
 *
 * A new phone (or a reinstall) must never upload its empty data over the backup
 * made by the old phone: the daily auto backup only overwrites a file this phone
 * wrote (or restored) itself.
 */

/** Old installs had no driveSeenModified: accept the file when its time is close to this phone's last upload. */
const SAME_UPLOAD_MS = 15 * 60_000;

export function isOwnBackup(remote: { modifiedTime: string } | null, seenModified: string, lastBackupMs: number): boolean {
  if (!remote) return true; // nothing in Drive yet: safe to create it
  if (seenModified) return remote.modifiedTime === seenModified;
  const at = Date.parse(remote.modifiedTime);
  return lastBackupMs > 0 && Number.isFinite(at) && Math.abs(at - lastBackupMs) < SAME_UPLOAD_MS;
}

/** After a restore, read SMS again from the backup's time: what came after it is not in the backup. */
export function smsScanAfterRestore(currentScan: number, backupAt: number): number {
  if (!Number.isFinite(backupAt) || backupAt <= 0) return currentScan;
  return currentScan > 0 ? Math.min(currentScan, backupAt) : backupAt;
}
