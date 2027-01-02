import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { Text } from './AppText';
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';
import dayjs from 'dayjs';
import { useSettings } from '@/store/settings';
import { useTheme, withAlpha } from '@/theme';
import { compactMoney, formatMoney, paymentModeLabel, timeLabel, type Period } from '@/lib/format';
import type { Category, TxnView } from '@/db/types';
import { Chip, ChipRow, Icon, IconCircle, Input, Sheet, T } from './ui';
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

/** Keep the first spelling a person used, even when a tag occurs more than once. */
export function transactionTags(value?: string | null) {
  const tags = new Map<string, string>();
  for (const token of value?.split(',') ?? []) {
    const label = token.trim().replace(/^#+/, '').trim();
    const key = label.toLowerCase();
    if (label && !tags.has(key)) tags.set(key, label);
  }
  return Array.from(tags.values());
}

/** Linked movements are edited together with their source record. */
export function managedTxnRoute(t: TxnView) {
  if (t.id?.startsWith('borrow-') || t.id?.startsWith('repay-')) return '/borrow' as const;
  if (t.id?.startsWith('pf-')) return '/pf' as const;
  if (t.split_id) return t.lending_id ? '/lent' as const : '/splits' as const;
}

export function TxnRow({ t, onPress, onLongPress, onTag }: {
  t: TxnView; onPress?: () => void; onLongPress?: () => void; onTag?: (tag: string) => void;
}) {
  const th = useTheme();
  const { fmt } = useMoney();
  const tags = transactionTags(t.tags);
  const borrowed = t.id?.startsWith('borrow-');
  const repaid = t.id?.startsWith('repay-');
  const pf = t.id?.startsWith('pf-');
  // Money reminder rows: money lent out of an account, or got back into one.
  const lend = t.lending_id ? (t.id === 'lend-' + t.lending_id ? 'out' : 'back') : null;
  const fromCard = !lend && t.type === 'transfer' && t.account_type === 'card' && t.to_account_type === 'bank';
  const color = lend ? (lend === 'back' ? th.income : th.transfer) : t.type === 'income' ? th.income : t.type === 'transfer' ? th.transfer : th.expense;
  const icon = lend ? (lend === 'back' ? 'hand-coin' : 'account-arrow-right') : t.type === 'transfer' ? 'bank-transfer' : (t.category_icon ?? 'help-circle-outline');
  const iconColor = lend ? color : t.type === 'transfer' ? th.transfer : (t.category_color ?? '#94A3B8');
  const title = borrowed ? `Borrowed from ${t.merchant || 'someone'}`
    : repaid ? `Repaid ${t.merchant || 'someone'}`
    : pf ? (t.to_account_id ? 'PF withdrawal' : 'PF contribution')
    : lend
    ? `${lend === 'out' ? 'Lent to' : 'Got back from'} ${t.merchant ?? 'someone'}`
    : t.type === 'transfer'
      ? `${t.account_name ?? 'Account'} → ${t.to_account_name ?? 'Account'}`
      : t.merchant || t.category_name || 'Uncategorised';
  const sub = [
    borrowed || repaid ? 'Loan' : pf ? t.note || 'PF' : lend ? `Money reminder · ${(lend === 'out' ? t.account_name : t.to_account_name) ?? 'Account'}` : fromCard ? 'From credit card' : t.type === 'transfer' ? 'Transfer' : t.merchant ? t.category_name : t.note,
    borrowed || repaid || pf ? t.account_name || t.to_account_name : t.type !== 'transfer' ? t.account_name : null,
    timeLabel(t.date),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} style={({ pressed }) => ({ paddingVertical: 10, opacity: pressed ? 0.7 : 1 })}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <IconCircle icon={borrowed || repaid ? 'hand-coin' : pf ? 'piggy-bank-outline' : fromCard ? 'credit-card-outline' : icon} color={iconColor} size={42} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T v="label" numberOfLines={1}>
          {title}
        </T>
        <T v="small" numberOfLines={1}>
          {sub}
        </T>
      </View>
      <View style={{ alignItems: 'flex-end', gap: 2, flexShrink: 0, maxWidth: '45%' }}>
        <Text style={{ color, fontWeight: '700', fontSize: 15 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>{fmt(t.type === 'expense' || lend === 'out' || repaid || (pf && !t.to_account_id) ? -t.amount : t.amount, { sign: t.type === 'income' || lend === 'back' || borrowed || (pf && !!t.to_account_id) })}</Text>
        <View style={{ flexDirection: 'row', gap: 4, alignItems: 'center' }}>
          {t.source === 'sms' ? <Icon name="message-processing-outline" size={12} color={th.textFaint} /> : null}
          {t.source === 'recurring' ? <Icon name="repeat" size={12} color={th.textFaint} /> : null}
          {'files' in t && t.files ? <Icon name="paperclip" size={12} color={th.textFaint} /> : null}
          <T v="tiny">{paymentModeLabel(fromCard ? 'card' : t.account_type === 'cash' ? 'cash' : t.payment_mode)}</T>
        </View>
      </View>
      </View>
      {t.card_user_name || t.split_id || tags.length ? (
        <View style={{ marginTop: 4, paddingLeft: 54, flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          {t.card_user_name ? <T v="tiny" numberOfLines={1} style={{ maxWidth: '100%' }}>Used by {t.card_user_name}</T> : null}
          {t.split_id ? <T v="tiny" color={th.transfer}>Split with friends</T> : null}
          {tags.map(tag => {
            const label = <T v="tiny" color={th.primary} style={{ fontWeight: '700' }}>#{tag}</T>;
            return onTag ? (
              <Pressable key={tag} accessibilityRole="button" accessibilityLabel={`Filter by tag ${tag}`}
                hitSlop={3} onPress={e => { e.stopPropagation(); onTag(tag); }}
                style={{ borderRadius: 7, backgroundColor: th.primarySoft, paddingVertical: 5, paddingHorizontal: 7, maxWidth: '100%' }}>
                {label}
              </Pressable>
            ) : <View key={tag} style={{ maxWidth: '100%' }}>{label}</View>;
          })}
        </View>
      ) : null}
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

const CATEGORY_PAGE = 4;

/** Paged inline so a picker inside a scrolling sheet never needs a second vertical scroller. */
export function CategoryGrid({ categories, value, onChange, search, onClear }: {
  categories: Category[];
  value: string | null;
  onChange: (id: string) => void;
  /** Activity shares its search box with the account filter. */
  search?: string;
  onClear?: () => void;
}) {
  const t = useTheme();
  const [open, setOpen] = useState(!!search);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const byId = React.useMemo(() => new Map(categories.map(c => [c.id, c])), [categories]);
  const selected = value ? byId.get(value) : undefined;
  const placeholder = onClear ? 'Any category' : 'Choose category';
  const parent = (c: Category) => c.parent_id ? byId.get(c.parent_id)?.name : undefined;
  const q = (search ?? query).trim().toLowerCase();
  const matches = q ? categories.filter(c => c.name.toLowerCase().includes(q) || parent(c)?.toLowerCase().includes(q)) : categories;
  const start = Math.min(page, Math.max(0, Math.ceil(matches.length / CATEGORY_PAGE) - 1)) * CATEGORY_PAGE;
  const close = () => { setOpen(false); setQuery(''); };
  const toggle = () => {
    if (open) return close();
    setPage(Math.floor(Math.max(0, matches.findIndex(c => c.id === value)) / CATEGORY_PAGE));
    setOpen(true);
  };
  const label = (c: Category) => [parent(c), c.name].filter(Boolean).join(', ');
  const item = (c?: Category) => {
    const group = c && parent(c);
    return <>
      <IconCircle icon={c?.icon ?? 'shape-outline'} color={c?.color ?? t.primary} size={32} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T v="label" numberOfLines={2}>{c?.name ?? placeholder}</T>
        {group ? <T v="tiny" numberOfLines={1}>{group}</T> : null}
      </View>
    </>;
  };
  const paging = (back: boolean) => {
    const disabled = back ? start === 0 : start + CATEGORY_PAGE >= matches.length;
    return <Pressable accessibilityRole="button" accessibilityLabel={back ? 'Previous category page' : 'Next category page'}
      disabled={disabled} accessibilityState={{ disabled }} onPress={() => setPage(start / CATEGORY_PAGE + (back ? -1 : 1))}
      style={({ pressed }) => ({ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 12, backgroundColor: pressed ? t.primarySoft : 'transparent' })}>
      <Icon name={back ? 'chevron-left' : 'chevron-right'} color={disabled ? t.textFaint : t.primary} size={24} />
    </Pressable>;
  };
  return (
    <View style={{ borderWidth: 1, borderColor: open ? t.primary : t.border, backgroundColor: open ? t.card : t.cardAlt, borderRadius: 16 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={selected ? 'Category, ' + label(selected) : placeholder}
        accessibilityState={{ expanded: open }} onPress={toggle}
        style={({ pressed }) => [picker.row, { minHeight: 54, paddingHorizontal: 12, backgroundColor: pressed ? t.primarySoft : 'transparent' }]}>
        {item(selected)}
        <Icon name={open ? 'chevron-up' : 'chevron-down'} color={open ? t.primary : t.textMuted} />
      </Pressable>
      {open ? <View style={{ paddingHorizontal: 6, paddingBottom: 6, gap: 2 }}>
        {search === undefined && <Input placeholder="Search categories" accessibilityLabel="Search categories" icon="magnify"
          value={query} autoCapitalize="none" autoCorrect={false} returnKeyType="search"
          onChangeText={text => { setQuery(text); setPage(0); }}
          right={query ? <Pressable accessibilityRole="button" accessibilityLabel="Clear category search" hitSlop={10}
            onPress={() => { setQuery(''); setPage(0); }}><Icon name="close-circle" color={t.textMuted} size={24} /></Pressable> : null} />}
        {onClear && selected ? <Pressable accessibilityRole="button" onPress={() => { onClear(); close(); }} style={picker.row}>
          {item()}
        </Pressable> : null}
        {matches.slice(start, start + CATEGORY_PAGE).map(c => (
          <Pressable key={c.id} accessibilityRole="button" accessibilityLabel={label(c)} accessibilityState={{ selected: c.id === value }}
            onPress={() => { onChange(c.id); close(); }}
            style={({ pressed }) => [picker.row, { backgroundColor: pressed || c.id === value ? t.primarySoft : 'transparent' }]}>
            {item(c)}
            {c.id === value && <Icon name="check" color={t.primary} />}
          </Pressable>
        ))}
        {!matches.length ? <T v="small" style={{ padding: 12 }}>No categories found</T> : null}
        {matches.length > CATEGORY_PAGE && <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderTopWidth: 1, borderColor: t.border }}>
          {paging(true)}
          <T v="small">{start + 1}–{Math.min(start + CATEGORY_PAGE, matches.length)} of {matches.length}</T>
          {paging(false)}
        </View>}
      </View> : null}
    </View>
  );
}

const picker = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: 12, minHeight: 46, paddingVertical: 5, paddingHorizontal: 8 },
});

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
