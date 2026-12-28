import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { Text } from './AppText';
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';
import dayjs from 'dayjs';
import { useSettings } from '@/store/settings';
import { useTheme, withAlpha } from '@/theme';
import { compactMoney, formatMoney, paymentModeLabel, timeLabel, type Period } from '@/lib/format';
import type { Category, TxnView } from '@/db/types';
import { Chip, ChipRow, Grid, Icon, IconCircle, Sheet, T } from './ui';
import { DayCalendar } from './Calendar';

/** Currency + "hide amounts" aware formatter. */
export function useMoney() {
  const currency = useSettings((s) => s.currency);
  const hide = useSettings((s) => s.hideAmounts);
  return {
    currency,
    fmt: (n: number, opts: { sign?: boolean; decimals?: boolean } = {}) => formatMoney(n, currency, { ...opts, hide }),
    compact: (n: number) => (hide ? `${currency}••` : compactMoney(n, currency)),
  };
}

export function TxnRow({ t, onPress, onLongPress }: { t: TxnView; onPress?: () => void; onLongPress?: () => void }) {
  const th = useTheme();
  const { fmt } = useMoney();
  // Money reminder rows: money lent out of an account, or got back into one.
  const lend = t.lending_id ? (t.id === 'lend-' + t.lending_id ? 'out' : 'back') : null;
  const color = lend ? (lend === 'back' ? th.income : th.transfer) : t.type === 'income' ? th.income : t.type === 'transfer' ? th.transfer : th.expense;
  const icon = lend ? (lend === 'back' ? 'hand-coin' : 'account-arrow-right') : t.type === 'transfer' ? 'bank-transfer' : (t.category_icon ?? 'help-circle-outline');
  const iconColor = lend ? color : t.type === 'transfer' ? th.transfer : (t.category_color ?? '#94A3B8');
  const title = lend
    ? `${lend === 'out' ? 'Lent to' : 'Got back from'} ${t.merchant ?? 'someone'}`
    : t.type === 'transfer'
      ? `${t.account_name ?? 'Account'} → ${t.to_account_name ?? 'Account'}`
      : t.merchant || t.category_name || 'Uncategorised';
  const sub = [
    lend ? `Money reminder · ${(lend === 'out' ? t.account_name : t.to_account_name) ?? 'Account'}` : t.type === 'transfer' ? 'Transfer' : t.merchant ? t.category_name : t.note,
    t.account_name && t.type !== 'transfer' ? t.account_name : null,
    timeLabel(t.date),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, opacity: pressed ? 0.7 : 1 })}>
      <IconCircle icon={icon} color={iconColor} size={42} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T v="label" numberOfLines={1}>
          {title}
        </T>
        <T v="small" numberOfLines={1}>
          {sub}
        </T>
      </View>
      <View style={{ alignItems: 'flex-end', gap: 2, flexShrink: 0, maxWidth: '45%' }}>
        <Text style={{ color, fontWeight: '700', fontSize: 15 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>{fmt(t.type === 'expense' || lend === 'out' ? -t.amount : t.amount, { sign: t.type === 'income' || lend === 'back' })}</Text>
        <View style={{ flexDirection: 'row', gap: 4, alignItems: 'center' }}>
          {t.source === 'sms' ? <Icon name="message-processing-outline" size={12} color={th.textFaint} /> : null}
          {t.source === 'recurring' ? <Icon name="repeat" size={12} color={th.textFaint} /> : null}
          {'files' in t && t.files ? <Icon name="paperclip" size={12} color={th.textFaint} /> : null}
          <T v="tiny">{paymentModeLabel(t.payment_mode)}</T>
        </View>
      </View>
    </Pressable>
  );
}

