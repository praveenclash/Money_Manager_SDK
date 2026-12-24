import React, { useState } from 'react';
import { Platform, Pressable, View } from 'react-native';
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';
import dayjs from 'dayjs';
import { useSQLiteContext } from 'expo-sqlite';
import { useSettings } from '@/store/settings';
import { useBatterySaver } from '@/store/battery';
import { backupDue, describePlan, nextSlot, planFromSettings, type BackupEvery } from '@/lib/backupSchedule';
import { useTheme } from '@/theme';
import { useNow } from '@/hooks/useDbQuery';
import { Chip, ChipRow, Icon, Segmented, SwitchRow, T } from './ui';

// Monday first, like a calendar week here
const WEEK: { day: number; label: string }[] = [
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
  { day: 6, label: 'Sat' },
  { day: 0, label: 'Sun' },
];
const MONTH_DAYS = Array.from({ length: 28 }, (_, i) => i + 1);
const QUICK_TIMES: [number, number][] = [
  [2, 0],
  [9, 0],
  [13, 0],
  [21, 0],
  [23, 0],
];

/** Backup screen → Auto backup: on / off, how often, which day, what time. */
export function BackupSchedule({ disabled }: { disabled?: boolean }) {
  const db = useSQLiteContext();
  const t = useTheme();
  const s = useSettings();
  const saver = useBatterySaver();
  const [timeOpen, setTimeOpen] = useState(false);
  const plan = planFromSettings(s);
  // refreshed each time the screen comes into view
  const now = useNow();
  const due = backupDue(plan, s.driveLastBackup, now);

  const setEvery = (v: BackupEvery) => s.set(db, 'driveBackupEvery', v);
  const setTime = async (h: number, m: number) => {
    await s.set(db, 'driveBackupHour', h);
    await s.set(db, 'driveBackupMinute', m);
  };
  const onPick = (e: DateTimePickerEvent, d?: Date) => {
    if (Platform.OS === 'android') setTimeOpen(false);
    if (e.type === 'set' && d) setTime(d.getHours(), d.getMinutes());
  };

  return (
    <View style={{ gap: 10 }}>
      <SwitchRow
        icon="calendar-refresh"
        title="Auto backup"
        subtitle={s.driveAutoBackup ? describePlan(plan) : 'Off: back up only when you tap Back up now'}
        value={s.driveAutoBackup}
        onChange={(v) => s.set(db, 'driveAutoBackup', v)}
        disabled={disabled}
      />
      {s.driveAutoBackup && !disabled ? (
        <View style={{ gap: 10 }}>
          <Segmented
            options={[
              { key: 'daily', label: 'Daily' },
              { key: 'weekly', label: 'Weekly' },
              { key: 'monthly', label: 'Monthly' },
            ]}
            value={s.driveBackupEvery}
            onChange={setEvery}
          />

          {s.driveBackupEvery === 'weekly' ? (
            <View style={{ gap: 6 }}>
              <T v="small">On</T>
              <ChipRow>
                {WEEK.map((w) => (
                  <Chip key={w.day} label={w.label} selected={s.driveBackupWeekday === w.day} onPress={() => s.set(db, 'driveBackupWeekday', w.day)} />
                ))}
              </ChipRow>
            </View>
          ) : null}

          {s.driveBackupEvery === 'monthly' ? (
            <View style={{ gap: 6 }}>
              <T v="small">On day</T>
              <ChipRow>
                {MONTH_DAYS.map((d) => (
                  <Chip key={d} label={String(d)} selected={s.driveBackupMonthDay === d} onPress={() => s.set(db, 'driveBackupMonthDay', d)} />
                ))}
                <Chip label="Last day" selected={s.driveBackupMonthDay === 0} onPress={() => s.set(db, 'driveBackupMonthDay', 0)} />
              </ChipRow>
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            <T v="small">At</T>
            <ChipRow>
              <Pressable
                onPress={() => setTimeOpen(true)}
                accessibilityLabel="Pick backup time"
                style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, backgroundColor: t.primarySoft }}
              >
                <Icon name="clock-outline" size={16} color={t.primary} />
                <T v="label" color={t.primary}>
                  {dayjs().hour(s.driveBackupHour).minute(s.driveBackupMinute).format('h:mm A')}
                </T>
              </Pressable>
              {QUICK_TIMES.map(([h, m]) => (
                <Chip
                  key={`${h}:${m}`}
                  label={dayjs().hour(h).minute(m).format('h A')}
                  selected={s.driveBackupHour === h && s.driveBackupMinute === m}
                  onPress={() => setTime(h, m)}
                />
              ))}
            </ChipRow>
            {timeOpen ? (
              <DateTimePicker
                value={dayjs().hour(s.driveBackupHour).minute(s.driveBackupMinute).toDate()}
                mode="time"
                display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                onChange={onPick}
              />
            ) : null}
            {timeOpen && Platform.OS === 'ios' ? (
              <Pressable onPress={() => setTimeOpen(false)} style={{ alignSelf: 'flex-end' }}>
                <T v="label" color={t.primary}>
                  Done
                </T>
              </Pressable>
            ) : null}
          </View>

          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start' }}>
            <Icon name="information-outline" size={16} color={t.textMuted} />
            <T v="tiny" style={{ flex: 1 }}>
              {`${due ? 'Due now: backs up while the app is open.' : `Next backup: ${dayjs(nextSlot(plan, now)).format('ddd, D MMM, h:mm A')}.`} It runs at this time if the app is open; if the app is closed, it backs up the next time you open it.${saver ? ' Battery saver is on, so it waits until the phone is charging.' : ''}`}
            </T>
          </View>
        </View>
      ) : null}
    </View>
  );
}
