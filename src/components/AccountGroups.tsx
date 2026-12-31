import React, { useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { deleteGroup, groupTotals, listGroups, saveGroup, setAccountGroup, setGroupAccounts, type AccountGroup } from '@/db/groups';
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

/**
 * Accounts screen: groups with their totals as chips (All / each group / + Group). Picking one shows only its accounts;
 * the selected group can be renamed or deleted (its accounts stay, without a group).
 */
export function AccountGroups({ accounts, selected, onSelect }: { accounts: AccountWithBalance[]; selected: string | null; onSelect: (id: string | null) => void }) {
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [members, setMembers] = useState<string | null>(null);
  const { data: groups } = useDbQuery((db) => listGroups(db), [], [] as AccountGroup[]);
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
          onSelect(null);
          toast('Group deleted');
        },
      },
    ]);

  return (
    <View style={{ gap: 8 }}>
      <ChipRow>
        <Chip label="All" icon="view-list-outline" selected={!selected} onPress={() => onSelect(null)} />
        {totals
          .filter((g) => g.group)
          .map((g) => (
            <Chip key={g.group!.id} label={`${g.group!.name} · ${fmt(g.total)}`} color={g.group!.color} selected={selected === g.group!.id} onPress={() => onSelect(g.group!.id)} />
          ))}
        <Chip label="Group" icon="plus" onPress={() => setDraft({ name: '', color: '#2563EB' })} />
      </ChipRow>
      {current?.group ? (
        <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View style={{ width: 10, height: 40, borderRadius: 5, backgroundColor: current.group.color }} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="label" numberOfLines={1}>
              {current.group.name}
            </T>
            <T v="small">
              {current.accounts.length} account{current.accounts.length === 1 ? '' : 's'} · {fmt(current.total)}
            </T>
          </View>
          <Button title="Accounts" icon="playlist-check" small variant="secondary" onPress={() => setMembers(current.group!.id)} />
          <Button title="" icon="pencil-outline" small variant="secondary" onPress={() => setDraft({ id: current.group!.id, name: current.group!.name, color: current.group!.color })} />
          <Button title="" icon="delete-outline" small variant="danger" onPress={() => remove(current.group!)} />
        </Card>
      ) : null}
      {selected && current && !current.accounts.length ? (
        <Button title="Add accounts to this group" icon="plus" variant="secondary" onPress={() => setMembers(selected)} />
      ) : null}
      <GroupSheet
        draft={draft}
        setDraft={setDraft}
        onSaved={(id) => {
          onSelect(id);
          // a new group: pick its accounts straight away
          if (!draft?.id) setMembers(id);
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
  const { fmt } = useMoney();
  const { data: groups } = useDbQuery((db) => listGroups(db), [], [] as AccountGroup[]);
  const totals = groupTotals(accounts, groups).filter((g) => g.group);
  if (!totals.length) return null;
  return (
    <ChipRow>
      {totals.map((g) => (
        <Chip
          key={g.group!.id}
          label={`${g.group!.name} · ${fmt(g.total)}`}
          color={g.group!.color}
          onPress={() => router.push({ pathname: '/accounts', params: { group: g.group!.id } })}
        />
      ))}
    </ChipRow>
  );
}
