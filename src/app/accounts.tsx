import React, { useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { Alert, Pressable, View } from 'react-native';
import { Text } from '@/components/AppText';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { syncAffectedReminders } from '@/lib/recurring';
import { initialCardBalance, parseLimit } from '@/lib/creditCard';
import { deleteAccountWith, followsSmsBalance, listAccounts, saveAccount, saveOrder, setAccountArchived, setBalanceFromSms, usageCounts, type DeleteMode } from '@/db/repo';
import type { AccountType, AccountWithBalance } from '@/db/types';
import { Button, Card, Chip, ChipRow, EmptyState, HeroCard, Icon, Input, Screen, Sheet, SwitchRow, T, tapFeedback, toast } from '@/components/ui';
import { ColorDots, IconGrid, useMoney } from '@/components/finance';

const TYPES: { key: AccountType; label: string; icon: string }[] = [
  { key: 'bank', label: 'Bank', icon: 'bank' },
  { key: 'cash', label: 'Cash', icon: 'wallet' },
  { key: 'card', label: 'Credit card', icon: 'credit-card-outline' },
  { key: 'wallet', label: 'Wallet', icon: 'cellphone-nfc' },
];

type Draft = {
  id?: string; name: string; type: AccountType; last4: string; bank: string; opening: string; color: string; icon: string; archived: number;
  limit: string; available: string; statement: string; due: string; manualOpening?: boolean;
};

function newAccount(type: AccountType = 'bank'): Draft {
  return { name: '', type, bank: '', last4: '', opening: '0', color: '#2563EB', icon: type === 'card' ? 'credit-card-outline' : 'bank',
    archived: 0, limit: '', available: '', statement: '7', due: '27' };
}

export default function Accounts() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const { newCard } = useLocalSearchParams<{ newCard?: string }>();
  const [draft, setDraft] = useState<Draft | null>(() => newCard === '1' ? newAccount('card') : null);
  const [saving, setSaving] = useState(false);
  const savingRef = React.useRef(false);
  const useLimits = draft?.type === 'card' && !draft.id && !draft.manualOpening;
  const initial = useLimits && (draft.limit.trim() || draft.available.trim())
    ? initialCardBalance(draft.limit, draft.available) : null;
  const [arrange, setArrange] = useState(false);
  const [removing, setRemoving] = useState<AccountWithBalance | null>(null);
  const [mode, setMode] = useState<DeleteMode['kind']>('move');
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const [showIcons, setShowIcons] = useState(false);

  const { data } = useDbQuery(
    async (db) => {
      const [all, usage] = await Promise.all([listAccounts(db, true), usageCounts(db)]);
      return { all, usage: usage.accounts };
    },
    [],
    { all: [] as AccountWithBalance[], usage: new Map<string, number>() },
  );
  const active = data.all.filter((a) => !a.archived);
  const archived = data.all.filter((a) => a.archived);
  const total = active.reduce((s, a) => s + a.balance, 0);
  const used = (id: string) => data.usage.get(id) ?? 0;

  const open = (a?: AccountWithBalance) => {
    setShowIcons(false);
    setDraft(
      a
        ? { id: a.id, name: a.name, type: a.type, last4: a.last4 ?? '', bank: a.bank ?? '', opening: String(a.opening_balance), color: a.color, icon: a.icon, archived: a.archived,
          limit: String(a.credit_limit ?? ''), available: '', statement: String(a.statement_day ?? 7), due: String(a.payment_day ?? 27) }
        : newAccount(),
    );
  };

  const save = async () => {
    if (savingRef.current) return;
    if (!draft?.name.trim()) return toast('Enter a name', 'error');
    if (initial?.error) return toast(initial.error, 'error');
    const card = draft.type === 'card';
    const limit = card && draft.limit.trim() ? parseLimit(draft.limit) : null;
    if (card && draft.limit.trim() && !limit) return toast('Enter a positive total credit limit.', 'error');
    const opening = useLimits ? initial?.opening ?? 0 : Number(draft.opening.replace(/,/g, ''));
    if (!Number.isFinite(opening)) return toast('Check the opening balance.', 'error');
    const existing = data.all.find((a) => a.id === draft.id);
    savingRef.current = true;
    setSaving(true);
    try {
      const id = await saveAccount(db, {
        id: draft.id,
        name: draft.name,
        type: draft.type,
        last4: draft.last4.replace(/\D/g, '') || null,
        bank: draft.bank,
        opening_balance: opening,
        ...(card ? { credit_limit: limit, statement_day: Number(draft.statement), payment_day: Number(draft.due) } : {}),
        color: draft.color,
        icon: draft.icon,
        archived: draft.archived,
        created_at: existing?.created_at,
      });
      setDraft(null);
      toast(draft.id ? 'Account updated' : 'Account added');
      if (card && !draft.archived) {
        const route = { pathname: '/credit-cards' as const, params: { id } };
        if (newCard === '1') router.dismissTo(route);
        else router.push(route);
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  };

  /** Balance = last bank SMS balance + entries after it (or back to opening balance + entries). */
  const followSms = async (a: AccountWithBalance, on: boolean) => {
    await setBalanceFromSms(db, a.id, on);
    toast(on ? 'Balance now follows your bank SMS' : 'Balance now uses the opening balance + entries');
  };

  const move = async (index: number, dir: -1 | 1) => {
    const j = index + dir;
    if (j < 0 || j >= active.length) return;
    tapFeedback();
    const ids = active.map((a) => a.id);
    [ids[index], ids[j]] = [ids[j], ids[index]];
    await saveOrder(db, 'accounts', ids);
  };

  const startDelete = (a: AccountWithBalance) => {
    setDraft(null);
    setRemoving(a);
    setMode(used(a.id) ? 'move' : 'detach');
    setMoveTo(active.find((x) => x.id !== a.id)?.id ?? null);
  };

  const confirmDelete = () => {
    if (!removing) return;
    const n = used(removing.id);
    const target = active.find((a) => a.id === moveTo);
    if (n && mode === 'move' && !target) return toast('Pick an account to move them to', 'error');
    const what = !n
      ? 'It has no transactions.'
      : mode === 'move'
        ? `${n} transactions move to "${target!.name}".`
        : mode === 'detach'
          ? `${n} transactions stay, without an account.`
          : `${n} transactions are deleted too. This cannot be undone.`;
    Alert.alert(`Delete "${removing.name}"?`, what, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            const affected = await deleteAccountWith(db, removing.id, n && mode === 'move' ? { kind: 'move', to: target!.id } : mode === 'deleteTxns' ? { kind: 'deleteTxns' } : { kind: 'detach' });
            setRemoving(null);
            await syncAffectedReminders(db, affected).then(
              () => toast('Account deleted'),
              () => toast('Account deleted. Check reminder settings.', 'error'),
            );
          } catch (e) {
            toast((e as Error).message, 'error');
          }
        },
      },
    ]);
  };

  return (
    <Screen>
      <HeroCard>
        <Text style={{ color: 'rgba(255,255,255,0.8)' }}>Net worth</Text>
        <Text style={{ color: '#fff', fontSize: 30, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
          {fmt(total)}
        </Text>
        <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 12 }}>
          {active.length} accounts{archived.length ? ` · ${archived.length} hidden` : ''}
        </Text>
      </HeroCard>

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Add account" icon="plus" variant="gradient" small style={{ flex: 1 }} onPress={() => open()} />
        <Button title={arrange ? 'Done' : 'Reorder'} icon={arrange ? 'check' : 'swap-vertical'} variant="secondary" small style={{ flex: 1 }} onPress={() => setArrange(!arrange)} />
      </View>

      {active.length === 0 ? <EmptyState icon="bank-outline" title="No accounts" subtitle="Add your bank, card, wallet or cash." /> : null}
      {active.map((a, i) => renderAccount(a, i))}

      {archived.length ? (
        <Card style={{ gap: 4 }}>
          <T v="h2">Hidden accounts</T>
          <T v="tiny">Not counted in net worth and not shown in pickers.</T>
          {archived.map((a) => (
            <View key={a.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8, opacity: 0.75 }}>
              <View style={{ width: 36, height: 36, borderRadius: 11, backgroundColor: a.color, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name={a.icon} color="#fff" size={18} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="label" numberOfLines={1}>
                  {a.name}
                </T>
                <T v="tiny">{fmt(a.balance)}</T>
              </View>
              <Button title="Unhide" small variant="secondary" onPress={() => setAccountArchived(db, a.id, false)} />
              <Pressable onPress={() => startDelete(a)} hitSlop={6} style={{ padding: 6 }}>
                <Icon name="delete-outline" size={20} color={t.danger} />
              </Pressable>
            </View>
          ))}
        </Card>
      ) : null}

      <T v="small" style={{ textAlign: 'center' }}>
        Tip: set the last digits of your account / card so SMS map to the right account.
      </T>

      {/* Edit */}
      <Sheet visible={!!draft} onClose={() => setDraft(null)} title={draft?.id ? 'Edit account' : draft?.type === 'card' ? 'New credit card' : 'New account'}>
        {draft ? (
          <>
            <View style={{ alignItems: 'center', gap: 6 }}>
              <Pressable onPress={() => setShowIcons(!showIcons)} style={{ width: 64, height: 64, borderRadius: 20, backgroundColor: draft.color, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name={draft.icon} color="#fff" size={32} />
              </Pressable>
              <T v="tiny">Tap to change icon</T>
            </View>
            <ChipRow>
              {TYPES.map((x) => (
                <Chip key={x.key} label={x.label} icon={x.icon} selected={draft.type === x.key} onPress={() => setDraft({ ...draft, type: x.key, icon: TYPES.some((y) => y.icon === draft.icon) ? x.icon : draft.icon })} />
              ))}
            </ChipRow>
            <Input label="Name" value={draft.name} onChangeText={(v) => setDraft({ ...draft, name: v })} placeholder={draft.type === 'card' ? 'e.g. HDFC Credit Card' : 'e.g. IOB Savings'} />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Input label="Bank" value={draft.bank} onChangeText={(v) => setDraft({ ...draft, bank: v })} placeholder="IOB" />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Input label="Last digits (SMS)" value={draft.last4} onChangeText={(v) => setDraft({ ...draft, last4: v })} placeholder="0327" keyboardType="number-pad" maxLength={6} />
              </View>
            </View>
            {draft.type === 'card' && <>
              <Input label="Total credit limit" icon="credit-card-outline" value={draft.limit} placeholder="e.g. 1,00,000"
                keyboardType="decimal-pad" onChangeText={limit => setDraft({ ...draft, limit })} />
              {useLimits && <>
                <Input label="Available limit" icon="wallet-outline" value={draft.available} placeholder="Full limit if left blank"
                  keyboardType="decimal-pad" onChangeText={available => setDraft({ ...draft, available })} />
                {initial && ('error' in initial ? <T v="small" color={t.danger}>{initial.error}</T> :
                  <View style={{ backgroundColor: t.cardAlt, padding: 14, gap: 6, borderRadius: 16 }}>
                    <T v="label">Opening outstanding · {fmt(initial.used)}</T>
                    <T v="small">{fmt(initial.available)} available · {Math.round(initial.used / initial.limit * 100)}% used</T>
                    <T v="tiny">Only include debt from before the first transaction you record.</T>
                  </View>)}
              </>}
              {!draft.id && <Button small variant="ghost" title={useLimits ? 'Use opening balance instead' : 'Use available limit instead'}
                onPress={() => setDraft({ ...draft, manualOpening: !draft.manualOpening })} />}
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <View style={{ flex: 1 }}><Input label="Statement day" value={draft.statement} keyboardType="number-pad" maxLength={2} onChangeText={statement => setDraft({ ...draft, statement })} /></View>
                <View style={{ flex: 1 }}><Input label="Due day" value={draft.due} keyboardType="number-pad" maxLength={2} onChangeText={due => setDraft({ ...draft, due })} /></View>
              </View>
              <T v="tiny">Choose days from 1 to 31. Short months use the last day.</T>
            </>}
            {!useLimits && <Input label="Opening balance" value={draft.opening} onChangeText={(v) => setDraft({ ...draft, opening: v })} keyboardType="numbers-and-punctuation" />}
            {draft.type === 'card' && !useLimits && <T v="tiny">Use a negative opening balance for existing debt. Available credit updates with each transaction.</T>}
            {(() => {
              const a = draft.id ? data.all.find((x) => x.id === draft.id) : undefined;
              if (!a || a.sms_balance == null || draft.type === 'card') return null;
              const on = followsSmsBalance(a);
              return (
                <SwitchRow
                  icon="message-text-outline"
                  title="Balance from bank SMS"
                  subtitle={
                    on
                      ? `On: ${fmt(a.sms_balance)} from the SMS of ${dayjs(a.sms_balance_at ?? 0).format('D MMM')} + entries after it. Opening balance is not used.`
                      : 'Off: opening balance + all entries'
                  }
                  value={on}
                  onChange={(v) => followSms(a, v)}
                />
              );
            })()}
            <T v="small">Colour</T>
            <ColorDots value={draft.color} onChange={(c) => setDraft({ ...draft, color: c })} />
            {showIcons ? (
              <>
                <T v="small">Icon</T>
                <IconGrid value={draft.icon} color={draft.color} onChange={(i) => setDraft({ ...draft, icon: i })} />
              </>
            ) : null}
            {draft.id ? (
              <SwitchRow icon="eye-off-outline" title="Hide account" subtitle="Leaves net worth and pickers; history stays" value={!!draft.archived} onChange={(v) => setDraft({ ...draft, archived: v ? 1 : 0 })} />
            ) : null}
            <Button title="Save" icon="check" variant="gradient" loading={saving} onPress={save} />
            {draft.id ? (
              <Button
                title="Delete account"
                icon="delete-outline"
                variant="danger"
                onPress={() => {
                  const a = data.all.find((x) => x.id === draft.id);
                  if (a) startDelete(a);
                }}
              />
            ) : null}
          </>
        ) : null}
      </Sheet>

      {/* Delete with options */}
      <Sheet visible={!!removing} onClose={() => setRemoving(null)} title="Delete account">
        {removing ? (
          <>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <View style={{ width: 48, height: 48, borderRadius: 15, backgroundColor: removing.color, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name={removing.icon} color="#fff" size={24} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="h2" numberOfLines={1}>
                  {removing.name}
                </T>
                <T v="small">
                  {used(removing.id) ? `${used(removing.id)} transactions · balance ${fmt(removing.balance)}` : 'Not used by any transaction'}
                </T>
              </View>
            </View>
            {used(removing.id) ? (
              <>
                <T v="small">What should happen to its transactions?</T>
                {renderOption('move', 'bank-transfer', 'Move them to another account', 'Merges the two accounts')}
                {mode === 'move' ? (
                  <ChipRow>
                    {active
                      .filter((a) => a.id !== removing.id)
                      .map((a) => (
                        <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={moveTo === a.id} onPress={() => setMoveTo(a.id)} />
                      ))}
                  </ChipRow>
                ) : null}
                {renderOption('detach', 'link-variant-off', 'Keep them without an account', 'They still count in reports')}
                {renderOption('deleteTxns', 'delete-sweep-outline', 'Delete them too', 'Removes the transactions for good', true)}
              </>
            ) : null}
            <Button title="Delete account" icon="delete" variant="danger" onPress={confirmDelete} />
            {!removing.archived ? (
              <Button
                title="Just hide it instead"
                icon="eye-off-outline"
                variant="secondary"
                onPress={async () => {
                  await setAccountArchived(db, removing.id, true);
                  setRemoving(null);
                  toast('Account hidden');
                }}
              />
            ) : null}
          </>
        ) : null}
      </Sheet>
    </Screen>
  );

  function renderAccount(a: AccountWithBalance, i: number) {
    const follows = followsSmsBalance(a);
    const mismatch = !follows && a.type !== 'card' && a.sms_balance != null && Math.abs(a.sms_balance - a.balance) >= 1;
    return (
      <Card key={a.id} style={{ gap: 10 }} onPress={arrange ? undefined : () => open(a)}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View style={{ width: 46, height: 46, borderRadius: 14, backgroundColor: a.color, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name={a.icon} color="#fff" size={24} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="label" numberOfLines={1}>
              {a.name}
            </T>
            <T v="small" numberOfLines={1}>
              {[a.bank, a.last4 ? `••${a.last4}` : null, a.type, used(a.id) ? `${used(a.id)} txns` : null].filter(Boolean).join(' · ')}
            </T>
          </View>
          {arrange ? (
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <Pressable onPress={() => move(i, -1)} disabled={i === 0} hitSlop={6} style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: t.cardAlt, alignItems: 'center', justifyContent: 'center', opacity: i === 0 ? 0.3 : 1 }}>
                <Icon name="arrow-up" size={18} />
              </Pressable>
              <Pressable
                onPress={() => move(i, 1)}
                disabled={i === active.length - 1}
                hitSlop={6}
                style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: t.cardAlt, alignItems: 'center', justifyContent: 'center', opacity: i === active.length - 1 ? 0.3 : 1 }}
              >
                <Icon name="arrow-down" size={18} />
              </Pressable>
            </View>
          ) : (
            <T v="h2" fit color={a.balance < 0 ? t.danger : t.text} style={{ maxWidth: '42%' }}>
              {fmt(a.balance)}
            </T>
          )}
        </View>
        {a.sms_balance != null && !arrange ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Icon name="message-text-outline" size={14} color={t.textMuted} />
            <T v="small" style={{ flex: 1 }}>
              {follows
                ? `Bank SMS said ${fmt(a.sms_balance)} on ${dayjs(a.sms_balance_at ?? 0).format('D MMM, h:mm A')}; entries after it are added`
                : `Bank SMS balance ${fmt(a.sms_balance)} · ${dayjs(a.sms_balance_at ?? 0).format('D MMM')}`}
            </T>
            {mismatch ? <Button title="Match" small variant="secondary" onPress={() => followSms(a, true)} /> : follows ? <Icon name="check-circle" size={16} color={t.income} /> : null}
          </View>
        ) : null}
      </Card>
    );
  }

  function renderOption(k: DeleteMode['kind'], icon: string, title: string, sub: string, danger?: boolean) {
    const sel = mode === k;
    const c = danger ? t.danger : t.primary;
    return (
      <Pressable
        key={k}
        onPress={() => {
          tapFeedback();
          setMode(k);
        }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: 16, borderWidth: 1.5, borderColor: sel ? c : t.border, backgroundColor: sel ? t.primarySoft : 'transparent' }}
      >
        <Icon name={icon} size={22} color={sel ? c : t.textMuted} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T v="label" color={danger && sel ? t.danger : undefined}>
            {title}
          </T>
          <T v="tiny">{sub}</T>
        </View>
        <Icon name={sel ? 'radiobox-marked' : 'radiobox-blank'} size={22} color={sel ? c : t.textFaint} />
      </Pressable>
    );
  }
}
