import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Alert, AppState, Platform, View } from 'react-native';
import { Stack, router } from 'expo-router';
import * as Linking from 'expo-linking';
import { StatusBar } from 'expo-status-bar';
import { SQLiteProvider, useSQLiteContext, type SQLiteDatabase } from 'expo-sqlite';
import dayjs from 'dayjs';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import * as LocalAuthentication from 'expo-local-authentication';
import * as SystemUI from 'expo-system-ui';
import { LinearGradient } from 'expo-linear-gradient';
import * as Battery from 'expo-battery';
import { migrateDb } from '@/db/schema';
import { useSettings } from '@/store/settings';
import { isSaverOn, setPhoneSaver, useBatterySaver } from '@/store/battery';
import { applyFont } from '@/theme/fonts';
import { bumpData, useDataVersion } from '@/store/dataVersion';
import { useTheme } from '@/theme';
import { Button, Icon, T, ToastHost, toast } from '@/components/ui';
import { GlassNavBar } from '@/components/NavBar';
import {
  captureNotification,
  syncCardAlerts,
  configureNotifications,
  checkBudgetAlerts,
  ensureNotificationPermission,
  notifySmsImport,
  onNotificationShown,
  onNotificationTap,
  SMS_NOTIFY_URL,
  syncNotificationList,
  cancelOldCardReminders,
} from '@/lib/notify';
import { addNotification, markNotificationRead } from '@/db/repo';
import { processDueRecurring, refreshOverdueReminders } from '@/lib/recurring';
import { syncCardEmis } from '@/lib/cardEmi';
import { loadPersonAliases } from '@/db/people';
import { sweepAttachments } from '@/lib/attachments';
import { processSmsBatch, repairMisreadSms, scanInbox, senderKey, useSmsPermission } from '@/lib/smsImport';
import { formatMoney } from '@/lib/format';
import { DeviceGate, useAccess, WhenVerified } from '@/components/DeviceGate';
import { googleRestore, hasDriveAccess } from '@/lib/google';
import { backupToDrive, driveBackupStatus, restoreFromDrive, type DriveFile } from '@/lib/drive';
import { backupDue, planFromSettings } from '@/lib/backupSchedule';
import { runSheetSync, sheetSyncDue } from '@/lib/sheets';
import { SmsReader } from '@modules/sms-reader';


/** Plugged in (charging or full): heavy jobs are fine even with the battery saver on. */
async function onCharger() {
  try {
    const st = await Battery.getBatteryStateAsync();
    return st === Battery.BatteryState.CHARGING || st === Battery.BatteryState.FULL;
  } catch {
    return false;
  }
}

/** New phone / reinstall found the old phone's Drive backup: ask before anything overwrites it. */
async function askDriveRestore(db: SQLiteDatabase, file: DriveFile) {
  const receipts = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM attachments a JOIN transactions t ON t.id=a.txn_id');
  Alert.alert(
    'Backup found in Google Drive',
    `Your Google Drive has a Money Manager backup from ${dayjs(file.modifiedTime).format('D MMM YYYY, h:mm A')} (another phone or an earlier install).\n\nRestore it on this phone? Local records will be replaced. Share your ${receipts?.n ?? 0} local receipt files separately first. Unmatched files will be removed.\n\nThe daily auto backup will not overwrite it until you choose.`,
    [
      { text: 'Not now', style: 'cancel', onPress: () => toast('You can restore it any time: Profile → Backup → Restore', 'info') },
      { text: 'View receipts', onPress: () => router.push('/receipts') },
      {
        text: 'Restore',
        onPress: async () => {
          try {
            await restoreFromDrive(db);
            // SMS that came after that backup are read again
            await scanInbox(db).catch(() => null);
            bumpData();
            toast('Restored from Google Drive');
          } catch (e) {
            toast((e as Error).message, 'error');
          }
        },
      },
    ],
  );
}

/**
 * Keeps the app's saver in step with the phone's own Battery Saver (Android Power Saver /
 * iOS Low Power Mode). Not expo-battery's useLowPowerMode: its listener throws on web.
 */
function usePhoneSaverWatch() {
  useEffect(() => {
    if (Platform.OS === 'web') return;
    let alive = true;
    const check = () =>
      Battery.isLowPowerModeEnabledAsync()
        .then((on) => alive && setPhoneSaver(on))
        .catch(() => {});
    check();
    let sub: { remove: () => void } | undefined;
    try {
      sub = Battery.addLowPowerModeListener(({ lowPowerMode }) => setPhoneSaver(lowPowerMode));
    } catch {
      // no live updates: the check on every return to the app still runs
    }
    const app = AppState.addEventListener('change', (s) => {
      if (s === 'active') check();
    });
    return () => {
      alive = false;
      sub?.remove();
      app.remove();
    };
  }, []);
}

