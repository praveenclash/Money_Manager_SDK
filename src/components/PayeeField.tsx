import React, { useMemo, useRef, useState } from 'react';
import { Keyboard, Pressable, ScrollView, View } from 'react-native';
import dayjs from 'dayjs';
import { Text } from './AppText';
import type { Payee } from '@/db/repo';
import { formatMoney } from '@/lib/format';
import { isExactPayee, rankPayees } from '@/lib/payees';
import { useSettings } from '@/store/settings';
import { useTheme, withAlpha } from '@/theme';
import { Chip, Icon, Input, Sheet, T } from './ui';

type Props = {
  label: string;
  placeholder?: string;
  value: string;
  onChangeText: (v: string) => void;
  /** Names used before for this type (expense or income), most used first. */
  payees: Payee[];
  /** A past name was tapped: fill the form from its last entry. */
  onPick: (p: Payee) => void;
  /** "Same amount" chip after a pick; shown only when given (the amount is still empty). */
  onUseAmount?: (amount: number) => void;
  accountName?: (id: string | null) => string | undefined;
};

/**
 * Merchant / payer input with the names used before: a dropdown while typing
 * (or on focus), the most used ones as chips when empty, and a full searchable list.
 */
export function PayeeField({ label, placeholder, value, onChangeText, payees, onPick, onUseAmount, accountName }: Props) {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<Payee | null>(null);
  const currency = useSettings((s) => s.currency);
  // The input's blur can come before the row's press (web: on pointer down). Close the list a
  // moment later, and not while a finger / mouse is still down on it.
  const pressing = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };

  const matches = useMemo(() => rankPayees(payees, value, 6), [payees, value]);
  const exact = isExactPayee(payees, value);
  const showList = open && matches.length > 0 && !exact;
  const top = useMemo(() => rankPayees(payees, '', 8), [payees]);
  const sheetList = useMemo(() => rankPayees(payees, search, 100), [payees, search]);
  const pickedNow = picked && picked.name.trim().toLowerCase() === value.trim().toLowerCase() ? picked : null;

  const pick = (p: Payee) => {
    pressing.current = false;
    cancelClose();
    Keyboard.dismiss();
    setOpen(false);
    setAll(false);
    setSearch('');
    setPicked(p);
    onPick(p);
  };

  return (
    <View style={{ gap: 8 }}>
      <Input
        label={label}
        icon="store-outline"
        placeholder={placeholder}
        value={value}
        onChangeText={(v) => {
          onChangeText(v);
          setOpen(true);
        }}
        onFocus={() => {
          cancelClose();
          setOpen(true);
        }}
        onBlur={() => {
          cancelClose();
          closeTimer.current = setTimeout(() => {
            closeTimer.current = null;
            if (!pressing.current) setOpen(false);
          }, 250);
        }}
        returnKeyType="done"
        right={
          payees.length ? (
            <Pressable
              onPress={() => {
                Keyboard.dismiss();
                setAll(true);
              }}
              hitSlop={10}
              accessibilityLabel="Pick from names used before"
              style={{ paddingVertical: 8, paddingLeft: 6 }}
            >
              <Icon name="chevron-down-circle-outline" size={22} color={t.primary} />
            </Pressable>
          ) : null
        }
      />

      {showList ? (
        <View
          onPointerDown={() => {
            pressing.current = true;
          }}
          onPointerUp={() => {
            pressing.current = false;
          }}
          onPointerCancel={() => {
            pressing.current = false;
          }}
          style={{ borderRadius: 16, borderWidth: 1, borderColor: t.border, backgroundColor: t.card, overflow: 'hidden' }}
        >
          {matches.map((p, i) => (
            <PayeeRow
              key={`${p.type}-${p.name}`}
              p={p}
              query={value}
              onPressIn={() => {
                pressing.current = true;
              }}
              onPressOut={() => {
                pressing.current = false;
              }}
              onPress={() => pick(p)}
              divider={i > 0}
            />
          ))}
        </View>
      ) : null}

      {!showList && !value.trim() && top.length ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8 }}>
          {top.map((p) => (
            <Chip key={`${p.type}-${p.name}`} label={p.name} icon={p.category_icon ?? 'history'} onPress={() => pick(p)} />
          ))}
          {payees.length > top.length ? <Chip label={`All ${payees.length}`} icon="format-list-bulleted" onPress={() => setAll(true)} /> : null}
        </ScrollView>
      ) : null}

      {pickedNow ? (
        <View style={{ gap: 6 }}>
          <T v="tiny">
            {`Filled from your last ${pickedNow.name} entry: ${[pickedNow.category_name, accountName?.(pickedNow.account_id), PAY_LABEL[pickedNow.payment_mode]].filter(Boolean).join(' · ')}`}
          </T>
          {onUseAmount ? (
            <View style={{ flexDirection: 'row' }}>
              <Chip label={`Same amount · ${formatMoney(pickedNow.last_amount, currency)}`} icon="repeat" onPress={() => onUseAmount(pickedNow.last_amount)} />
            </View>
          ) : null}
        </View>
      ) : null}

      <Sheet
        visible={all}
        onClose={() => {
          setAll(false);
          setSearch('');
        }}
        title={`${label} used before`}
      >
        <Input icon="magnify" placeholder="Search" value={search} onChangeText={setSearch} autoCorrect={false} />
        {sheetList.length ? (
          <View style={{ borderRadius: 16, borderWidth: 1, borderColor: t.border, overflow: 'hidden' }}>
            {sheetList.map((p, i) => (
              <PayeeRow key={`${p.type}-${p.name}`} p={p} query={search} onPress={() => pick(p)} divider={i > 0} />
            ))}
          </View>
        ) : (
          <T v="small" style={{ textAlign: 'center', paddingVertical: 12 }}>
            {`No name matches "${search.trim()}"`}
          </T>
        )}
      </Sheet>
    </View>
  );
}

