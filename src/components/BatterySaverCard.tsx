import React, { useEffect, useState } from 'react';
import { AppState, Linking, Platform, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import * as Battery from 'expo-battery';
import { useSettings } from '@/store/settings';
import { useBatterySaver, usePhoneSaver } from '@/store/battery';
import { useTheme, withAlpha } from '@/theme';
import { Card, Icon, Row, SectionTitle, SwitchRow, T } from './ui';

const WHAT_IT_DOES: { icon: string; text: string }[] = [
  { icon: 'message-off-outline', text: 'Bank SMS alerts while the app is closed are paused. SMS are still added when you open the app.' },
  { icon: 'sleep', text: 'Nothing runs when the app is in the background.' },
  { icon: 'google-spreadsheet', text: 'Google Sheet refresh only when you open the app or pull down.' },
  { icon: 'cloud-clock-outline', text: 'Daily Drive backup waits until the phone is charging.' },
  { icon: 'vibrate-off', text: 'No vibration and a plain background.' },
];

/** Profile → Battery: the app's own saver plus a shortcut to Android's per-app battery setting. */
export function BatterySaverCard() {
  const db = useSQLiteContext();
  const t = useTheme();
  const manual = useSettings((s) => s.batterySaver);
  const follow = useSettings((s) => s.batterySaverAuto);
  const set = useSettings((s) => s.set);
  const phone = usePhoneSaver((s) => s.on);
  const active = useBatterySaver();
  const optimized = useBatteryOptimization();

  const status = !active
    ? 'Off: the app works as usual'
    : manual
      ? 'On'
      : "On because the phone's Battery Saver is on";

  return (
    <Card style={{ gap: 0 }}>
      <SectionTitle title="Battery" />
      <SwitchRow icon="battery-heart-variant" title="Battery saver" subtitle={status} value={manual} onChange={(v) => set(db, 'batterySaver', v)} />
      <SwitchRow
        icon="battery-sync-outline"
        title="Turn on with phone's Battery Saver"
        subtitle={phone ? "Phone's Battery Saver is on now" : "Phone's Battery Saver is off now"}
        value={follow}
        onChange={(v) => set(db, 'batterySaverAuto', v)}
      />
      {active ? (
        <View style={{ gap: 8, padding: 12, marginTop: 6, marginBottom: 4, borderRadius: 14, backgroundColor: withAlpha(t.income, t.dark ? 0.14 : 0.08) }}>
          <T v="small" color={t.income} style={{ fontWeight: '600' }}>
            Saving battery
          </T>
          {WHAT_IT_DOES.map((x) => (
            <View key={x.icon} style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start' }}>
              <Icon name={x.icon} size={16} color={t.textMuted} />
              <T v="small" color={t.textMuted} style={{ flex: 1 }}>
                {x.text}
              </T>
            </View>
          ))}
        </View>
      ) : null}
      {Platform.OS === 'android' ? (
        <Row
          icon="cog-outline"
          title="Android battery setting for this app"
          subtitle={
            optimized === false
              ? 'Now: Unrestricted. Tap → Battery → Optimised or Restricted'
              : 'Tap → Battery → Restricted to stop all background use'
          }
          onPress={() => Linking.openSettings().catch(() => {})}
        />
      ) : null}
    </Card>
  );
}

/** Android's own per-app battery optimisation (null = unknown / not Android). Re-checked on return from Settings. */
function useBatteryOptimization() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let alive = true;
    const check = () =>
      Battery.isBatteryOptimizationEnabledAsync()
        .then((v) => alive && setOn(v))
        .catch(() => {});
    check();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') check();
    });
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return on;
}