export function MonthSwitcher({ period, onPrev, onNext, light }: { period: Period; onPrev: () => void; onNext: () => void; light?: boolean }) {
  const t = useTheme();
  const c = light ? '#fff' : t.text;
  const isCurrent = dayjs().valueOf() >= period.from && dayjs().valueOf() < period.to;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: light ? 'rgba(255,255,255,0.16)' : t.cardAlt, borderRadius: 14, paddingHorizontal: 6, paddingVertical: 4 }}>
      <Pressable onPress={onPrev} hitSlop={10} style={{ padding: 6 }}>
        <Icon name="chevron-left" color={c} size={24} />
      </Pressable>
      <Text style={{ color: c, fontWeight: '700', fontSize: 15, flex: 1, textAlign: 'center' }} numberOfLines={1}>
        {period.label}
      </Text>
      <Pressable onPress={onNext} hitSlop={10} style={{ padding: 6, opacity: isCurrent ? 0.35 : 1 }} disabled={isCurrent}>
        <Icon name="chevron-right" color={c} size={24} />
      </Pressable>
    </View>
  );
}

export function StatTile({ label, value, icon, color, hint }: { label: string; value: string; icon: string; color: string; hint?: string }) {
  const t = useTheme();
  return (
    <View style={{ flex: 1, minWidth: 0, backgroundColor: t.glass, borderRadius: 20, padding: 14, gap: 6, borderWidth: StyleSheet.hairlineWidth * 2, borderColor: t.glassBorder }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Icon name={icon} size={16} color={color} />
        <T v="small" numberOfLines={1} style={{ flexShrink: 1 }}>
          {label}
        </T>
      </View>
      <Text style={{ color: t.text, fontSize: 18, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      {hint ? <T v="tiny">{hint}</T> : null}
    </View>
  );
}

/** Up/down change pill. For expenses, up is bad (red). */
export function DeltaPill({ value, goodWhenUp = false }: { value: number | null; goodWhenUp?: boolean }) {
  const t = useTheme();
  if (value == null || !isFinite(value)) return <T v="tiny">—</T>;
  const up = value > 0;
  const good = up === goodWhenUp;
  const c = Math.abs(value) < 0.5 ? t.textMuted : good ? t.income : t.expense;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, backgroundColor: withAlpha(c, 0.12), paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 }}>
      <Icon name={up ? 'arrow-up' : 'arrow-down'} size={12} color={c} />
      <Text style={{ color: c, fontSize: 11.5, fontWeight: '700' }}>{Math.abs(value).toFixed(0)}%</Text>
    </View>
  );
}

export function CategoryGrid({ categories, value, onChange }: { categories: Category[]; value: string | null; onChange: (id: string) => void }) {
  const t = useTheme();
  return (
    <Grid minItemWidth={66} gap={6}>
      {categories.map((c) => {
        const sel = c.id === value;
        return (
          <Pressable
            key={c.id}
            onPress={() => onChange(c.id)}
            style={{
              alignItems: 'center',
              gap: 5,
              paddingVertical: 10,
              borderRadius: 14,
              backgroundColor: sel ? withAlpha(c.color, 0.18) : 'transparent',
              borderWidth: 1.5,
              borderColor: sel ? c.color : 'transparent',
            }}
          >
            <IconCircle icon={c.icon} color={c.color} size={38} />
            <Text numberOfLines={1} style={{ fontSize: 11, color: sel ? t.text : t.textMuted, fontWeight: sel ? '700' : '500', paddingHorizontal: 2, textAlign: 'center', alignSelf: 'stretch' }}>
              {c.name}
            </Text>
          </Pressable>
        );
      })}
    </Grid>
  );
}

