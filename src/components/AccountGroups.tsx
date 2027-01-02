import React, { useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { parseLimit } from '@/lib/creditCard';
import { allocation, reserveSavings, deleteGroup, groupTotals, listGroups, saveGroup, setAccountGroup, setGroupAccounts, type AccountGroup } from '@/db/groups';
import type { AccountWithBalance } from '@/db/types';
import { Button, Card, Chip, ChipRow, Icon, Input, Sheet, T, toast } from '@/components/ui';
import { ColorDots, useMoney } from '@/components/finance';

type Draft = { id?: string; name: string; color: string };

/** Create / rename a group (name + colour). `onSaved` gets the group id. */
function GroupSheet({ draft, setDraft, onSaved }: { draft: Draft | null; setDraft: (d: Draft | null) => void; onSaved?: (id: string) => void }) {
  const db = useSQLiteContext();
  const save = async () => {
    if (!draft) return;
    try {
      const id = await saveGroup(db, draft);
      setDraft(null);
      toast(draft.id ? 'Group updated' : 'Group added');
      onSaved?.(id);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <Sheet visible={!!draft} onClose={() => setDraft(null)} title={draft?.id ? 'Edit group' : 'New group'}>
      {draft ? (
        <>
          <Input label="Group name" value={draft.name} onChangeText={(name) => setDraft({ ...draft, name })} placeholder="Savings, Family, Business" />
          <T v="small">Colour</T>
          <ColorDots value={draft.color} onChange={(color) => setDraft({ ...draft, color })} />
          <Button title="Save" icon="check" variant="gradient" onPress={save} />
        </>
      ) : null}
    </Sheet>
  );
}

/** Pick the accounts of a group (many at once). An account in another group moves to this one. */
function MembersSheet({ group, groups, accounts, onClose }: { group: AccountGroup | null; groups: AccountGroup[]; accounts: AccountWithBalance[]; onClose: () => void }) {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const chosen = picked ?? new Set(accounts.filter((a) => group && a.group_id === group.id).map((a) => a.id));
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const close = () => {
    setPicked(null);
    onClose();
  };
  const save = async () => {
    if (!group) return;
    try {
      await setGroupAccounts(db, group.id, [...chosen]);
      toast(`${chosen.size} account${chosen.size === 1 ? '' : 's'} in ${group.name}`);
      close();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <Sheet visible={!!group} onClose={close} title={group ? `Accounts in ${group.name}` : undefined}>
      {group ? (
        <>
          <T v="tiny">Pick the accounts to show together. Balances and entries do not change.</T>
          {accounts.map((a) => {
            const on = chosen.has(a.id);
            const other = a.group_id && a.group_id !== group.id ? groups.find((g) => g.id === a.group_id)?.name : null;
            return (
              <Pressable key={a.id} onPress={() => toggle(a.id)} accessibilityLabel={a.name} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 }}>
                <Icon name={on ? 'checkbox-marked' : 'checkbox-blank-outline'} size={20} color={on ? group.color : t.textMuted} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T v="label" numberOfLines={1} style={{ fontSize: 14 }}>
                    {a.name}
                  </T>
                  <T v="tiny">{other ? `Now in ${other}${on ? ' · moves here' : ''}` : fmt(a.balance)}</T>
                </View>
              </Pressable>
            );
          })}
          <Button title={`Save ${chosen.size} account${chosen.size === 1 ? '' : 's'}`} icon="check" variant="gradient" onPress={save} />
        </>
      ) : null}
    </Sheet>
  );
}

export function AccountAllocation({ account }: { account: AccountWithBalance }) {
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const t = useTheme();
  const [draft, setDraft] = useState<{ balance: number; field: 'Savings' | 'Expenses'; value: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const { savings, expenses, shortfall } = allocation(account);
  const balance = Math.max(0, draft?.balance ?? account.balance);
  const value = draft ? parseLimit(draft.value) : null;
  const valid = value != null && value <= balance;
  const rest = valid ? Math.round((balance - value) * 100) / 100 : 0;
  const amount = (field: 'Savings' | 'Expenses') => draft?.field === field ? draft.value : valid ? String(rest) : '';
  const save = async () => {
    if (!draft || !valid || busy) return;
    setBusy(true);
    try {
      await reserveSavings(db, account.id, draft.field === 'Savings' ? value : rest, draft.balance);
      setDraft(null);
      toast('Allocation saved');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return <View style={{ gap: 8 }}>
    <View style={{ flexDirection: 'row', gap: 12 }}>
      <View style={{ flex: 1 }}><T v="tiny">For expenses</T><T v="label" fit>{fmt(expenses)}</T></View>
      <View style={{ flex: 1 }}><T v="tiny">Savings</T><T v="label" fit color={t.primary}>{fmt(savings)}</T></View>
    </View>
    {shortfall > 0 && <T v="small" color={t.danger}>Below savings target by {fmt(shortfall)}</T>}
    <Button small variant="secondary" title="Allocate balance" onPress={() => setDraft({ balance: account.balance, field: 'Savings', value: String((account.savings_paise ?? 0) / 100) })} />
    <Sheet title="Allocate balance" visible={!!draft} onClose={() => setDraft(null)}>
      {draft && <>
        <T v="h2">{account.name} · {fmt(balance)}</T>
        <T v="small">Enter either amount. The rest goes to the other side.</T>
        {(['Expenses', 'Savings'] as const).map(field =>
          <Input key={field} label={field} placeholder={field + ' amount'} keyboardType="decimal-pad"
            value={amount(field)} onChangeText={value => setDraft({ ...draft, field, value })} />)}
        {shortfall > 0 && <T v="small">Current target {fmt((account.savings_paise ?? 0) / 100)}. Close to keep this target or enter a lower one.</T>}
        {!valid && <T color={t.danger}>Enter an amount from zero to {fmt(balance)}.</T>}
        <T v="small">Savings stays reserved as the balance changes. Spending can still use it. Set savings to zero to clear the target.</T>
        <Button title="Save allocation" disabled={!valid} loading={busy} onPress={save} />
      </>}
    </Sheet>
  </View>;
}

function GroupList({ totals }: { totals: ReturnType<typeof groupTotals> }) {
  const { fmt } = useMoney();
  return <View style={{ gap: 8 }}>
    {totals.map(({ group, accounts, total }) => group && (
      <Pressable key={group.id} accessibilityRole="button" accessibilityLabel={group.name}
        onPress={() => router.push({ pathname: '/account-group', params: { group: group.id } })}>
        <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View style={{ backgroundColor: group.color, width: 5, height: 34, borderRadius: 3 }} />
          <View style={{ flex: 1 }}>
            <T v="label" numberOfLines={1}>{group.name}</T>
            <T v="tiny">{accounts.length} account{accounts.length === 1 ? '' : 's'}</T>
          </View>
          <T v="label" fit style={{ maxWidth: '44%' }}>{fmt(total)}</T>
          <Icon name="chevron-right" size={18} color={group.color} />
        </Card>
      </Pressable>
    ))}
  </View>;
}

export function AccountGroups({ accounts, selected }: { accounts: AccountWithBalance[]; selected: string | null }) {
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [members, setMembers] = useState<string | null>(null);
  const { data: groups, loading } = useDbQuery((db) => listGroups(db), [], [] as AccountGroup[]);
  const totals = groupTotals(accounts, groups);
  const current = totals.find((g) => g.group?.id === selected);

  const remove = (g: AccountGroup) =>
    Alert.alert(`Delete group "${g.name}"?`, 'Its accounts stay; they are just not in a group.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          await deleteGroup(db, g.id);
          router.back();
          toast('Group deleted');
        },
      },
    ]);

  return (
    <View style={{ gap: 8 }}>
      {!selected && <>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <T v="h2">Account groups</T>
          <Button title="New group" small icon="plus" variant="secondary" onPress={() => setDraft({ name: '', color: '#2563EB' })} />
        </View>
        <GroupList totals={totals} />
      </>}
      {selected && !current && <T v="small">{loading ? 'Loading group…' : 'Group no longer available.'}</T>}
      {current?.group ? (
        <Card style={{ gap: 10 }}>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <View style={{ width: 10, height: 40, borderRadius: 5, backgroundColor: current.group.color }} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T v="label" numberOfLines={1}>
                {current.group.name}
              </T>
              <T v="small">
                {current.accounts.length} account{current.accounts.length === 1 ? '' : 's'} · {fmt(current.total)}
              </T>
            </View>
          </View>
          <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
            <Button title="Accounts" icon="playlist-check" small variant="secondary" onPress={() => setMembers(current.group!.id)} />
            <Button title="Edit" icon="pencil-outline" small variant="secondary" onPress={() => setDraft({ id: current.group!.id, name: current.group!.name, color: current.group!.color })} />
            <Button title="Delete" icon="delete-outline" small variant="danger" onPress={() => remove(current.group!)} />
          </View>
        </Card>
      ) : null}
      {selected && current && !current.accounts.length ? (
        <Button title="Add accounts to this group" icon="plus" variant="secondary" onPress={() => setMembers(selected)} />
      ) : null}
      <GroupSheet
        draft={draft}
        setDraft={setDraft}
        onSaved={(id) => {
          if (!draft?.id) router.push({ pathname: '/account-group', params: { group: id } });
        }}
      />
      <MembersSheet group={groups.find((g) => g.id === members) ?? null} groups={groups} accounts={accounts} onClose={() => setMembers(null)} />
    </View>
  );
}

/** Account overview: which group this account is shown under (or none), and making a new group for it. */
export function GroupPicker({ account }: { account: AccountWithBalance }) {
  const db = useSQLiteContext();
  const [draft, setDraft] = useState<Draft | null>(null);
  const { data: groups } = useDbQuery((db) => listGroups(db), [], [] as AccountGroup[]);
  const pick = (id: string | null) => setAccountGroup(db, account.id, id).catch((e: Error) => toast(e.message, 'error'));
  return (
    <View style={{ gap: 6 }}>
      <T v="small">Group</T>
      <ChipRow>
        <Chip label="None" selected={!account.group_id} onPress={() => pick(null)} />
        {groups.map((g) => (
          <Chip key={g.id} label={g.name} color={g.color} selected={account.group_id === g.id} onPress={() => pick(g.id)} />
        ))}
        <Chip label="New group" icon="plus" onPress={() => setDraft({ name: '', color: '#2563EB' })} />
      </ChipRow>
      <GroupSheet draft={draft} setDraft={setDraft} onSaved={(id) => pick(id)} />
    </View>
  );
}

/** Home: each group's total (only when groups exist); tap opens Accounts on that group. */
export function GroupTotalsRow({ accounts }: { accounts: AccountWithBalance[] }) {
  const { data: groups } = useDbQuery((db) => listGroups(db), [], [] as AccountGroup[]);
  const totals = groupTotals(accounts, groups).filter((g) => g.group);
  if (!totals.length) return null;
  return <GroupList totals={totals} />;
}
