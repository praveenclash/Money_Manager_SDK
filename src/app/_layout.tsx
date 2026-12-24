import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { AppState, Platform, View } from 'react-native';
import { Stack, router } from 'expo-router';
import * as Linking from 'expo-linking';
import { StatusBar } from 'expo-status-bar';
import { SQLiteProvider, useSQLiteContext } from 'expo-sqlite';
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
import { bumpData } from '@/store/dataVersion';
import { useTheme } from '@/theme';
import { Button, Icon, T, ToastHost, toast } from '@/components/ui';
import { GlassNavBar } from '@/components/NavBar';
import { configureNotifications, checkBudgetAlerts, ensureNotificationPermission, notifySmsImport, onNotificationTap, SMS_NOTIFY_URL } from '@/lib/notify';
import { processDueRecurring } from '@/lib/recurring';
import { processSmsBatch, scanInbox, senderKey, useSmsPermission } from '@/lib/smsImport';
import { formatMoney } from '@/lib/format';
import { googleRestore } from '@/lib/google';
import { backupToDrive } from '@/lib/drive';
import { runSheetSync, sheetSyncDue } from '@/lib/sheets';
import { SmsReader } from '@modules/sms-reader';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Plugged in (charging or full): heavy jobs are fine even with the battery saver on. */
async function onCharger() {
  try {
    const st = await Battery.getBatteryStateAsync();
    return st === Battery.BatteryState.CHARGING || st === Battery.BatteryState.FULL;
  } catch {
    return false;
  }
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
  const authed = useSettings((s) => !!s.authUser || s.authSkipped);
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

  return (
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
          <Stack.Screen name="accounts" options={{ title: 'Accounts' }} />
          <Stack.Screen name="categories" options={{ title: 'Categories' }} />
          <Stack.Screen name="bills" options={{ title: 'Bills & recurring' }} />
          <Stack.Screen name="compare" options={{ title: 'Compare months' }} />
          <Stack.Screen name="rules" options={{ title: 'Merchant rules' }} />
          <Stack.Screen name="data" options={{ title: 'CSV & backup' }} />
          <Stack.Screen name="settings" options={{ title: 'Profile' }} />
          <Stack.Screen name="sheets" options={{ title: 'Google Sheets' }} />
          <Stack.Screen name="goals" options={{ title: 'Savings goals' }} />
          <Stack.Screen name="lent" options={{ title: 'Money reminders' }} />
        </Stack.Protected>
      </Stack>
      {authed ? <AppServices /> : null}
      {authed ? <LockGate /> : null}
      <ToastHost />
      <StatusBar style={t.dark ? 'light' : 'dark'} />
    </>
  );
}

/** Background jobs while the app is open: SMS sync, live SMS, due bills, Drive backup. */
function AppServices() {
  const db = useSQLiteContext();
  const smsEnabled = useSettings((s) => s.smsEnabled);
  const live = useSettings((s) => s.smsLiveListen);
  const currency = useSettings((s) => s.currency);
  const granted = useSmsPermission((s) => s.granted);
  const saver = useBatterySaver();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setForeground(s === 'active'));
    return () => sub.remove();
  }, []);

  /** Refresh the Google session; upload the daily Drive backup when due. */
  const driveBackup = useCallback(async () => {
    const s = useSettings.getState();
    if (!s.authUser) return;
    const user = await googleRestore();
    if (user) await s.set(db, 'authUser', user);
    if (!user || !s.driveAutoBackup || Date.now() - s.driveLastBackup < DAY_MS) return;
    // battery saver: the upload waits until the phone is on the charger
    if (isSaverOn() && !(await onCharger())) return;
    try {
      await backupToDrive(db);
      await s.set(db, 'driveLastBackup', Date.now());
    } catch (e) {
      console.warn('drive backup failed', e);
    }
  }, [db]);

  /** Google Sheets auto refresh when its interval is due. */
  const sheetTick = useCallback(async () => {
    if (!sheetSyncDue()) return;
    try {
      const r = await runSheetSync(db);
      if (r?.added) toast(`${r.added} new row${r.added > 1 ? 's' : ''} from Google Sheet`);
    } catch (e) {
      console.warn('sheet sync failed', e);
    }
  }, [db]);

  // while the app stays open: check every minute (battery saver: only on open / pull to refresh)
  useEffect(() => {
    if (saver) return;
    const id = setInterval(sheetTick, 60_000);
    return () => clearInterval(id);
  }, [sheetTick, saver]);

  const sync = useCallback(async () => {
    try {
      const bills = await processDueRecurring(db);
      if (bills) bumpData();
      const res = await scanInbox(db);
      // SMS that came while the app was closed are now imported: swap their alerts for one summary
      if (res) SmsReader.clearNotifications();
      const notified = res && (res.added || res.pending || res.matched) ? await notifySmsImport(res) : false;
      if (!notified && res?.added) toast(`${res.added} transaction${res.added > 1 ? 's' : ''} added from SMS`);
      else if (!notified && res?.matched) toast(`${res.matched} SMS matched entries you added`, 'info');
      else if (!notified && res?.pending) toast(`${res.pending} bank SMS waiting for review`, 'info');
      if (bills || res?.added) await checkBudgetAlerts(db);
    } catch (e) {
      console.warn('sync failed', e);
    }
    await driveBackup();
    await sheetTick();
  }, [db, driveBackup, sheetTick]);

  useEffect(() => {
    useSmsPermission.getState().refresh();
    sync();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') {
        useSmsPermission.getState().refresh();
        sync();
      }
    });
    return () => sub.remove();
  }, [sync]);

  useEffect(() => {
    if (!smsEnabled || !live || !granted || !SmsReader.hasReceivePermission()) return;
    // battery saver: listen only while the app is on screen; the inbox scan on open catches up
    if (saver && !foreground) return;
    return SmsReader.onSmsReceived(async (sms) => {
      const r = await processSmsBatch(db, [sms]);
      // a notification (shown as a banner in the app too); the toast is the fallback without permission
      const notified = await notifySmsImport(r);
      if (notified) {
        if (r.added) await checkBudgetAlerts(db);
        return;
      }
      const first = r.addedTxns[0];
      if (first) toast(`${first.type === 'income' ? 'Credited' : 'Spent'} ${formatMoney(first.amount, currency)}${first.merchant ? ` · ${first.merchant}` : ''}`);
      else if (r.matched) toast('Bank SMS matched the entry you added', 'info');
      else if (r.pending) toast('New bank SMS waiting for review', 'info');
      else if (r.upcoming) toast('Upcoming auto-debit detected', 'info');
      if (r.added) await checkBudgetAlerts(db);
    });
  }, [db, smsEnabled, live, granted, currency, saver, foreground]);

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

  // tapping an SMS notification opens the SMS screen
  useEffect(() => onNotificationTap((url) => router.push(url as typeof SMS_NOTIFY_URL)), []);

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