const PAY_LABEL: Record<string, string> = { upi: 'UPI', card: 'Card', netbanking: 'Net banking', cash: 'Cash', other: 'Other' };

function PayeeRow({
  p,
  query,
  onPress,
  onPressIn,
  onPressOut,
  divider,
}: {
  p: Payee;
  query: string;
  onPress: () => void;
  onPressIn?: () => void;
  onPressOut?: () => void;
  divider: boolean;
}) {
  const t = useTheme();
  const currency = useSettings((s) => s.currency);
  const color = p.category_color ?? t.primary;
  const sub = [`${p.uses} time${p.uses === 1 ? '' : 's'}`, p.category_name, `last ${formatMoney(p.last_amount, currency)} on ${dayjs(p.last_date).format('D MMM')}`]
    .filter(Boolean)
    .join(' · ');
  return (
    <Pressable
      onPress={onPress}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 12,
        paddingVertical: 10,
        backgroundColor: pressed ? t.cardAlt : 'transparent',
        borderTopWidth: divider ? 1 : 0,
        borderTopColor: t.border,
      })}
    >
      <View style={{ width: 34, height: 34, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: withAlpha(color, t.dark ? 0.22 : 0.14) }}>
        <Icon name={p.category_icon ?? 'store-outline'} size={18} color={color} />
      </View>
      <View style={{ flex: 1, gap: 1 }}>
        <Highlight text={p.name} query={query} />
        <T v="tiny" numberOfLines={1}>
          {sub}
        </T>
      </View>
      <Icon name="arrow-top-left" size={16} color={t.textFaint} />
    </Pressable>
  );
}

/** Name with the typed part in bold. */
function Highlight({ text, query }: { text: string; query: string }) {
  const t = useTheme();
  const q = query.trim().toLowerCase();
  const at = q ? text.toLowerCase().indexOf(q) : -1;
  const base = { color: t.text, fontSize: 15 } as const;
  if (at < 0) return <Text style={[base, { fontWeight: '600' }]} numberOfLines={1}>{text}</Text>;
  return (
    <Text style={base} numberOfLines={1}>
      {text.slice(0, at)}
      <Text style={{ fontWeight: '800', color: t.primary }}>{text.slice(at, at + q.length)}</Text>
      {text.slice(at + q.length)}
    </Text>
  );
}
