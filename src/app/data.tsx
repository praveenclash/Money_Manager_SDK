import React, { useState } from 'react';
import { Alert, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { router } from 'expo-router';
import dayjs from 'dayjs';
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
import { backupToDrive, restoreFromDrive } from '@/lib/drive';
import { googleUnavailableReason } from '@/lib/google';
import { Button, Card, Chip, ChipRow, Row, Screen, SectionTitle, SwitchRow, T, toast } from '@/components/ui';

export default function DataScreen() {
  const db = useSQLiteContext();
  const startDay = useSettings((s) => s.monthStartDay);
  const load = useSettings((s) => s.load);
  const set = useSettings((s) => s.set);
  const user = useSettings((s) => s.authUser);
  const autoBackup = useSettings((s) => s.driveAutoBackup);
  const lastBackup = useSettings((s) => s.driveLastBackup);
  const [driveBusy, setDriveBusy] = useState<'up' | 'down' | null>(null);
  const driveBlocked = !user ? 'Sign in with Google (Settings) to use Drive backup.' : googleUnavailableReason();

  const backupNow = async () => {
    setDriveBusy('up');
    await run(async () => {
      await backupToDrive(db);
      await set(db, 'driveLastBackup', Date.now());
    }, 'Backed up to Google Drive');
    setDriveBusy(null);
  };

  const restoreDrive = () =>
    Alert.alert('Restore from Drive?', 'Data on this phone will be replaced by your Google Drive backup.', [
      { text: 'Cancel', style: 'cancel' },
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
        <T v="small">
          {driveBlocked ??
            `Saved as "Money Manager Backup.json" in ${user?.email}'s Drive. Last backup: ${lastBackup ? dayjs(lastBackup).format('D MMM YYYY, h:mm A') : 'never'}`}
        </T>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button title="Back up now" icon="cloud-upload" small variant="gradient" style={{ flex: 1 }} loading={driveBusy === 'up'} disabled={!!driveBlocked || !!driveBusy} onPress={backupNow} />
          <Button title="Restore" icon="cloud-download" small variant="secondary" style={{ flex: 1 }} loading={driveBusy === 'down'} disabled={!!driveBlocked || !!driveBusy} onPress={restoreDrive} />
        </View>
        <SwitchRow icon="calendar-refresh" title="Auto backup daily" subtitle="When the app opens, once a day" value={autoBackup} onChange={(v) => set(db, 'driveAutoBackup', v)} disabled={!user} />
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
        <SectionTitle title="Full backup (JSON)" />
        <T v="small">Everything — accounts, categories, transactions, budgets, bills, rules, settings. Keep it in Drive to move phones.</T>
        <Row icon="cloud-upload-outline" title="Create backup" onPress={() => run(() => shareBackup(db))} />
        <Row
          icon="backup-restore"
          title="Restore from backup"
          subtitle="Replaces current data"
          onPress={() =>
            Alert.alert('Restore backup?', 'Current data will be replaced by the backup file.', [
              { text: 'Cancel', style: 'cancel' },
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