export function DateTimeField({ value, onChange, showTime = true, label }: { value: number; onChange: (ms: number) => void; showTime?: boolean; label?: string }) {
  const t = useTheme();
  // date → calendar sheet (react-native-ui-datepicker); time → native clock picker
  const [mode, setMode] = useState<'date' | 'time' | null>(null);
  const pickDay = (ms: number) => {
    const d = dayjs(ms);
    onChange(dayjs(value).year(d.year()).month(d.month()).date(d.date()).valueOf());
    setMode(null);
  };
  const onPick = (e: DateTimePickerEvent, d?: Date) => {
    if (Platform.OS === 'android') setMode(null);
    if (e.type !== 'set' || !d) return;
    const cur = dayjs(value);
    const picked = dayjs(d);
    onChange(mode === 'time' ? cur.hour(picked.hour()).minute(picked.minute()).valueOf() : cur.year(picked.year()).month(picked.month()).date(picked.date()).valueOf());
  };
  const box = { flex: 1, minWidth: 0, flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8, backgroundColor: t.cardAlt, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 12 };
  return (
    <View style={{ gap: 8 }}>
      {label ? <T v="small">{label}</T> : null}
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <Pressable style={box} onPress={() => setMode('date')}>
          <Icon name="calendar" size={18} color={t.primary} />
          <T v="label" fit style={{ flexShrink: 1 }}>
            {dayjs(value).format('ddd, D MMM YYYY')}
          </T>
        </Pressable>
        {showTime ? (
          <Pressable style={[box, { flex: 0.6 }]} onPress={() => setMode('time')}>
            <Icon name="clock-outline" size={18} color={t.primary} />
            <T v="label" fit style={{ flexShrink: 1 }}>
              {dayjs(value).format('h:mm A')}
            </T>
          </Pressable>
        ) : null}
      </View>
      <Sheet visible={mode === 'date'} onClose={() => setMode(null)} title="Pick a date">
        <ChipRow>
          {[0, 1, 2].map((n) => (
            <Chip key={n} label={n === 0 ? 'Today' : n === 1 ? 'Yesterday' : dayjs().subtract(n, 'day').format('ddd D')} onPress={() => pickDay(dayjs().subtract(n, 'day').valueOf())} />
          ))}
        </ChipRow>
        <View style={{ borderRadius: 20, padding: 8, backgroundColor: t.cardAlt }}>
          <DayCalendar value={value} onChange={pickDay} maxDate={dayjs().add(1, 'year').valueOf()} />
        </View>
      </Sheet>
      {mode === 'time' ? (
        <DateTimePicker
          value={new Date(value)}
          mode={mode}
          display={Platform.OS === 'ios' ? 'spinner' : 'default'}
          onChange={onPick}
        />
      ) : null}
      {mode === 'time' && Platform.OS === 'ios' ? (
        <Pressable onPress={() => setMode(null)} style={{ alignSelf: 'flex-end' }}>
          <T v="label" color={t.primary}>
            Done
          </T>
        </Pressable>
      ) : null}
    </View>
  );
}

export const COLOR_SWATCHES = ['#F97316', '#DC2626', '#E11D48', '#DB2777', '#C026D3', '#9333EA', '#7C3AED', '#4F46E5', '#2563EB', '#0EA5E9', '#0891B2', '#0F766E', '#059669', '#16A34A', '#65A30D', '#CA8A04', '#B45309', '#475569'];

export function ColorDots({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
      {COLOR_SWATCHES.map((c) => (
        <Pressable key={c} onPress={() => onChange(c)} style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: c, alignItems: 'center', justifyContent: 'center' }}>
          {value === c ? <Icon name="check" size={18} color="#fff" /> : null}
        </Pressable>
      ))}
    </View>
  );
}

export const ICON_CHOICES = [
  'silverware-fork-knife', 'coffee', 'cart', 'car', 'gas-station', 'shopping', 'flash', 'cellphone', 'home-city', 'movie-open',
  'repeat', 'medical-bag', 'school', 'airplane', 'bank', 'spa', 'gift', 'account-group', 'chart-line', 'dumbbell',
  'paw', 'baby-carriage', 'tshirt-crew', 'hammer-wrench', 'bus', 'train', 'motorbike', 'water', 'wifi', 'television',
  'gamepad-variant', 'book-open-variant', 'pill', 'hospital-building', 'briefcase', 'store', 'laptop', 'percent', 'cash-refund', 'cash-plus',
  'piggy-bank', 'wallet', 'credit-card-outline', 'beer', 'cake-variant', 'flower', 'church', 'hand-heart', 'tag', 'dots-horizontal',
];

export function IconGrid({ value, color, onChange }: { value: string; color: string; onChange: (i: string) => void }) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {ICON_CHOICES.map((i) => (
        <Pressable
          key={i}
          onPress={() => onChange(i)}
          style={{ width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: value === i ? withAlpha(color, 0.2) : t.cardAlt, borderWidth: 1.5, borderColor: value === i ? color : 'transparent' }}
        >
          <Icon name={i} size={22} color={value === i ? color : t.textMuted} />
        </Pressable>
      ))}
    </View>
  );
}
