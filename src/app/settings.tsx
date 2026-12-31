import React, { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import dayjs from 'dayjs';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import * as LocalAuthentication from 'expo-local-authentication';
import Constants from 'expo-constants';
import { useSettings } from '@/store/settings';
import { resetAll, wipeAll } from '@/db/repo';
import { cancelAllNotifications, cancelNotification, scheduleDailyReminder } from '@/lib/notify';
import { applyFont } from '@/theme/fonts';
import { CitySharing } from '@/components/DeviceGate';
import { AppearanceCard } from '@/components/AppearanceCard';
import { Button, Card, Chip, ChipRow, HeroCard, Icon, Input, Row, Screen, SectionTitle, SwitchRow, T, toast } from '@/components/ui';
import { Avatar } from '@/components/Avatar';
import { useDbQuery } from '@/hooks/useDbQuery';
import { BatterySaverCard } from '@/components/BatterySaverCard';
import { googleSignOut } from '@/lib/google';

const CURRENCIES = ['₹', '$', '€', '£', 'AED ', 'S$', 'RM '];

export default function Settings() {
  const db = useSQLiteContext();
  const s = useSettings();
  const [name, setName] = useState(s.userName);
  const user = s.authUser;
  const { data: stats } = useDbQuery(
    async (db) => {
      const r = await db.getFirstAsync<{ txns: number; accounts: number; files: number }>(
        `SELECT (SELECT COUNT(*) FROM transactions) AS txns, (SELECT COUNT(*) FROM accounts WHERE archived = 0) AS accounts,
                (SELECT COUNT(*) FROM attachments x JOIN transactions t ON t.id = x.txn_id) AS files`,
      );
      return r ?? { txns: 0, accounts: 0, files: 0 };
    },
    [],
    { txns: 0, accounts: 0, files: 0 },
  );

  const signOut = () =>
    Alert.alert('Sign out?', 'Your data stays on this phone. Only this Google account can reopen it. Drive backup stops until you sign in again.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: async () => {
          await googleSignOut();
          await s.set(db, 'authUser', null);
          await s.set(db, 'authSkipped', false);
        },
      },
    ]);

  const toggleLock = async (v: boolean) => {
    if (v) {
      const [hw, enrolled] = await Promise.all([LocalAuthentication.hasHardwareAsync(), LocalAuthentication.isEnrolledAsync()]);
      if (!hw || !enrolled) return toast('Set up fingerprint / face / screen lock on the phone first', 'error');
      const r = await LocalAuthentication.authenticateAsync({ promptMessage: 'Confirm to enable app lock' });
      if (!r.success) return;
    }
    await s.set(db, 'appLock', v);
  };

  const setReminder = async (on: boolean, hour = s.reminderHour) => {
    await cancelNotification(s.reminderNotificationId);
    let id = '';
    if (on) {
      id = (await scheduleDailyReminder(hour)) ?? '';
      if (!id) {
        toast('Notification permission denied', 'error');
        on = false;
      }
    }
    await s.set(db, 'reminderNotificationId', id);
    await s.set(db, 'dailyReminder', on);
    await s.set(db, 'reminderHour', hour);
    if (on) toast(`Daily reminder at ${hour > 12 ? hour - 12 : hour} ${hour >= 12 ? 'PM' : 'AM'}`);
  };

  return (
    <Screen>
      <HeroCard style={{ alignItems: 'center', gap: 6, paddingTop: 24 }}>
        <Avatar size={92} ring="rgba(255,255,255,0.85)" />
        <Text style={{ color: '#fff', fontSize: 21, fontWeight: '800', marginTop: 6 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
          {user ? (user.name ?? user.email) : s.userName || 'Not signed in'}
        </Text>
        <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 13 }} numberOfLines={1}>
          {user ? user.email : 'Sign in with Google for Drive backup'}
        </Text>
        {user ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.2)', marginTop: 2 }}>
            <Icon name="google" size={13} color="#fff" />
            <Text style={{ color: '#fff', fontSize: 11, fontWeight: '700' }}>Signed in with Google</Text>
          </View>
        ) : null}
        <View style={{ flexDirection: 'row', alignSelf: 'stretch', marginTop: 12, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.35)' }}>
          <ProfileStat value={String(stats.txns)} label="Transactions" />
          <ProfileStat value={String(stats.accounts)} label="Accounts" />
          <ProfileStat value={user ? (s.driveLastBackup ? dayjs(s.driveLastBackup).format('D MMM') : 'Not yet') : 'Off'} label="Drive backup" />
        </View>
      </HeroCard>
      <CitySharing />

      <View style={{ flexDirection: 'row', gap: 8 }}>
        {user ? (
          <Button title="Sign out" icon="logout" variant="secondary" small style={{ flex: 1 }} onPress={signOut} />
        ) : (
          <Button title="Sign in with Google" icon="google" variant="gradient" small style={{ flex: 1 }} onPress={() => s.set(db, 'authSkipped', false)} />
        )}
        <Button title="Backup" icon="cloud-upload-outline" variant="secondary" small style={{ flex: 1 }} onPress={() => router.push('/data')} />
      </View>

      <Card style={{ gap: 12 }}>
        <SectionTitle title="Your details" />
        <Input label="Your name" value={name} onChangeText={setName} onBlur={() => s.set(db, 'userName', name.trim())} placeholder="Shown on the home screen" />
        <T v="small">Currency</T>
        <ChipRow>
          {CURRENCIES.map((c) => (
            <Chip key={c} label={c.trim()} selected={s.currency === c} onPress={() => s.set(db, 'currency', c)} />
          ))}
        </ChipRow>
        <T v="small">Month starts on (salary day)</T>
        <ChipRow>
          {[1, 5, 10, 15, 20, 25, 28].map((d) => (
            <Chip key={d} label={d === 1 ? '1st (calendar)' : `${d}th`} selected={s.monthStartDay === d} onPress={() => s.set(db, 'monthStartDay', d)} />
          ))}
        </ChipRow>
      </Card>

      <Card style={{ gap: 2 }}>
        <SectionTitle title="Payment settings" />
        <Row icon="bank-outline" title="Loans & EMIs" subtitle="Edit a loan to change its account, auto-add or reminders" onPress={() => router.push({ pathname: '/bills', params: { section: 'loans' } })} />
        <Row icon="credit-card-outline" title="Credit cards" subtitle="Credit limits, statement dates and due alerts" onPress={() => router.push('/credit-cards')} />
        <Row icon="account-multiple-check-outline" title="People & SMS names" subtitle="Who is who in bank SMS · account numbers" onPress={() => router.push('/people')} />
        <Row icon="calendar-clock" title="Bills & subscriptions" subtitle="Recurring dates and reminders" onPress={() => router.push({ pathname: '/bills', params: { section: 'bills' } })} />
      </Card>

      <AppearanceCard />

      <Card style={{ gap: 0 }}>
        <SectionTitle title="Security & privacy" />
        <SwitchRow icon="fingerprint" title="App lock" subtitle="Fingerprint / face / PIN on open" value={s.appLock} onChange={toggleLock} />
        <SwitchRow icon="eye-off-outline" title="Hide amounts" subtitle="Masks displayed amounts. Edit fields, exports and phone notifications may still show values." value={s.hideAmounts} onChange={(v) => s.set(db, 'hideAmounts', v)} />
      </Card>

      <Card style={{ gap: 0 }}>
        <SectionTitle title="Notifications" />
        <SwitchRow icon="bell-ring-outline" title="Budget alerts" subtitle="At 80% and 100% of a budget" value={s.budgetAlerts} onChange={(v) => s.set(db, 'budgetAlerts', v)} />
        <SwitchRow icon="alarm" title="Daily reminder" subtitle="To log cash spends" value={s.dailyReminder} onChange={(v) => setReminder(v)} />
        {s.dailyReminder ? (
          <ChipRow>
            {[8, 13, 19, 20, 21, 22].map((h) => (
              <Chip key={h} label={`${h > 12 ? h - 12 : h} ${h >= 12 ? 'PM' : 'AM'}`} selected={s.reminderHour === h} onPress={() => setReminder(true, h)} />
            ))}
          </ChipRow>
        ) : null}
      </Card>

      <BatterySaverCard />

      <Card style={{ gap: 0 }}>
        <SectionTitle title="Data" />
        <Row icon="message-processing-outline" title="SMS auto-import" subtitle="Permissions, review queue" onPress={() => router.push('/sms')} />
        <Row
          icon="paperclip"
          title="Bills & receipts"
          subtitle={stats.files ? `${stats.files} file${stats.files === 1 ? '' : 's'} · photos, PDF, CSV` : 'Photos, PDF and CSV you attach to entries'}
          onPress={() => router.push('/receipts')}
        />
        <Row icon="file-delimited-outline" title="CSV & backup" subtitle="Export, import, restore" onPress={() => router.push('/data')} />
        <Row icon="brain" title="Merchant rules" onPress={() => router.push('/rules')} />
      </Card>

      <Button
        title="Delete all transactions"
        icon="delete-forever"
        variant="danger"
        onPress={async () => {
          const counts = await db.getFirstAsync<{tx:number; loans:number; files:number; linked:number; bills:number}>(
            'SELECT (SELECT COUNT(*) FROM transactions) tx, (SELECT COUNT(*) FROM lendings) loans, (SELECT COUNT(*) FROM attachments) files, (SELECT COUNT(*) FROM pocket WHERE account_id IS NOT NULL) linked, (SELECT COUNT(*) FROM recurring) bills');
          if (!counts) return;
          Alert.alert('Delete transactions and reminders?',
            `${counts.tx} transactions, ${counts.loans} money reminders (including unpaid ones), ${counts.bills} bills and loans, ${counts.linked} linked Pocket entries and ${counts.files} receipt files will be removed. Budgets, SMS history, alerts and rules will also go. Accounts, categories, goals and separate Pocket savings stay. SMS may import again. Back up first and share receipts separately.`, [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Back up', onPress: () => router.push('/data') },
              { text: 'Delete listed data', style: 'destructive', onPress: async () => {
                await wipeAll(db);
                await cancelAllNotifications();
                if (s.dailyReminder) await setReminder(true);
                await s.set(db, 'smsLastScan', 0);
                toast('Transactions and reminders cleared');
              } },
            ]);
        }}
      />
      <Button
        title="Reset app"
        icon="restore-alert"
        variant="danger"
        onPress={() =>
          Alert.alert(
            'Reset the app?',
            `All local data is deleted, including Pocket savings, PF, borrowed money, splits, ${stats.files} receipt files (share separately before resetting), transactions, accounts, categories, budgets, bills, goals, money reminders, SMS history and settings. You are signed out and the app starts fresh, like a new install.\n\nBank SMS on the phone now (last 60 days) are read again on the next sync.\n\nThis cannot be undone. Take a backup first!`,
            [
              { text: 'Cancel', style: 'cancel' },
              { text: 'View receipts', onPress: () => router.push('/receipts') },
              {
                text: 'Reset',
                style: 'destructive',
                onPress: () =>
                  Alert.alert('Are you sure?', 'All your data will be gone.', [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Yes, reset',
                      style: 'destructive',
                      onPress: async () => {
                        try {
                          await cancelAllNotifications();
                          await googleSignOut().catch(() => {});
                          await resetAll(db);
                          await applyFont('system');
                          // settings table is empty now: the store falls back to defaults (signed out → sign-in screen)
                          await s.load(db);
                          toast('App reset');
                        } catch (e) {
                          toast(`Reset failed: ${(e as Error).message}`, 'error');
                        }
                      },
                    },
                  ]),
              },
            ],
          )
        }
      />
      <T v="tiny" style={{ textAlign: 'center' }}>
        Money Manager v{Constants.expoConfig?.version ?? '1.0.0'} · {user && s.driveLastBackup ? 'Last Drive backup ' + dayjs(s.driveLastBackup).format('D MMM YYYY') : 'Data stored on this device'}
      </T>
    </Screen>
  );
}

function ProfileStat({ value, label }: { value: string; label: string }) {
  return (
    <View style={{ flex: 1, alignItems: 'center', minWidth: 0 }}>
      <Text style={{ color: '#fff', fontSize: 17, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
        {value}
      </Text>
      <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 11 }} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}
