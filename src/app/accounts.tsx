import React, { useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { Alert, Pressable, View } from 'react-native';
import { Text } from '@/components/AppText';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { syncAffectedReminders } from '@/lib/recurring';
import { closingAt, initialCardBalance, lastClosing, parseLimit } from '@/lib/creditCard';
import { deleteAccountWith, followsSmsBalance, listAccounts, listTxns, saveAccount, saveOrder, setAccountArchived, setBalanceFromSms, usageCounts, type DeleteMode } from '@/db/repo';
import type { AccountType, AccountWithBalance } from '@/db/types';
import { bankKey } from '@/lib/format';
import { Button, Card, Chip, ChipRow, EmptyState, HeroCard, Icon, Input, Row, Screen, Sheet, SwitchRow, T, tapFeedback, toast } from '@/components/ui';
import { ColorDots, DateTimeField, IconGrid, managedTxnRoute, TxnRow, useMoney } from '@/components/finance';
import { PaymentCardFace } from '@/components/PaymentCardFace';
import { CyclePreview } from '@/components/CyclePreview';
import { AccountAllocation, AccountGroups, GroupPicker } from '@/components/AccountGroups';

const TYPES: { key: AccountType; label: string; icon: string }[] = [
  { key: 'bank', label: 'Bank', icon: 'bank' },
  { key: 'cash', label: 'Cash', icon: 'wallet' },
  { key: 'card', label: 'Credit card', icon: 'credit-card-outline' },
  { key: 'wallet', label: 'Wallet', icon: 'cellphone-nfc' },
];

type Draft = {
  id?: string; name: string; type: AccountType; last4: string; bank: string; opening: string; color: string; icon: string; archived: number;
  limit: string; available: string; statement: string; due: string; manualOpening?: boolean;
  linkedId: string | null; debit: boolean; debitDigits: string;
  bankWide: boolean; cycleStart: number | null; cycleEnd: number | null;
};

function newAccount(type: AccountType = 'bank'): Draft {
  return { name: '', type, bank: '', last4: '', opening: '0', color: '#2563EB', icon: TYPES.find(x => x.key === type)!.icon,
    linkedId: null, debit: false, debitDigits: '',
    bankWide: false, cycleStart: null, cycleEnd: null,
    archived: 0, limit: '', available: '', statement: '7', due: '27' };
}

function editDraft(a: AccountWithBalance, debit = false): Draft {
  return {
    id: a.id, name: a.name, type: a.type, last4: a.last4 ?? '', bank: a.bank ?? '',
    opening: String(a.opening_balance), color: a.color, icon: a.icon, archived: a.archived,
    linkedId: a.shared_limit_id ?? null, debit: debit || !!a.debit_last4, debitDigits: a.debit_last4 ?? '',
    bankWide: !!a.share_bank_limit, cycleStart: a.cycle_start ?? null, cycleEnd: a.cycle_end ?? null,
    limit: String(a.credit_limit ?? ''), available: '', statement: String(a.statement_day ?? 7), due: String(a.payment_day ?? 27),
  };
}

export default function Accounts() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const { newCard, editCard, group } = useLocalSearchParams<{ newCard?: string; editCard?: string; group?: string }>();
  const [changes, setDraft] = useState<Draft | null | undefined>(() => newCard === '1' ? newAccount('card') : undefined);
  const [saving, setSaving] = useState(false);
  const [chooser, setChooser] = useState<'type' | 'debit' | null>(null);
  const [overview, setOverview] = useState<string | null>(null);
  const savingRef = React.useRef(false);
  const [arrange, setArrange] = useState(false);
  const [removing, setRemoving] = useState<AccountWithBalance | null>(null);
  const [mode, setMode] = useState<DeleteMode['kind']>('move');
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const [showIcons, setShowIcons] = useState(false);

  const { data, loading, reload } = useDbQuery(
    async (db) => {
      try {
        const [all, usage] = await Promise.all([listAccounts(db, true), usageCounts(db)]);
        return { all, usage: usage.accounts, failed: false };
      } catch {
        return { all: [], usage: new Map<string, number>(), failed: true };
      }
    },
    [],
    { all: [] as AccountWithBalance[], usage: new Map<string, number>(), failed: false },
  );
  const active = data.all.filter((a) => !a.archived);
  const requested = active.find(a => a.id === editCard && a.type === 'card');
  const draft = changes === undefined && requested ? editDraft(requested) : changes;
  const archived = data.all.filter((a) => a.archived);
  const total = active.reduce((s, a) => s + a.balance, 0);
  const cardBalance = active.reduce((s, a) => s + (a.type === 'card' ? a.balance : 0), 0);
  const focused = active.find(a => a.id === overview);
  const draftBank = bankKey(draft?.bank);
  const bankPrimary = draft?.type === 'card' && draftBank
    ? active.find(a => a.id !== draft.id && a.type === 'card' && a.share_bank_limit && bankKey(a.bank) === draftBank)
    : undefined;
  const linkedId = bankPrimary?.id ?? draft?.linkedId ?? null;
  const primary = data.all.find(a => a.id === linkedId);
  const useLimits = draft?.type === 'card' && !draft.id && !draft.manualOpening && !linkedId;
  const initial = useLimits && (draft.limit.trim() || draft.available.trim())
    ? initialCardBalance(draft.limit, draft.available) : null;
  const dependents = draft?.id ? data.all.filter(a => a.shared_limit_id === draft.id) : [];
  const shareOptions = draft?.type === 'card' && !dependents.length ? active.filter(a =>
    a.type === 'card' && a.id !== draft.id && !a.shared_limit_id && a.bank?.trim() && a.credit_limit &&
    (!draft.bank.trim() || bankKey(a.bank) === bankKey(draft.bank))) : [];
  const used = (id: string) => data.usage.get(id) ?? 0;

  const open = (a?: AccountWithBalance, type: AccountType = 'bank', debit = false) => {
    setChooser(null);
    setOverview(null);
    setShowIcons(false);
    setDraft(a ? editDraft(a, debit) : { ...newAccount(type), debit });
  };
  const transfer = (a: AccountWithBalance) => {
    setOverview(null);
    router.push({ pathname: '/transaction/new', params: { type: 'transfer', fromAccount: a.id } });
  };

  const save = async () => {
    if (savingRef.current) return;
    if (!draft?.name.trim()) return toast('Enter a name', 'error');
    if (initial?.error) return toast(initial.error, 'error');
    const card = draft.type === 'card';
    const ownLimit = card && !linkedId;
    const limit = ownLimit && draft.limit.trim() ? parseLimit(draft.limit) : null;
    if (ownLimit && draft.limit.trim() && !limit) return toast('Enter a positive total credit limit.', 'error');
    if (card && linkedId && !primary) return toast('Choose the primary card again', 'error');
    if (ownLimit && draft.bankWide && (!bankKey || !limit)) return toast('Enter the bank name and shared credit limit', 'error');
    if (card && draft.cycleStart != null && draft.cycleEnd != null && draft.cycleStart > draft.cycleEnd) return toast('Choose a closing date after the start date', 'error');
    const debit = draft.type === 'bank' && draft.debit;
    if (debit && !/^\d{4}$/.test(draft.debitDigits)) return toast('Enter the last four debit card digits', 'error');
    const sharedOpening = card && linkedId && !draft.id;
    const used = sharedOpening ? parseLimit(draft.opening || '0') : 0;
    if (used == null) return toast('Check the outstanding amount for this card', 'error');
    const opening = useLimits ? initial?.opening ?? 0 : sharedOpening ? -used : Number(draft.opening.replace(/,/g, ''));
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
        bank: draft.bank.trim(),
        shared_limit_id: card ? linkedId : null,
        share_bank_limit: ownLimit && draft.bankWide ? 1 : 0,
        cycle_start: card ? draft.cycleStart : null,
        cycle_end: card ? draft.cycleEnd : null,
        debit_last4: debit ? draft.debitDigits : null,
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
        if (newCard === '1' || editCard === id) router.dismissTo(route);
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
    if (data.all.some(other => other.shared_limit_id === a.id)) return toast('Unlink cards that share this limit first', 'error');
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
      {!group && <>
        <HeroCard style={{ gap: 4 }}>
          <Text style={{ color: 'rgba(255,255,255,0.8)' }}>Net worth</Text>
          <Text style={{ color: '#fff', fontSize: 30, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
            {fmt(total)}
          </Text>
          <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 12 }}>
            {active.length} account{active.length === 1 ? '' : 's'}{archived.length ? ` · ${archived.length} hidden` : ''}
          </Text>
          {active.some(a => a.type === 'card') && <View style={{ flexDirection: 'row', gap: 12, paddingTop: 12, marginTop: 8, borderTopWidth: 1, borderColor: '#FFFFFF40' }}>
            <View style={{ flex: 1, gap: 3 }}>
              <T v="tiny" color="#FFFFFF">Bank, cash & wallets</T>
              <T v="label" color="#FFFFFF" fit>{fmt(total - cardBalance)}</T>
            </View>
            <View style={{ flex: 1, gap: 3 }}>
              <T v="tiny" color="#FFFFFF">Credit card balance</T>
              <T v="label" color="#FFFFFF" fit>{fmt(cardBalance)}</T>
            </View>
          </View>}
        </HeroCard>

        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button title="Add account" icon="plus" variant="gradient" small style={{ flex: 1 }} onPress={() => setChooser('type')} />
          <Button title={arrange ? 'Done' : 'Reorder'} icon={arrange ? 'check' : 'swap-vertical'} variant="secondary" small style={{ flex: 1 }} onPress={() => setArrange(!arrange)} />
        </View>

      </>}
      {data.failed ? <Button title="Retry loading accounts" onPress={reload} /> : loading && !data.all.length ? <T v="small">Loading accounts…</T>
        : active.length === 0 ? <EmptyState icon="bank-outline" title="No accounts" subtitle="Add your bank, card, wallet or cash." /> : null}
      {group ? <AccountGroups accounts={active} selected={group} /> : null}
      {active.map((a, i) => (!group || a.group_id === group ? renderAccount(a, i) : null))}
      {!group && !arrange && <AccountGroups accounts={active} selected={null} />}

      {!group && archived.length ? (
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
              <Button title="Unhide" small variant="secondary" onPress={() => setAccountArchived(db, a.id, false).catch(e => toast(e.message, 'error'))} />
              <Pressable onPress={() => startDelete(a)} hitSlop={6} style={{ padding: 6 }}>
                <Icon name="delete-outline" size={20} color={t.danger} />
              </Pressable>
            </View>
          ))}
        </Card>
      ) : null}

      {!group && <T v="small" style={{ textAlign: 'center' }}>
        Add the last digits to match bank SMS to the right account.
      </T>}

      <Sheet title={chooser === 'debit' ? 'Link a debit card' : 'Add account'} visible={!!chooser} onClose={() => setChooser(null)}>
        {chooser === 'type' ? <>
          <Row icon="bank" title="Bank account" subtitle="Savings or current account" onPress={() => open(undefined, 'bank')} />
          <Row icon="credit-card-chip-outline" title="Credit card" subtitle="Own or shared limit with separate billing" onPress={() => open(undefined, 'card')} />
          <Row icon="credit-card-outline" title="Debit card" subtitle="Use a bank account’s existing balance" onPress={() => setChooser('debit')} />
          <Row icon="wallet" title="Cash" subtitle="Cash in hand" onPress={() => open(undefined, 'cash')} />
          <Row icon="cellphone-nfc" title="Wallet" subtitle="Prepaid or digital wallet" onPress={() => open(undefined, 'wallet')} />
        </> : chooser === 'debit' ? <>
          <T v="small">Choose the bank account this card spends from. Its balance is counted once.</T>
          {active.filter(a => a.type === 'bank').map(a => <Row key={a.id} title={a.name} icon={a.icon}
            subtitle={a.debit_last4 ? 'Edit debit card · ••' + a.debit_last4 : fmt(a.balance)}
            onPress={() => open(a, 'bank', true)} />)}
          <Button title="Add bank with debit card" icon="plus" onPress={() => open(undefined, 'bank', true)} />
          <Button title="Back to account types" variant="ghost" onPress={() => setChooser('type')} />
        </> : null}
      </Sheet>
      {focused && <Overview account={focused} onClose={() => setOverview(null)} edit={() => open(focused)}
        transfer={active.length > 1 ? () => transfer(focused) : undefined} />}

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
                <Chip key={x.key} label={x.label} icon={x.icon} selected={draft.type === x.key} onPress={() => {
                  if (dependents.length && x.key !== 'card') return toast('Unlink cards that share this limit first', 'error');
                  setDraft({ ...draft, type: x.key, icon: TYPES.some((y) => y.icon === draft.icon) ? x.icon : draft.icon });
                }} />
              ))}
            </ChipRow>
            <Input label={draft.type === 'card' ? 'Card nickname' : 'Name'} value={draft.name} onChangeText={(v) => setDraft({ ...draft, name: v })} placeholder={draft.type === 'card' ? 'e.g. HDFC Credit Card' : 'e.g. IOB Savings'} />
            {(draft.type === 'bank' || draft.type === 'card') && (
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Input label="Bank" value={draft.bank} onChangeText={(v) => setDraft({ ...draft, bank: v, linkedId: null })} placeholder="IOB" />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Input label="Last digits (SMS)" value={draft.last4} onChangeText={(v) => setDraft({ ...draft, last4: v })} placeholder="0327" keyboardType="number-pad" maxLength={6} />
              </View>
            </View>)}
            {draft.type === 'bank' && <>
              <SwitchRow title="Linked debit card" icon="credit-card-outline" subtitle="Spends come from this bank balance."
                value={draft.debit} onChange={debit => setDraft({ ...draft, debit })} />
              {draft.debit && <Input label="Debit card · last 4 digits" keyboardType="number-pad" placeholder="1234" maxLength={4}
                value={draft.debitDigits} onChangeText={debitDigits => setDraft({ ...draft, debitDigits })} />}
            </>}
            {draft.type === 'card' && <>
              {!bankPrimary && !draft.bankWide && (shareOptions.length || draft.linkedId) ? <>
                <T v="small">Credit limit</T>
                <ChipRow>
                  <Chip label="Own limit" selected={!linkedId} onPress={() => setDraft({ ...draft, linkedId: null })} />
                  {shareOptions.map(a => <Chip key={a.id} label={'Share with ' + a.name} icon="link-variant"
                    selected={linkedId === a.id} onPress={() => setDraft({ ...draft, linkedId: a.id, bank: a.bank! })} />)}
                </ChipRow>
              </> : null}
              {primary ? <View style={{ backgroundColor: t.cardAlt, gap: 6, padding: 12, borderRadius: 14 }}>
                <T v="label">{fmt(primary.credit_limit ?? 0)} shared with {primary.name}</T>
                <T v="tiny">{bankPrimary ? 'All credit cards at this bank use one limit.' : 'These cards use one limit.'} Each card keeps its own statement.</T>
              </View> : <>
                <Input label="Total credit limit" icon="credit-card-outline" value={draft.limit} placeholder="e.g. 1,00,000"
                  keyboardType="decimal-pad" onChangeText={limit => setDraft({ ...draft, limit })} />
                <SwitchRow title="Share across this bank" icon="link-variant"
                  subtitle={draft.bankWide ? 'All existing and future credit cards at this bank will use this limit.' :
                    dependents.length ? 'Existing links stay in place. New cards link only when selected.' : 'Turn on to include existing and future credit cards at this bank.'}
                  value={draft.bankWide} onChange={bankWide => setDraft({ ...draft, bankWide })} />
              </>}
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
              {!draft.id && !linkedId && <Button small variant="ghost" title={useLimits ? 'Use opening balance instead' : 'Use available limit instead'}
                onPress={() => setDraft({ ...draft, manualOpening: !draft.manualOpening })} />}
              {!draft.id && linkedId && <>
                <Input label="Outstanding on this card only" icon="credit-card-outline" value={draft.opening} placeholder="0"
                  keyboardType="decimal-pad" onChangeText={opening => setDraft({ ...draft, opening })} />
                <T v="tiny">Enter just this card’s unpaid amount. Leave at zero if it is already on the primary card.</T>
              </>}
              <SwitchRow title="Exact cycle dates" subtitle="Set the first statement period from your bill." icon="calendar-range"
                value={draft.cycleStart != null} onChange={enabled => {
                  const day = Math.max(1, Math.min(31, Number(draft.statement) || 7));
                  const now = Date.now();
                  setDraft({ ...draft, cycleStart: enabled ? dayjs(lastClosing(now, day)).add(1, 'day').startOf('day').valueOf() : null,
                    cycleEnd: enabled ? closingAt(now, day) : null, statement: String(day) });
                }} />
              {draft.cycleStart != null && draft.cycleEnd != null && <>
                <DateTimeField label="First day of cycle" value={draft.cycleStart} showTime={false}
                  onChange={date => setDraft({ ...draft, cycleStart: dayjs(date).startOf('day').valueOf() })} />
                <DateTimeField label="Statement closing date" value={draft.cycleEnd} showTime={false}
                  onChange={date => setDraft({ ...draft, cycleEnd: dayjs(date).endOf('day').valueOf(), statement: String(dayjs(date).date()) })} />
              </>}
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <View style={{ flex: 1 }}><Input label="Statement day" editable={draft.cycleEnd == null} value={draft.statement} keyboardType="number-pad" maxLength={2} onChangeText={statement => setDraft({ ...draft, statement })} /></View>
                <View style={{ flex: 1 }}><Input label="Due day" value={draft.due} keyboardType="number-pad" maxLength={2} onChangeText={due => setDraft({ ...draft, due })} /></View>
              </View>
              <CyclePreview statement={Number(draft.statement)} due={Number(draft.due)} start={draft.cycleStart} end={draft.cycleEnd} />
              <T v="tiny">The next cycle starts the day after closing. Short months use their last day.</T>
            </>}
            {!useLimits && !(draft.type === 'card' && linkedId && !draft.id) && <Input label="Opening balance" value={draft.opening} onChangeText={(v) => setDraft({ ...draft, opening: v })} keyboardType="numbers-and-punctuation" />}
            {draft.type === 'card' && !useLimits && (!linkedId || draft.id) && <T v="tiny">Use a negative opening balance for existing debt. Available credit updates with each transaction.</T>}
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
              <SwitchRow icon="eye-off-outline" title="Hide account" disabled={!!dependents.length} subtitle={dependents.length ? 'Unlink cards that share this limit first.' : 'Leaves net worth and pickers. History stays.'} value={!!draft.archived} onChange={(v) => setDraft({ ...draft, archived: v ? 1 : 0 })} />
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
                  try {
                    await setAccountArchived(db, removing.id, true);
                    setRemoving(null);
                    toast('Account hidden');
                  } catch (e) { toast((e as Error).message, 'error'); }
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
      <Card key={a.id} style={{ gap: 10 }}>
        <Pressable disabled={arrange} accessibilityRole="button" accessibilityLabel={'Overview of ' + a.name} onPress={() => setOverview(a.id)}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View style={{ width: 46, height: 40, borderRadius: 12, backgroundColor: a.type === 'card' ? '#293F7F' : a.debit_last4 ? '#075E5C' : a.color, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name={a.type === 'card' ? 'credit-card-chip-outline' : a.icon} color="#fff" size={24} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="label" numberOfLines={1}>
              {a.name}
            </T>
            <T v="small" numberOfLines={1}>
              {[a.type === 'card' ? 'Credit card' : a.type === 'bank' ? 'Bank' : a.type, a.last4 ? `••${a.last4}` : null, a.bank, used(a.id) ? `${used(a.id)} txn${used(a.id) === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ')}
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
        </Pressable>
        {!arrange && a.type !== 'card' && (group || !!a.savings_paise) && <AccountAllocation account={a} />}
        {a.debit_last4 && a.type === 'bank' && !arrange ? <T v="tiny">Debit card · ••{a.debit_last4}</T> : null}
        {a.type === 'card' && !arrange && (a.shared_limit_id || a.share_bank_limit) ? <T v="tiny">Shared limit · {a.shared_limit_id ? data.all.find(other => other.id === a.shared_limit_id)?.name : 'Primary card'}</T> : null}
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
        {!arrange && <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
          <Button small title="Overview" variant="secondary" style={{ flex: 1 }} onPress={() => setOverview(a.id)} />
          {active.length > 1 && <Button small title="Transfer" variant="secondary" style={{ flex: 1 }} onPress={() => transfer(a)} />}
          <Pressable accessibilityRole="button" accessibilityLabel={'Edit ' + a.name} hitSlop={4} onPress={() => open(a)}
            style={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="pencil-outline" color={t.primary} size={21} />
          </Pressable>
        </View>}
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

function Overview({ account, onClose, edit, transfer }: {
  account: AccountWithBalance; onClose: () => void; edit: () => void; transfer?: () => void;
}) {
  const { fmt } = useMoney();
  const { data, loading, reload } = useDbQuery(async db => {
    try { return await listTxns(db, { accountId: account.id, limit: 8 }); } catch { return null; }
  }, [account.id], null);
  const credit = account.type === 'card';
  return (
    <Sheet visible onClose={onClose} title="Account overview">
      {credit || (account.type === 'bank' && account.debit_last4) ? (
        <PaymentCardFace kind={credit ? 'credit' : 'debit'} nickname={account.name} bank={account.bank}
          digits={credit ? account.last4 : account.debit_last4}
          amount={fmt(credit ? Math.max(-account.balance, 0) : account.balance)} shared={!!(account.shared_limit_id || account.share_bank_limit)} />
      ) : <View style={{ gap: 5 }}>
        <T v="label">{account.name}</T>
        <T v="tiny">{[account.bank, account.last4 ? '••' + account.last4 : null, 'Current balance'].filter(Boolean).join(' · ')}</T>
        <T v="h2" fit>{fmt(account.balance)}</T>
      </View>}
      {credit && account.balance > 0 && <T v="small">Advance credit · {fmt(account.balance)}</T>}
      <GroupPicker account={account} />
      {credit && <Button title="Credit card details" icon="credit-card-outline" variant="secondary" onPress={() => {
        onClose();
        router.push({ pathname: '/credit-cards', params: { id: account.id } });
      }} />}
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Edit" icon="pencil-outline" variant="secondary" small style={{ flex: 1 }} onPress={edit} />
        {transfer && <Button title="Transfer" icon="bank-transfer" small style={{ flex: 1 }} onPress={transfer} />}
      </View>
      {/* entries that went to the wrong account (bank SMS, cash wallet): move them to another account */}
      {data?.length ? <Button title="Move entries to another account" icon="swap-horizontal" variant="secondary" small onPress={() => {
        onClose();
        router.push({ pathname: '/account-move', params: { account: account.id } });
      }} /> : null}
      <T v="h2">Recent transactions</T>
      {loading ? <T v="small">Loading entries…</T> : !data ? <Button title="Retry" onPress={reload} />
        : !data.length ? <T v="small">No transactions for this account.</T> : data.map(entry =>
          <TxnRow key={entry.id} t={entry} onPress={() => {
            onClose();
            router.push(managedTxnRoute(entry) ?? { pathname: '/transaction/[id]', params: { id: entry.id } });
          }} />
        )}
    </Sheet>
  );
}
