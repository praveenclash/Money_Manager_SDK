/**
 * Calendars on react-native-ui-datepicker (pure JS: works in Expo Go too),
 * themed with the app colours: range picker + single-day picker + a
 * "From → To" field that opens the range picker in a sheet.
 */
import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import DateTimePicker, { useDefaultStyles, type DateType } from 'react-native-ui-datepicker';
import dayjs from 'dayjs';
import { mix, useTheme, type Theme } from '@/theme';
import { familyFor, useFontStore } from '@/theme/fonts';
import { Button, Chip, ChipRow, Icon, Sheet, T, tapFeedback } from './ui';

const toMs = (d: DateType) => (d == null ? null : dayjs(d as Parameters<typeof dayjs>[0]).valueOf());

function useCalendarStyles(t: Theme) {
  const base = useDefaultStyles(t.dark ? 'dark' : 'light');
  // the picker draws its own Text, so pass the app font in through its label styles
  const font = useFontStore((x) => x.active);
  return useMemo(() => {
    const w = (weight: '500' | '600' | '700') => (font === 'system' ? { fontWeight: weight } : { fontFamily: familyFor(font, weight), fontWeight: 'normal' as const });
    return {
      ...base,
      header: { paddingBottom: 6 },
      month_selector_label: { fontSize: 16, ...w('700'), color: t.text },
      year_selector_label: { fontSize: 16, ...w('700'), color: t.text },
      button_prev: { width: 36, height: 36, borderRadius: 18, alignItems: 'center' as const, justifyContent: 'center' as const, backgroundColor: t.cardAlt },
      button_next: { width: 36, height: 36, borderRadius: 18, alignItems: 'center' as const, justifyContent: 'center' as const, backgroundColor: t.cardAlt },
      weekday_label: { color: t.textFaint, fontSize: 12, ...w('600') },
      day_label: { color: t.text, fontSize: 14, ...w('500') },
      day: { borderRadius: 999 },
      outside_label: { color: t.textFaint, opacity: 0.6 },
      disabled_label: { color: t.textFaint, opacity: 0.35 },
      today: { borderColor: t.primary, borderWidth: 1.5, borderRadius: 999 },
      today_label: { color: t.primary, ...w('700') },
      selected: { backgroundColor: t.primary, borderRadius: 999 },
      selected_label: { color: '#fff', ...w('700') },
      range_start: { backgroundColor: t.primary, borderRadius: 999 },
      range_end: { backgroundColor: t.primary, borderRadius: 999 },
      range_start_label: { color: '#fff', ...w('700') },
      range_end_label: { color: '#fff', ...w('700') },
      range_middle_label: { color: t.text, ...w('600') },
      // solid tint: translucent fills overlap cell-by-cell and show seams
      range_fill: { backgroundColor: mix(t.primary, t.card, t.dark ? 0.72 : 0.86) },
      range_fill_weekstart: { borderTopLeftRadius: 999, borderBottomLeftRadius: 999 },
      range_fill_weekend: { borderTopRightRadius: 999, borderBottomRightRadius: 999 },
      month_label: { color: t.text },
      year_label: { color: t.text },
      selected_month: { backgroundColor: t.primary, borderRadius: 12 },
      selected_month_label: { color: '#fff' },
      selected_year: { backgroundColor: t.primary, borderRadius: 12 },
      selected_year_label: { color: '#fff' },
      active_year: { borderColor: t.primary, borderWidth: 1 },
    };
  }, [base, t, font]);
}

const icons = (t: Theme) => ({
  IconPrev: <Icon name="chevron-left" size={22} color={t.text} />,
  IconNext: <Icon name="chevron-right" size={22} color={t.text} />,
});

/** Range calendar. `to` is the last day (inclusive); null while only the start is picked. */
export function RangeCalendar({ from, to, onChange, maxDate }: { from: number | null; to: number | null; onChange: (from: number | null, to: number | null) => void; maxDate?: number }) {
  const t = useTheme();
  const styles = useCalendarStyles(t);
  return (
    <DateTimePicker
      mode="range"
      startDate={from ?? undefined}
      endDate={to ?? undefined}
      onChange={({ startDate, endDate }) => {
        tapFeedback();
        onChange(toMs(startDate), toMs(endDate));
      }}
      maxDate={maxDate}
      firstDayOfWeek={1}
      weekdaysFormat="min"
      styles={styles}
      components={icons(t)}
      allowRangeReset
    />
  );
}

