import React, { useState } from 'react';
import { Linking, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import * as Clipboard from 'expo-clipboard';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { useTheme, withAlpha } from '@/theme';
import { useSettings } from '@/store/settings';
import { describeSync, runSheetSync, SHEET_SCRIPT, SHEET_TAB_IN, sheetLinkKind } from '@/lib/sheets';
import { Button, Card, Chip, Grid, Icon, IconCircle, Input, Screen, SectionTitle, SwitchRow, T, toast } from '@/components/ui';

dayjs.extend(relativeTime);

const INTERVALS = [
  { min: 0, label: 'Off' },
  { min: 15, label: '15 min' },
  { min: 30, label: '30 min' },
  { min: 60, label: '1 hour' },
  { min: 180, label: '3 hours' },
  { min: 360, label: '6 hours' },
  { min: 720, label: '12 hours' },
  { min: 1440, label: 'Daily' },
];

const KIND_INFO = {
  script: { icon: 'check-decagram', text: 'Apps Script link — can send data and read new rows', ok: true },
  sheet: { icon: 'eye-outline', text: 'Sheet link — read only (adds rows from this tab)', ok: true },
  invalid: { icon: 'alert-circle-outline', text: 'Not a Google Sheets / Apps Script link', ok: false },
  empty: { icon: 'link-variant', text: 'Paste a link to start', ok: false },
} as const;

export default function SheetsScreen() {
  const t = useTheme();
  const db = useSQLiteContext();
  const s = useSettings();
  const [url, setUrl] = useState(s.sheetUrl);
  const [custom, setCustom] = useState(INTERVALS.some((i) => i.min === s.sheetIntervalMin) ? '' : String(s.sheetIntervalMin));
  const [busy, setBusy] = useState(false);
  const kind = sheetLinkKind(url);
  const info = KIND_INFO[kind];

  const saveUrl = async () => {
    if (url.trim() !== s.sheetUrl) await s.set(db, 'sheetUrl', url.trim());
  };

  const syncNow = async () => {
    await saveUrl();
    setBusy(true);
    try {
      const r = await runSheetSync(db);
      if (r) toast(describeSync(r));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const setRefresh = (min: number) => {
    s.set(db, 'sheetIntervalMin', min);
    toast(min ? `Auto refresh every ${min >= 60 ? `${min / 60} h` : `${min} min`}` : 'Auto refresh off');
  };

  return (
    <Screen>
      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <IconCircle icon="google-spreadsheet" color="#16A34A" size={48} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="h2">Google Sheets sync</T>
            <T v="small">Send your money data to a sheet and add rows from it — refreshed automatically.</T>
          </View>
        </View>
      </Card>

      {/* Setup steps */}
      <Card style={{ gap: 12 }}>
        <SectionTitle title="Set up (one time)" />
        {renderStep(1, 'Open a new Google Sheet', 'sheets.new opens a blank sheet in your Google account.', <Button title="Open Google Sheets" icon="open-in-new" small variant="secondary" onPress={() => Linking.openURL('https://sheets.new')} />)}
        {renderStep(
          2,
          'Add the script',
          'In the sheet: Extensions → Apps Script → delete what is there → paste → Save.',
          <Button
            title="Copy script"
            icon="content-copy"
            small
            variant="secondary"
            onPress={async () => {
              await Clipboard.setStringAsync(SHEET_SCRIPT);
              toast('Script copied');
            }}
          />,
        )}
        {renderStep(3, 'Deploy as web app', 'Deploy → New deployment → Web app → Execute as: Me → Who has access: Anyone → Deploy → allow access.')}
        {renderStep(4, 'Paste the Web app URL below', 'It looks like https://script.google.com/macros/s/…/exec')}
        <T v="tiny">Read-only option: share any sheet as “Anyone with the link can view” and paste its link — rows of that tab are added (no script needed).</T>
      </Card>

      {/* Link */}
      <Card style={{ gap: 10 }}>
        <SectionTitle title="Your link" />
        <Input
          value={url}
          onChangeText={setUrl}
          onBlur={saveUrl}
          placeholder="https://script.google.com/macros/s/…/exec"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          icon="link-variant"
        />
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, borderRadius: 14, backgroundColor: withAlpha(info.ok ? t.income : kind === 'invalid' ? t.danger : t.textMuted, 0.12) }}>
          <Icon name={info.icon} size={18} color={info.ok ? t.income : kind === 'invalid' ? t.danger : t.textMuted} />
          <T v="small" color={t.text} style={{ flex: 1 }}>
            {info.text}
          </T>
        </View>
        {kind === 'script' ? (
          <Input label="Secret (optional, same as SECRET in the script)" value={s.sheetSecret} onChangeText={(v) => s.set(db, 'sheetSecret', v)} placeholder="Leave empty if not set" autoCapitalize="none" secureTextEntry />
        ) : null}
      </Card>

      {/* What to sync */}
      <Card style={{ gap: 0 }}>
        <SectionTitle title="What to sync" />
        <SwitchRow
          icon="cloud-upload-outline"
          title="Send my data to the sheet"
          subtitle={kind === 'sheet' ? 'Needs the Apps Script link' : 'Tabs: Transactions, Monthly, Accounts, Categories'}
          value={s.sheetSend}
          onChange={(v) => s.set(db, 'sheetSend', v)}
          disabled={kind === 'sheet'}
        />
        <SwitchRow
          icon="table-arrow-down"
          title="Add rows from the sheet"
          subtitle={kind === 'sheet' ? 'Rows of the linked tab become transactions' : `Type new entries in the “${SHEET_TAB_IN}” tab`}
          value={s.sheetPull}
          onChange={(v) => s.set(db, 'sheetPull', v)}
        />
        <T v="tiny" style={{ marginTop: 6 }}>
          Columns: Date, Type (expense / income), Amount, Category, Account, Merchant, Note. Each row is added once; editing a row adds it as new.
        </T>
      </Card>

      {/* Refresh */}
      <Card style={{ gap: 10 }}>
        <SectionTitle title="Auto refresh" />
        <Grid minItemWidth={76} gap={8}>
          {INTERVALS.map((i) => (
            <Chip key={i.min} label={i.label} selected={s.sheetIntervalMin === i.min} onPress={() => {
              setCustom('');
              setRefresh(i.min);
            }} />
          ))}
        </Grid>
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8 }}>
          <View style={{ flex: 1 }}>
            <Input label="Custom (minutes)" value={custom} onChangeText={(v) => setCustom(v.replace(/\D/g, ''))} keyboardType="number-pad" placeholder="e.g. 45" maxLength={4} />
          </View>
          <Button
            title="Set"
            small
            variant="secondary"
            onPress={() => {
              const m = parseInt(custom, 10);
              if (!m || m < 5) return toast('At least 5 minutes', 'error');
              setRefresh(m);
            }}
          />
        </View>
        <T v="tiny">Refreshes while the app is open and every time you open it, when the time is due.</T>
      </Card>

      {/* Status */}
      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Icon name={!s.sheetLastSync ? 'cloud-outline' : s.sheetLastOk ? 'cloud-check-outline' : 'cloud-alert'} size={22} color={!s.sheetLastSync ? t.textMuted : s.sheetLastOk ? t.income : t.danger} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="label">{s.sheetLastSync ? `Last sync ${dayjs(s.sheetLastSync).fromNow()}` : 'Not synced yet'}</T>
            {s.sheetLastStatus ? <T v="small">{s.sheetLastStatus}</T> : null}
            {s.sheetIntervalMin && s.sheetLastSync ? <T v="tiny">Next: {dayjs(s.sheetLastSync + s.sheetIntervalMin * 60_000).format('D MMM, h:mm A')}</T> : null}
          </View>
        </View>
        <Button title="Sync now" icon="sync" variant="gradient" loading={busy} disabled={!info.ok} onPress={syncNow} />
      </Card>
    </Screen>
  );

  function renderStep(n: number, title: string, sub: string, action?: React.ReactNode) {
    return (
      <View key={n} style={{ flexDirection: 'row', gap: 12 }}>
        <View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: t.primary, alignItems: 'center', justifyContent: 'center' }}>
          <T v="small" color="#fff" style={{ fontWeight: '800' }}>
            {n}
          </T>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
          <T v="label">{title}</T>
          <T v="small">{sub}</T>
          {action ? <View style={{ alignSelf: 'flex-start' }}>{action}</View> : null}
        </View>
      </View>
    );
  }
}
