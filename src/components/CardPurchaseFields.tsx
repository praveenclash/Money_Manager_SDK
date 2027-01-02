import React from 'react';
import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { listCardUsers } from '@/db/cardUsers';
import { useDbQuery } from '@/hooks/useDbQuery';
import { evalAmount } from '@/lib/calc';
import { useTheme } from '@/theme';
import { useMoney } from './finance';
import { Button, Card, Chip, ChipRow, Icon, Input, Segmented, SwitchRow, T } from './ui';

export type SplitDraft = {
  mode: 'equal' | 'custom';
  friends: { person: string; amount: string }[];
};

function CardHolder({ card, selected, change, owner }: { owner?: string | null; card: string; selected: string | null; change: (id: string | null) => void }) {
  const t = useTheme();
  const { data, loading } = useDbQuery(async db => ({ card, users: await listCardUsers(db, card) }), [card], null);
  const users = data?.card === card ? data.users : [];
  return <>
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <T v="label" style={{ flex: 1 }}>Used by</T>
      <Pressable
        hitSlop={10}
        accessibilityRole="button"
        onPress={() => router.push({ pathname: '/credit-cards', params: { id: card } })}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6 }}
      >
        <T v="small" color={t.primary}>Manage users</T>
        <Icon name="chevron-right" color={t.primary} size={16} />
      </Pressable>
    </View>
    <ChipRow>
      {owner && <Chip label={owner} selected={!selected} onPress={() => change(null)} />}
      <Chip label="Me" icon="account-outline" selected={selected === 'self' || (!selected && !owner)} onPress={() => change('self')} />
      {users.map(u => <Chip key={u.id} label={u.nickname || u.person} selected={selected === u.id} onPress={() => change(u.id)} />)}
    </ChipRow>
    {selected && selected !== 'self' && !loading && data?.card === card && !users.some(u => u.id === selected) ? (
      <T v="small" color={t.warning}>This user is no longer active. Pick a name to change it.</T>
    ) : null}
  </>;
}

function FriendFields({ split, onChange, total }: { split: SplitDraft; onChange: (next: SplitDraft) => void; total: number }) {
  const t = useTheme();
  const { fmt } = useMoney();
  const { mode, friends } = split;
  const totalPaise = Math.round(total * 100);
  const equal = Math.floor(totalPaise / (friends.length + 1));
  const shares = friends.map(f => mode === 'equal' ? equal : Math.round((evalAmount(f.amount) ?? 0) * 100));
  const due = shares.reduce((sum, share) => sum + share, 0);
  const update = (i: number, patch: Partial<SplitDraft['friends'][number]>) =>
    onChange({ ...split, friends: friends.map((f, index) => index === i ? { ...f, ...patch } : f) });
  const money = (paise: number) => fmt(paise / 100, { decimals: true });
  return <>
    <Segmented value={mode} onChange={(key: SplitDraft['mode']) => onChange({ ...split, mode: key })}
      options={[{ key: 'equal', label: 'Equal' }, { key: 'custom', label: 'Custom' }]} />
    <View style={{ gap: 10, backgroundColor: t.cardAlt, padding: 14, borderRadius: 14 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <T v="small" style={{ flex: 1 }}>Card charge</T>
        <T v="label" fit color={t.expense}>{money(totalPaise)}</T>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <T v="small" style={{ flex: 1 }}>Your expense</T>
        <T v="label" fit>{money(Math.max(0, totalPaise - due))}</T>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <T v="small" style={{ flex: 1 }}>To collect</T>
        <T v="label" fit color={t.income}>{money(due)}</T>
      </View>
    </View>
    {totalPaise > 0 && due >= totalPaise ? <T v="small" color={t.danger}>Leave at least 0.01 for your share.</T> : null}
    {friends.map((friend, i) => (
      <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Input accessibilityLabel={`Friend ${i + 1} name`} placeholder={`Friend ${i + 1}`} value={friend.person} onChangeText={person => update(i, { person })} />
        </View>
        {mode === 'custom' ? <View style={{ flex: 0.8, minWidth: 0 }}>
          <Input accessibilityLabel={`Friend ${i + 1} share`} placeholder="Share" keyboardType="decimal-pad" value={friend.amount}
            onChangeText={amount => update(i, { amount })} />
        </View> : <T v="label" fit style={{ maxWidth: '40%' }}>{money(equal)}</T>}
        {friends.length > 1 && <Pressable
          accessibilityRole="button" accessibilityLabel={`Remove friend ${i + 1}`} hitSlop={8}
          style={{ paddingVertical: 10, paddingHorizontal: 4 }}
          onPress={() => onChange({ ...split, friends: friends.filter((_, index) => index !== i) })}
        ><Icon name="close-circle-outline" size={20} color={t.textMuted} /></Pressable>}
      </View>
    ))}
    <Button title="Add friend" icon="account-plus-outline" small variant="secondary"
      onPress={() => onChange({ ...split, friends: [...friends, { person: '', amount: '' }] })} />
    <T v="tiny">Each friend gets a separate amount to collect in Money reminders. Only your share counts as spending.</T>
  </>;
}

export function CardPurchaseFields({ card, owner, holder, setHolder, coupon, setCoupon, couponName, setCouponName, net, split, setSplit, startEmi, canSplit }: {
  card: string; holder: string | null; setHolder: (id: string | null) => void;
  coupon: string | null; setCoupon: (v: string | null) => void; net: number;
  couponName: string; setCouponName: (v: string) => void;
  split: SplitDraft | null; setSplit: (v: SplitDraft | null) => void;
  owner?: string | null; startEmi: () => void; canSplit: boolean;
}) {
  const { fmt } = useMoney();
  const t = useTheme();
  return <Card style={{ gap: 10 }}>
    <T v="h2">Card purchase</T>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
      <Chip label="Normal" selected={coupon === null} onPress={() => setCoupon(null)} />
      <Chip label="Coupon" selected={coupon !== null} onPress={() => setCoupon(coupon ?? '')} />
      {canSplit && !split && <Chip label="EMI" icon="calendar-month-outline" onPress={startEmi} />}
    </View>
    {coupon !== null && <>
      <Input label="Offer name" icon="ticket-percent-outline" placeholder="Optional, e.g. Weekend offer" value={couponName} onChangeText={setCouponName} />
      <Input label="Coupon discount" placeholder="Discount amount" keyboardType="decimal-pad" value={coupon} onChangeText={setCoupon} />
      <T v="label" color={net > 0 ? t.primary : t.warning}>{net > 0 ? `Card charge · ${fmt(net, { decimals: true })}` : 'Discount must be less than the price.'}</T>
    </>}
    <CardHolder card={card} owner={owner} selected={holder} change={setHolder} />
    {canSplit && <>
      <SwitchRow icon="account-group-outline" title="Split with friends" value={!!split}
        onChange={enabled => setSplit(enabled ? { mode: 'equal', friends: [{ person: '', amount: '' }] } : null)} />
      {split && <T v="tiny">Turn off splitting to convert this purchase to EMI.</T>}
      {split && <FriendFields split={split} onChange={setSplit} total={Math.max(0, net)} />}
    </>}
  </Card>;
}