/** Single-day calendar. */
export function DayCalendar({ value, onChange, maxDate }: { value: number; onChange: (ms: number) => void; maxDate?: number }) {
  const t = useTheme();
  const styles = useCalendarStyles(t);
  return (
    <DateTimePicker
      mode="single"
      date={value}
      onChange={({ date }) => {
        const ms = toMs(date);
        if (ms == null) return;
        tapFeedback();
        onChange(ms);
      }}
      maxDate={maxDate}
      firstDayOfWeek={1}
      weekdaysFormat="min"
      styles={styles}
      components={icons(t)}
    />
  );
}

export const RANGE_SHORTCUTS: { label: string; get: () => [number, number] }[] = [
  { label: 'Last 7 days', get: () => [dayjs().subtract(6, 'day').startOf('day').valueOf(), dayjs().startOf('day').valueOf()] },
  { label: 'Last 30 days', get: () => [dayjs().subtract(29, 'day').startOf('day').valueOf(), dayjs().startOf('day').valueOf()] },
  { label: 'This month', get: () => [dayjs().startOf('month').valueOf(), dayjs().startOf('day').valueOf()] },
  { label: 'Last month', get: () => [dayjs().subtract(1, 'month').startOf('month').valueOf(), dayjs().subtract(1, 'month').endOf('month').startOf('day').valueOf()] },
  { label: 'Last 3 months', get: () => [dayjs().subtract(3, 'month').startOf('day').valueOf(), dayjs().startOf('day').valueOf()] },
];

export const rangeText = (from: number, to: number) => {
  const a = dayjs(from);
  const b = dayjs(to);
  const sameYear = a.year() === b.year() && a.year() === dayjs().year();
  const f = sameYear ? 'D MMM' : 'D MMM YYYY';
  return a.isSame(b, 'day') ? a.format(f) : `${a.format(f)} → ${b.format(f)}`;
};

/** Tappable "From → To" field; opens the range calendar in a sheet. Days are inclusive. */
export function DateRangeField({ from, to, onChange, label, maxDate }: { from: number; to: number; onChange: (from: number, to: number) => void; label?: string; maxDate?: number }) {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<[number | null, number | null]>([from, to]);
  const days = Math.abs(dayjs(to).diff(dayjs(from), 'day')) + 1;
  const [df, dt] = draft;
  const draftDays = df != null ? Math.abs(dayjs(dt ?? df).diff(dayjs(df), 'day')) + 1 : 0;

  return (
    <View style={{ gap: 6 }}>
      {label ? <T v="small">{label}</T> : null}
      <Pressable
        onPress={() => {
          tapFeedback();
          setDraft([from, to]);
          setOpen(true);
        }}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          backgroundColor: t.cardAlt,
          borderRadius: 16,
          paddingHorizontal: 14,
          paddingVertical: 12,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Icon name="calendar-range" size={20} color={t.primary} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T v="label" numberOfLines={1}>
            {rangeText(from, to)}
          </T>
          <T v="tiny">
            {days} day{days > 1 ? 's' : ''}
          </T>
        </View>
        <Icon name="chevron-down" size={20} color={t.textMuted} />
      </Pressable>

      <Sheet visible={open} onClose={() => setOpen(false)} title="Pick dates">
        <ChipRow>
          {RANGE_SHORTCUTS.map((s) => (
            <Chip key={s.label} label={s.label} onPress={() => setDraft(s.get())} />
          ))}
        </ChipRow>
        <View style={{ borderRadius: 20, padding: 8, backgroundColor: t.cardAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: t.border }}>
          <RangeCalendar from={df} to={dt} onChange={(a, b) => setDraft([a, b])} maxDate={maxDate} />
        </View>
        <T v="small" style={{ textAlign: 'center' }}>
          {df == null ? 'Tap a start date' : dt == null ? 'Now tap the end date (or Apply for one day)' : `${rangeText(df, dt)} · ${draftDays} days`}
        </T>
        <Button
          title={df != null ? `Apply ${draftDays} day${draftDays > 1 ? 's' : ''}` : 'Apply'}
          icon="check"
          variant="gradient"
          disabled={df == null}
          onPress={() => {
            if (df == null) return;
            const end = dt ?? df;
            onChange(Math.min(df, end), Math.max(df, end));
            setOpen(false);
          }}
        />
      </Sheet>
    </View>
  );
}
