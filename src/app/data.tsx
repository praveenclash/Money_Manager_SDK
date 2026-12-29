import React, { useState } from 'react';
import { Alert, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { router } from 'expo-router';
import dayjs from 'dayjs';
import { useDbQuery } from '@/hooks/useDbQuery';
import { useSettings } from '@/store/settings';
import { monthPeriod } from '@/lib/format';
import {
  exportMonthlyReportCsv,
  exportTransactionsCsv,
  pickAndImportCsv,
  pickAndRestoreBackup,
  shareBackup,
  shareCsvTemplate,
  type CsvImportResult,
} from '@/lib/csv';
import { backupToDrive, deleteDriveBackup, driveBackupStatus, restoreFromDrive, type DriveFile } from '@/lib/drive';
import { connectDrive, googleUnavailableReason, hasDriveAccess } from '@/lib/google';
import { useAccess } from '@/components/DeviceGate';
import { BackupSchedule } from '@/components/BackupSchedule';
import { Button, Card, Chip, ChipRow, Row, Screen, SectionTitle, T, toast } from '@/components/ui';

export default function DataScreen() {
  const db = useSQLiteContext();
  const { data: fileCount } = useDbQuery(async db =>
    (await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM attachments a JOIN transactions t ON t.id=a.txn_id'))?.n ?? 0, [], 0);
  const files = fileCount ? `${fileCount} receipt file${fileCount === 1 ? '' : 's'} on this phone.` : 'Receipt files stay on this phone.';
  const restoreWarning = `Replaces local records. ${files} Backups exclude these files. Share them first because receipts without matching entries will be removed.`;
  const shareReceipts = () => router.push('/receipts');
  const startDay = useSettings((s) => s.monthStartDay);
  const load = useSettings((s) => s.load);
  const user = useSettings((s) => s.authUser);
  const lastBackup = useSettings((s) => s.driveLastBackup);
  // a backup from another phone / an earlier install was found: auto backup will not overwrite it
  const autoPaused = useSettings((s) => !!s.driveAskedFor && s.driveAskedFor !== s.driveSeenModified);
  const autoBackup = useSettings((s) => s.driveAutoBackup);
  const setSetting = useSettings((s) => s.set);
  const [driveBusy, setDriveBusy] = useState<'connect' | 'up' | 'down' | 'delete' | null>(null);
  const offline = useAccess()?.offline;
  const unavailable = !user ? 'Sign in with Google (Settings) to use Drive backup.'
    : offline ? 'Reconnect to the internet to use Google Drive.' : googleUnavailableReason();
  const needsConsent = !unavailable && user && !hasDriveAccess(user.id);
  const driveBlocked = unavailable ?? (needsConsent ? 'Connect Drive to back up and restore files created by Money Manager.' : null);
  const connect = async () => {
    if (!user || driveBusy) return;
    setDriveBusy('connect');
    try {
      await connectDrive(user.id);
      toast('Google Drive connected');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setDriveBusy(null);
    }
  };

  const upload = async (known: DriveFile | null) => {
    setDriveBusy('up');
    await run(() => backupToDrive(db, known), 'Backed up to Google Drive');
    setDriveBusy(null);
  };

  const backupNow = async () => {
    setDriveBusy('up');
    let status: Awaited<ReturnType<typeof driveBackupStatus>>;
    try {
      status = await driveBackupStatus();
    } catch (e) {
      setDriveBusy(null);
      toast((e as Error).message, 'error');
      return;
    }
    setDriveBusy(null);
    const { file, fromOtherPhone } = status;
    if (file && fromOtherPhone) {
      // the Drive file came from another phone (or before a reinstall): replacing it loses that data
      Alert.alert(
        'Replace the Drive backup?',
        `Your Google Drive has a backup from ${dayjs(file.modifiedTime).format('D MMM YYYY, h:mm A')}, made on another phone or an earlier install. Backing up now replaces it with this phone's data.`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Restore instead', onPress: restoreDrive },
          { text: 'Replace', style: 'destructive', onPress: () => upload(file) },
        ],
      );
      return;
    }
    await upload(file);
  };

  const restoreDrive = () =>
    Alert.alert('Restore from Drive?', restoreWarning, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'View receipts', onPress: shareReceipts },
      {
        text: 'Restore',
        style: 'destructive',
        onPress: async () => {
          setDriveBusy('down');
          await run(async () => {
            if (!(await restoreFromDrive(db))) throw new Error('No backup found in your Google Drive yet');
            await load(db);
          }, 'Restored from Google Drive');
          setDriveBusy(null);
        },
      },
    ]);

  /** Removes the backup from Google Drive (to its Trash). Auto backup on: it would make a new one at the next time, so offer to stop it. */
  const deleteDrive = () => {
    const remove = async (stopAuto: boolean) => {
      setDriveBusy('delete');
      await run(async () => {
        const n = await deleteDriveBackup(db);
        if (stopAuto) await setSetting(db, 'driveAutoBackup', false);
        if (n) toast(stopAuto ? 'Drive backup deleted · auto backup off' : 'Drive backup deleted');
        else toast('No backup found in your Google Drive', 'info');
      });
      setDriveBusy(null);
    };
    Alert.alert(
      'Delete the Drive backup?',
      `"Money Manager Backup.json" goes to your Google Drive trash (Google deletes it for good after 30 days). Data on this phone is not touched.${autoBackup ? '\n\nAuto backup is on: it makes a new backup at the next scheduled time unless you stop it.' : ''}`,
      autoBackup
        ? [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Delete only', style: 'destructive', onPress: () => remove(false) },
            { text: 'Delete & stop auto', style: 'destructive', onPress: () => remove(true) },
          ]
        : [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Delete', style: 'destructive', onPress: () => remove(false) },
          ],
    );
  };
  const [result, setResult] = useState<(CsvImportResult & { existing?: number }) | null>(null);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) toast(ok);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const thisMonth = monthPeriod(dayjs(), startDay);
  const lastMonth = monthPeriod(dayjs().subtract(1, 'month'), startDay);

  return (
    <Screen>
      <Card style={{ gap: 10 }}>
        <SectionTitle title="Google Drive backup" />
        <T v="small">{files} Drive backups exclude these files. Share them separately before moving phones.</T>
        <T v="small">
          {driveBlocked ??
            `Saved as "Money Manager Backup.json" in ${user?.email}'s Drive. Last backup: ${lastBackup ? dayjs(lastBackup).format('D MMM YYYY, h:mm A') : 'never'}`}
        </T>
        {needsConsent && <Button title="Connect Google Drive" icon="google-drive" variant="gradient" loading={driveBusy === 'connect'} onPress={connect} />}
        {!driveBlocked && autoPaused ? (
          <T v="small" color="#D97706">
            Auto backup is paused: your Drive has a backup from another phone or an earlier install. Restore it, or tap Back up now to replace it with this phone&apos;s data.
          </T>
        ) : null}
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button title="Back up now" icon="cloud-upload" small variant="gradient" style={{ flex: 1 }} loading={driveBusy === 'up'} disabled={!!driveBlocked || !!driveBusy} onPress={backupNow} />
          <Button title="Restore" icon="cloud-download" small variant="secondary" style={{ flex: 1 }} loading={driveBusy === 'down'} disabled={!!driveBlocked || !!driveBusy} onPress={restoreDrive} />
        </View>
        <Button title="Delete Drive backup" icon="trash-can-outline" small variant="danger" loading={driveBusy === 'delete'} disabled={!!driveBlocked || !!driveBusy} onPress={deleteDrive} />
        {!driveBlocked && <BackupSchedule disabled={!user} />}
      </Card>

      <Card style={{ gap: 0 }}>
        <Row icon="google-spreadsheet" iconColor="#059669" title="Google Sheets sync" subtitle="Send data to a sheet, add rows from it, auto refresh" onPress={() => router.push('/sheets')} />
      </Card>

      <Card style={{ gap: 4 }}>
        <SectionTitle title="Export CSV" />
        <T v="small">Opens the share sheet — save to Files / Drive, WhatsApp, or mail it. Opens in Excel & Google Sheets.</T>
        <ChipRow>
          <Chip label={thisMonth.short} icon="calendar" onPress={() => run(() => exportTransactionsCsv(db, { from: thisMonth.from, to: thisMonth.to }, thisMonth.short.replace(/\s/g, '')))} />
          <Chip label={lastMonth.short} icon="calendar" onPress={() => run(() => exportTransactionsCsv(db, { from: lastMonth.from, to: lastMonth.to }, lastMonth.short.replace(/\s/g, '')))} />
          <Chip
            label="This year"
            icon="calendar-range"
            onPress={() => run(() => exportTransactionsCsv(db, { from: dayjs().startOf('year').valueOf(), to: dayjs().endOf('year').valueOf() }, dayjs().format('YYYY')))}
          />
          <Chip label="All time" icon="infinity" onPress={() => run(() => exportTransactionsCsv(db, {}, 'all'))} />
        </ChipRow>
        <Row icon="table-large" title="Monthly summary (12 months)" subtitle="Income, expense, savings & rate per month" onPress={() => run(() => exportMonthlyReportCsv(db, 12))} />
        <Row icon="arrow-down-circle-outline" title="Only expenses (all time)" onPress={() => run(() => exportTransactionsCsv(db, { type: 'expense' }, 'expenses'))} />
        <Row icon="message-processing-outline" title="Only SMS-imported" onPress={() => run(() => exportTransactionsCsv(db, { source: 'sms' }, 'sms'))} />
      </Card>

      <Card style={{ gap: 4 }}>
        <SectionTitle title="Import CSV" />
        <T v="small">Our export format, or any sheet with Date + Amount (or Debit / Credit) columns — e.g. a bank statement saved as CSV. Missing categories & accounts are created.</T>
        <Row
          icon="file-upload-outline"
          title="Choose CSV file"
          onPress={() =>
            run(async () => {
              const r = await pickAndImportCsv(db);
              if (r) {
                setResult(r);
                toast(`Imported ${r.added}${r.existing ? `, ${r.existing} already in the app` : ''}, skipped ${r.skipped}`, r.added ? 'success' : 'info');
              }
            })
          }
        />
        <Row icon="file-download-outline" title="Get sample template" onPress={() => run(shareCsvTemplate)} />
        {result ? (
          <T v="small">
            Last import: {result.added} added, {result.skipped} skipped{result.existing ? `, ${result.existing} already in the app` : ''}{result.errors.length ? `\n${result.errors.join('\n')}` : ''}
          </T>
        ) : null}
      </Card>

      <Card style={{ gap: 4 }}>
        <SectionTitle title="Records backup (JSON)" />
        <T v="small">Backs up financial records and settings. {files} Share receipts separately before restoring or moving phones.</T>
        <Row icon="paperclip" title="View and share receipts" onPress={shareReceipts} />
        <Row icon="cloud-upload-outline" title="Create backup" onPress={() => run(() => shareBackup(db))} />
        <Row
          icon="backup-restore"
          title="Restore from backup"
          subtitle="Replaces current data"
          onPress={() =>
            Alert.alert('Restore backup?', restoreWarning, [
              { text: 'Cancel', style: 'cancel' },
              { text: 'View receipts', onPress: shareReceipts },
              {
                text: 'Choose file',
                onPress: () =>
                  run(async () => {
                    if (await pickAndRestoreBackup(db)) {
                      await load(db);
                      toast('Backup restored');
                    }
                  }),
              },
            ])
          }
        />
      </Card>
    </Screen>
  );
}
