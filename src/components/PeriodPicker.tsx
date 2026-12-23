import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Text } from './AppText';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useSettings } from '@/store/settings';
import { PERIOD_PRESETS, monthPeriod, periodDays, rangePeriod, shiftPeriod, type Period } from '@/lib/format';
import { Button, Chip, Grid, Icon, Segmented, Sheet, T } from './ui';
import { RangeCalendar } from './Calendar';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * ‹ period › switcher. Tap the label to pick any month (month grid) or a
 * custom date range (From / To + presets). Arrows step by month, or by the
 * range's own length for custom ranges.
 */
export function PeriodPicker({
  period,
  onChange,
  light,
  title = 'Select period',
}: {
  period: Period;
  onChange: (p: Period) => void;
  light?: boolean;
  title?: string;
}) {
  const t = useTheme();
  const startDay = useSettings((s) => s.monthStartDay);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Period['kind']>(period.kind);
  const [year, setYear] = useState(period.start.year());
  const [from, setFrom] = useState(period.from);
  const [to, setTo] = useState<number | null>(period.to - 1);
  const [now] = useState(() => dayjs());

  const c = light ? '#fff' : t.text;
  const atEnd = period.to > now.valueOf();

  const openSheet = () => {
    setMode(period.kind);
    setYear(period.start.year());
    setFrom(period.from);
    setTo(period.to - 1);
    setOpen(true);
  };

  const pick = (p: Period) => {
    onChange(p);
    setOpen(false);
  };

  const draft = rangePeriod(from, to ?? from);

  return (
    <>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: light ? 'rgba(255,255,255,0.16)' : t.cardAlt,
          borderRadius: 14,
          paddingHorizontal: 6,
          paddingVertical: 4,
        }}
      >
        <Pressable onPress={() => onChange(shiftPeriod(period, -1, startDay))} hitSlop={10} style={{ padding: 6 }}>
          <Icon name="chevron-left" color={c} size={24} />
        </Pressable>
        <Pressable onPress={openSheet} hitSlop={6} style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          <Icon name={period.kind === 'range' ? 'calendar-range' : 'calendar-month'} color={c} size={17} />
          <Text style={{ color: c, fontWeight: '700', fontSize: 15 }} numberOfLines={1}>
            {period.label}
          </Text>
          <Icon name="chevron-down" color={c} size={18} />
        </Pressable>
        <Pressable onPress={() => onChange(shiftPeriod(period, 1, startDay))} hitSlop={10} style={{ padding: 6, opacity: atEnd ? 0.35 : 1 }} disabled={atEnd}>
          <Icon name="chevron-right" color={c} size={24} />
        </Pressable>
      </View>

      <Sheet visible={open} onClose={() => setOpen(false)} title={title}>
        <Segmented
          value={mode}
          onChange={setMode}
          options={[
            { key: 'month', label: 'Month' },
            { key: 'range', label: 'Date range' },
          ]}
        />

        {mode === 'month' ? (
          <>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <Pressable onPress={() => setYear(year - 1)} hitSlop={10} style={{ padding: 6 }}>
                <Icon name="chevron-left" size={24} />
              </Pressable>
              <T v="h2">{year}</T>
              <Pressable onPress={() => setYear(year + 1)} hitSlop={10} style={{ padding: 6, opacity: year >= now.year() ? 0.3 : 1 }} disabled={year >= now.year()}>
                <Icon name="chevron-right" size={24} />
              </Pressable>
            </View>
            <Grid columns={4} gap={8}>
              {MONTHS.map((m, i) => {
                const p = monthPeriod(dayjs(new Date(year, i, Math.max(1, startDay))), startDay);
                const future = p.from > now.valueOf();
                const selected = period.kind === 'month' && period.from === p.from;
                return (
                  <Pressable
                    key={m}
                    disabled={future}
                    onPress={() => pick(p)}
                    style={{
                      paddingVertical: 12,
                      borderRadius: 12,
                      alignItems: 'center',
                      backgroundColor: selected ? t.primary : t.cardAlt,
                      opacity: future ? 0.35 : 1,
                    }}
                  >
                    <Text style={{ color: selected ? '#fff' : t.text, fontWeight: '700' }}>{m}</Text>
                  </Pressable>
                );
              })}
            </Grid>
            {startDay !== 1 ? <T v="tiny">Months start on day {startDay} (Settings → Month starts on).</T> : null}
          </>
        ) : (
          <>
            <T v="small">Quick ranges</T>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {PERIOD_PRESETS.map((x) => (
                <Chip key={x.key} label={x.label} onPress={() => pick(x.make(now))} />
              ))}
            </View>
            <T v="small">Custom — tap the start day, then the end day</T>
            <View style={{ borderRadius: 20, padding: 8, backgroundColor: t.cardAlt }}>
              <RangeCalendar
                from={from}
                to={to}
                maxDate={now.endOf('day').valueOf()}
                onChange={(a, b) => {
                  if (a != null) setFrom(a);
                  setTo(b);
                }}
              />
            </View>
            <T v="small" style={{ textAlign: 'center' }}>
              {to == null ? 'Now tap the end day (or Apply for one day)' : `${draft.label} · ${periodDays(draft)} day${periodDays(draft) > 1 ? 's' : ''}`}
            </T>
            <Button title={`Apply ${periodDays(draft)} day${periodDays(draft) > 1 ? 's' : ''}`} icon="check" variant="gradient" onPress={() => pick(draft)} />
          </>
        )}
      </Sheet>
    </>
  );
}