function disableSmsAlerts() {
  if (SmsReader.available) SmsReader.configureBackground({
    enabled: false, only: false, senders: [], blocked: [], openUrl: Linking.createURL(SMS_NOTIFY_URL),
  });
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <SQLiteProvider databaseName="money.db" onInit={migrateDb}>
          <Bootstrap />
        </SQLiteProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

function Bootstrap() {
  const db = useSQLiteContext();
  const loaded = useSettings((s) => s.loaded);
  const user = useSettings((s) => s.authUser);
  const authed = !!user;
  useEffect(() => { if (!authed) disableSmsAlerts(); }, [authed]);
  const t = useTheme();

  usePhoneSaverWatch();

  useEffect(() => {
    useSettings.getState().load(db);
    configureNotifications().catch(() => {});
  }, [db]);

  useEffect(() => {
    SystemUI.setBackgroundColorAsync(t.bg).catch(() => {});
  }, [t.bg]);

  // App font: wait for it once at start (max 1.5 s) so the first frame is not a font flash.
  const fontStyle = useSettings((s) => s.fontStyle);
  const [fontSettled, setFontSettled] = useState(false);
  useEffect(() => {
    if (!loaded) return;
    let done = false;
    const finish = () => {
      if (!done) setFontSettled(true);
      done = true;
    };
    const timer = setTimeout(finish, 1500);
    applyFont(fontStyle).finally(finish);
    return () => clearTimeout(timer);
  }, [loaded, fontStyle]);

  if (!loaded || !fontSettled) return <View style={{ flex: 1, backgroundColor: t.bg }} />;

  const screens = (
    <>
      <Stack screenOptions={{ header: (p) => <GlassNavBar {...p} />, contentStyle: { backgroundColor: t.bg } }}>
        <Stack.Protected guard={!authed} redirectTo="(tabs)">
          <Stack.Screen name="login" options={{ headerShown: false, animation: 'fade' }} />
        </Stack.Protected>
        <Stack.Protected guard={authed} redirectTo="login">
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="transaction/new" options={{ title: 'Add transaction', presentation: 'modal' }} />
          <Stack.Screen name="transaction/[id]" options={{ title: 'Edit transaction', presentation: 'modal' }} />
          <Stack.Screen name="sms" options={{ title: 'SMS auto-import' }} />
          <Stack.Screen name="sms-senders" options={{ title: 'Sender IDs' }} />
          <Stack.Screen name="budgets" options={{ title: 'Budgets' }} />
          <Stack.Screen name="credit-cards" options={{ title: 'Credit cards' }} />
          <Stack.Screen name="account-group" options={{ title: 'Account group' }} />
          <Stack.Screen name="salary" options={{ title: 'Salary split' }} />
          <Stack.Screen name="accounts" options={{ title: 'Accounts' }} />
          <Stack.Screen name="categories" options={{ title: 'Categories' }} />
          <Stack.Screen name="bills" options={({ route }) => {
            const params = route.params as { section?: string; emiCard?: string } | undefined;
            return { title: params?.section === 'loans' || params?.emiCard ? 'Loans & EMIs' : params?.section === 'bills' ? 'Bills & subscriptions' : 'Bills & recurring' };
          }} />
          <Stack.Screen name="compare" options={{ title: 'Compare months' }} />
          <Stack.Screen name="rules" options={{ title: 'Merchant rules' }} />
          <Stack.Screen name="data" options={{ title: 'CSV & backup' }} />
          <Stack.Screen name="settings" options={{ title: 'Profile & settings' }} />
          <Stack.Screen name="appearance" options={{ title: 'Appearance' }} />
          <Stack.Screen name="receipts" options={{ title: 'Bills & receipts' }} />
          <Stack.Screen name="pocket" options={{ title: 'Pocket savings' }} />
          <Stack.Screen name="sheets" options={{ title: 'Google Sheets' }} />
          <Stack.Screen name="goals" options={{ title: 'Savings goals' }} />
          <Stack.Screen name="lent" options={{ title: 'Money reminders' }} />
          <Stack.Screen name="borrow" options={{ title: 'Money borrowed' }} />
          <Stack.Screen name="splits" options={{ title: 'Split with friends' }} />
          <Stack.Screen name="pf" options={{ title: 'Provident fund' }} />
          <Stack.Screen name="card-emi" options={{ title: 'Convert to EMI' }} />
          <Stack.Screen name="move" options={{ title: 'Move to…' }} />
          <Stack.Screen name="account-move" options={{ title: 'Move to another account' }} />
          <Stack.Screen name="loan" options={{ title: 'Loan details' }} />
          <Stack.Screen name="people" options={{ title: 'People & SMS names' }} />
          <Stack.Screen name="notifications" options={{ title: 'Notifications' }} />
        </Stack.Protected>
      </Stack>
      <WhenVerified><AppServices /></WhenVerified>
      {authed ? <LockGate /> : null}
      <ToastHost />
      <StatusBar style={t.dark ? 'light' : 'dark'} />
    </>
  );
  return user ? <DeviceGate key={user.id} user={user} onBlocked={disableSmsAlerts}>{screens}</DeviceGate> : screens;
}

/** Background jobs while the app is open: SMS sync, live SMS, due bills, Drive backup. */
function AppServices() {
  const db = useSQLiteContext();
  const offline = useAccess()?.offline;
  const smsEnabled = useSettings((s) => s.smsEnabled);
  const hide = useSettings(s => s.hideAmounts);
  const live = useSettings((s) => s.smsLiveListen);
  const currency = useSettings((s) => s.currency);
  const granted = useSmsPermission((s) => s.granted);
  const saver = useBatterySaver();
  const version = useDataVersion(s => s.version);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setForeground(s === 'active'));
    return () => sub.remove();
  }, []);

  /**
   * Refresh the Google session; upload the daily Drive backup when due. A Drive backup made by another
   * phone (or before a reinstall) is never overwritten on its own: the user is asked to restore it instead.
   */
  const driveLooked = useRef(false);
  const driveRunning = useRef(false);
  const driveBackup = useCallback(async () => {
    if (offline || driveRunning.current) return;
    driveRunning.current = true;
    try {
      const s = useSettings.getState();
      if (!s.authUser) return;
      const user = await googleRestore();
      if (!user || user.id !== s.authUser.id || !hasDriveAccess(user.id)) return;
      // the user's schedule (Backup screen): daily / weekly on a weekday / monthly on a date, at a time
      const due = s.driveAutoBackup && backupDue(planFromSettings(s), s.driveLastBackup, Date.now());
      // this phone never used Drive (new phone / reinstall / reset): look for an old backup once per launch
      const fresh = !s.driveSeenModified && !s.driveLastBackup && !driveLooked.current;
      // battery saver: the upload waits until the phone is on the charger
      const saverWait = due && isSaverOn() && !(await onCharger());
      if (!fresh && (!due || saverWait)) return;
      driveLooked.current = true;
      const { file, fromOtherPhone } = await driveBackupStatus();
      if (file && fromOtherPhone) {
        if (useSettings.getState().driveAskedFor !== file.modifiedTime) {
          await s.set(db, 'driveAskedFor', file.modifiedTime);
          await addNotification(db, {
            id: `drive-found:${file.modifiedTime}`,
            kind: 'backup',
            title: 'Backup found in Google Drive',
            body: `From ${dayjs(file.modifiedTime).format('D MMM YYYY, h:mm A')}. Auto backup is paused until you restore it or replace it.`,
            url: '/data',
          });
          await askDriveRestore(db, file);
        }
        return;
      }
      if (due && !saverWait) {
        await backupToDrive(db, file);
        await addNotification(db, { kind: 'backup', title: 'Backed up to Google Drive', body: 'Auto backup on your schedule.', url: '/data' });
      }
    } catch (e) {
      console.warn('drive backup failed', e);
      await addNotification(db, { kind: 'backup', title: 'Auto backup failed', body: (e as Error).message.slice(0, 200), url: '/data' }).catch(() => {});
    } finally {
      driveRunning.current = false;
    }
  }, [db, offline]);

  // App open when the scheduled time comes: back up then (a closed app catches up on the next open).
  const autoBackup = useSettings((s) => s.driveAutoBackup);
  const signedIn = useSettings((s) => !!s.authUser);
  useEffect(() => {
    if (!autoBackup || !signedIn || !foreground || saver) return;
    const id = setInterval(() => {
      const s = useSettings.getState();
      if (backupDue(planFromSettings(s), s.driveLastBackup, Date.now())) driveBackup();
    }, 60_000);
    return () => clearInterval(id);
  }, [autoBackup, signedIn, foreground, saver, driveBackup]);

  /** Google Sheets auto refresh when its interval is due. */
  const sheetTick = useCallback(async () => {
    if (offline || !sheetSyncDue()) return;
    try {
      const r = await runSheetSync(db);
      if (r?.added) {
        const title = `${r.added} new row${r.added > 1 ? 's' : ''} from Google Sheet`;
        toast(title);
        await addNotification(db, { kind: 'sheet', title, body: 'Added as transactions.', url: '/transactions' });
      }
    } catch (e) {
      console.warn('sheet sync failed', e);
    }
  }, [db, offline]);

  // while the app stays open: check every minute (battery saver: only on open / pull to refresh)
  useEffect(() => {
    if (saver) return;
    const id = setInterval(sheetTick, 60_000);
    return () => clearInterval(id);
  }, [sheetTick, saver]);

  const sync = useCallback(async () => {
    try {
      await loadPersonAliases(db).catch(() => {});
      // once: entries an older build added from loan notices ("EMI … will be processed on…") / lender receipts
      if ((useSettings.getState().smsRepair ?? 0) < 1) {
        const fixed = await repairMisreadSms(db).catch(() => 0);
        await useSettings.getState().set(db, 'smsRepair', 1);
        if (fixed) await addNotification(db, { kind: 'sms', title: `${fixed} loan EMI notice${fixed > 1 ? 's' : ''} taken out of Activity`, body: 'They said an EMI will be debited (or the lender got it); the bank debit SMS is the payment. See SMS → Upcoming.', url: '/sms?tab=upcoming' });
      }
      const bills = await processDueRecurring(db);
      // EMIs / bills past their date and not marked paid: keep the daily reminders going
      await refreshOverdueReminders(db).catch(() => 0);
      // card purchases on EMI: their interest / fee entries that fell due
      await syncCardEmis(db).catch(() => 0);
      // reminders an older card build set and nothing updates now
      await cancelOldCardReminders(db).catch(() => 0);
      if (bills) {
        bumpData();
        await addNotification(db, { kind: 'bill', title: `${bills} bill${bills > 1 ? 's' : ''} added automatically`, body: 'Bills set to auto-add were recorded.', url: '/transactions' });
      }
      const res = await scanInbox(db);
      // SMS that came while the app was closed are now imported: swap their alerts for one summary
      if (res) SmsReader.clearNotifications();
      const notified = res && (res.added || res.pending || res.matched || res.repaid) ? await notifySmsImport(res, db) : false;
      if (!notified && res?.added) toast(`${res.added} transaction${res.added > 1 ? 's' : ''} added from SMS`);
      else if (!notified && res?.repaid) toast(`${res.repaid} money reminder${res.repaid > 1 ? 's' : ''} paid back (from SMS)`);
      else if (!notified && res?.matched) toast(`${res.matched} SMS matched entries you added`, 'info');
      else if (!notified && res?.pending) toast(`${res.pending} bank SMS waiting for review`, 'info');
      if (bills || res?.added) await checkBudgetAlerts(db);
      // reminders that fired while the app was closed go on the Notifications screen
      await syncNotificationList(db);
    } catch (e) {
      console.warn('sync failed', e);
    }
    await driveBackup();
    await sheetTick();
  }, [db, driveBackup, sheetTick]);

  useEffect(() => {
    if (!foreground) return;
    const midnight = setTimeout(bumpData, dayjs().endOf('day').valueOf() - Date.now() + 1000);
    const timer = setTimeout(() => syncCardAlerts(db).catch(e => console.warn('Card reminders', e)), 800);
    return () => { clearTimeout(timer); clearTimeout(midnight); };
  }, [db, foreground, version]);

  // bills / receipts of deleted entries (or after a restore / reset): rows and files go
  useEffect(() => {
    sweepAttachments(db).catch((e) => console.warn('attachments sweep', e));
  }, [db]);

  useEffect(() => {
    useSmsPermission.getState().refresh();
    sync();
    // Remounted after each verified foreground return.
    bumpData();
  }, [sync]);

  useEffect(() => {
    if (!smsEnabled || !live || !granted || !SmsReader.hasReceivePermission()) return;
    // battery saver: listen only while the app is on screen; the inbox scan on open catches up
    if (saver && !foreground) return;
    return SmsReader.onSmsReceived(async (sms) => {
      const r = await processSmsBatch(db, [sms]);
      // a notification (shown as a banner in the app too); the toast is the fallback without permission
      const notified = await notifySmsImport(r, db);
      if (notified) {
        if (r.added) await checkBudgetAlerts(db);
        return;
      }
      const first = r.addedTxns[0];
      if (first) toast(`${first.type === 'income' ? 'Credited' : first.type === 'transfer' ? 'Transferred' : 'Spent'} ${formatMoney(first.amount, currency, { hide })}${first.merchant ? ` · ${first.merchant}` : ''}`);
      else if (r.cardNotices) toast('Credit card update · check Credit cards', 'info');
      else if (r.matched) toast('Bank SMS matched the entry you added', 'info');
      else if (r.repaidTxns[0]) toast(`Got ${formatMoney(r.repaidTxns[0].amount, currency, { hide })} back from ${r.repaidTxns[0].person}`);
      else if (r.pending) toast('New bank SMS waiting for review', 'info');
      else if (r.upcoming) toast('Upcoming auto-debit detected', 'info');
      if (r.added) await checkBudgetAlerts(db);
    });
  }, [db, smsEnabled, live, granted, currency, hide, saver, foreground]);

  // Notifications for bank SMS that arrive while the app is closed (APK only: native receiver).
  const notify = useSettings((s) => s.smsNotify);
  const senderMode = useSettings((s) => s.smsSenderMode);
  const senders = useSettings((s) => s.smsSenders);
  const blocked = useSettings((s) => s.smsBlocked);
  useEffect(() => {
    if (!SmsReader.available) return;
    SmsReader.configureBackground({
      // battery saver: no closed-app SMS alerts (the receiver is switched off, the app is not woken up)
      enabled: smsEnabled && notify && !saver,
      only: senderMode === 'only',
      senders: senders.filter((x) => x.enabled).map((x) => senderKey(x.code)).filter((k) => k.length >= 2),
      blocked: blocked.map(senderKey).filter((k) => k.length >= 2),
      openUrl: Linking.createURL(SMS_NOTIFY_URL),
    });
  }, [smsEnabled, notify, senderMode, senders, blocked, saver]);

  // Android 13+: ask once for notification permission when SMS alerts are on
  useEffect(() => {
    if (smsEnabled && notify && granted) ensureNotificationPermission().catch(() => {});
  }, [smsEnabled, notify, granted]);

  // tapping a phone notification opens its screen (that entry, Budgets, Money reminders…) and marks it read in the list
  useEffect(
    () =>
      onNotificationTap((url, n) => {
        router.push(url as typeof SMS_NOTIFY_URL);
        captureNotification(db, n)
          .then((nid) => {
            const id = nid ?? (n.request.content.data as { nid?: string } | undefined)?.nid;
            if (id) return markNotificationRead(db, id);
          })
          .catch(() => {});
      }),
    [db],
  );
  // shown while the app is open: on the list too
  useEffect(() => onNotificationShown(db), [db]);

  return null;
}

