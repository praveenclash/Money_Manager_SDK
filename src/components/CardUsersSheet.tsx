import React, { useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { listCardUsers, removeCardUser, saveCardUser } from '@/db/cardUsers';
import { useDbQuery } from '@/hooks/useDbQuery';
import { Button, Input, Row, Sheet, SwitchRow, T, toast } from './ui';
import { routeCardHistory } from '@/db/move';

type Profile = Awaited<ReturnType<typeof listCardUsers>>[number];
type Draft = { id?: string; nickname: string; person: string; last4: string; paysBack: boolean };

export function CardUsersSheet({ id, name, close }: { id: string; name: string; close: () => void }) {
  const db = useSQLiteContext();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const { data, loading, reload } = useDbQuery(async db => {
    try { return await listCardUsers(db, id); } catch { return null; }
  }, [id], null as Profile[] | null);
  const run = async (work: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setSaving(true);
    try {
      await work();
      setDraft(null);
      reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
      lock.current = false;
    }
  };
  const save = () => {
    if (!draft) return;
    if (!draft.nickname.trim() || !draft.person.trim()) return toast('Enter a nickname and a person', 'error');
    if (draft.last4 && !/^\d{4}$/.test(draft.last4)) return toast('Enter the last four digits or leave blank', 'error');
    return run(async () => {
      await saveCardUser(db, {
        id: draft.id, account_id: id, nickname: draft.nickname.trim(), person: draft.person.trim(), last4: draft.last4 || null, pays_back: draft.paysBack ? 1 : 0,
      });
      // their earlier spends on this card (tagged to them) become money they owe too
      if (draft.paysBack) {
        const n = await routeCardHistory(db, id);
        if (n) toast(`${n} earlier spend${n === 1 ? '' : 's'} moved to Money reminders`);
      }
    });
  };
  const remove = (userId: string) => Alert.alert('Remove card user?', 'This removes the user from the picker. Card balances stay the same.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Remove', style: 'destructive', onPress: () => run(() => removeCardUser(db, userId)) },
  ]);
  return (
    <Sheet title={draft ? (draft.id ? 'Edit card user' : 'Add card user') : 'Card users'} visible onClose={() => { if (!saving) close(); }}>
      <T v="small">Purchases by these users stay on {name} with one balance and one bill.</T>
      {draft ? <>
        <Input label="Nickname" placeholder="e.g. Family card" value={draft.nickname} onChangeText={nickname => setDraft({ ...draft, nickname })} />
        <Input label="Used by" placeholder="Person’s name" value={draft.person} onChangeText={person => setDraft({ ...draft, person })} />
        <Input label="Last 4 digits (optional)" placeholder="For an add-on card" keyboardType="number-pad" maxLength={4}
          value={draft.last4} onChangeText={last4 => setDraft({ ...draft, last4 })} />
        <SwitchRow icon="hand-coin-outline" title="They pay me back" subtitle="Their spends become money they owe you (Money reminders), not your spending"
          value={draft.paysBack} onChange={paysBack => setDraft({ ...draft, paysBack })} />
        <Button title="Save user" icon="check" loading={saving} onPress={save} />
        <Button title="Back to users" variant="secondary" disabled={saving} onPress={() => setDraft(null)} />
        {draft.id ? <Button title="Remove user" variant="danger" disabled={saving} onPress={() => remove(draft.id!)} /> : null}
      </> : loading ? <T v="small">Loading users…</T> : !data ? (
        <Button title="Retry loading users" onPress={reload} />
      ) : <>
        {!data.length && <T v="label">No additional users yet</T>}
        {data.map(user => <Row key={user.id} icon="account-outline" title={user.person}
          subtitle={user.nickname + (user.last4 ? ' · ••' + user.last4 : '') + (user.pays_back ? ' · pays you back' : '')}
          onPress={() => setDraft({ id: user.id, nickname: user.nickname, person: user.person, last4: user.last4 ?? '', paysBack: !!user.pays_back })} />)}
        <Button title="Add card user" icon="account-plus-outline" onPress={() => setDraft({ nickname: '', person: '', last4: '', paysBack: false })} />
      </>}
    </Sheet>
  );
}