/** Biometric / device-PIN lock on launch and after 30 s in background. */
function LockGate() {
  const enabled = useSettings((s) => s.appLock);
  const t = useTheme();
  // Locked from launch when the lock is on; turning it on later locks on the next return from background.
  const [locked, setLocked] = useState(enabled);
  const bgAt = useRef(0);
  const prompting = useRef(false);

  const unlock = useCallback(async () => {
    if (prompting.current) return;
    prompting.current = true;
    try {
      const res = await LocalAuthentication.authenticateAsync({ promptMessage: 'Unlock Money Manager' });
      if (res.success) setLocked(false);
    } finally {
      prompting.current = false;
    }
  }, []);

  const promptOnLaunch = useEffectEvent(() => {
    if (enabled) unlock();
  });
  useEffect(() => {
    promptOnLaunch();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background') bgAt.current = Date.now();
      if (s === 'active' && bgAt.current && Date.now() - bgAt.current > 30_000) {
        setLocked(true);
        unlock();
      }
    });
    return () => sub.remove();
  }, [enabled, unlock]);

  if (!enabled || !locked) return null;
  return (
    <LinearGradient colors={t.gradient} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', gap: 16, padding: 32 }}>
      <Icon name="shield-lock" size={64} color="#fff" />
      <T v="title" color="#fff">
        Money Manager is locked
      </T>
      <Button title="Unlock" icon="fingerprint" onPress={unlock} variant="secondary" style={{ alignSelf: 'stretch' }} />
    </LinearGradient>
  );
}
