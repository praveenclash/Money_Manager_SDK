import React, { useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listAccounts } from '@/db/repo';
import { deletePerson, listPeople, savePersonAliases, setAccountAlias, smsAccountNumbers, smsNames, type Person, type SmsAccountNumber, type SmsName } from '@/db/people';
import type { AccountWithBalance } from '@/db/types';
import { Button, Card, Chip, ChipRow, EmptyState, Icon, Input, Screen, SectionTitle, Sheet, T, toast } from '@/components/ui';
import { smsCounts, SmsNamesPicker } from '@/components/SmsNames';

/**
 * People & SMS names: who is who in your bank SMS ("Sasi" = "SASI KUMAR" + a UPI id), the SMS names not given to
 * anyone yet, and which account each account number in the SMS goes to.
 */
export default function People() {
  const t = useTheme();
  const db = useSQLiteContext();
  const [name, setName] = useState('');
  const [picker, setPicker] = useState<string | null>(null);
  const [assign, setAssign] = useState<SmsName | null>(null);
  const [assignTo, setAssignTo] = useState('');
  const [number, setNumber] = useState<SmsAccountNumber | null>(null);
  const { data } = useDbQuery(
    async (db) => {
      const [people, names, numbers, accs] = await Promise.all([listPeople(db), smsNames(db), smsAccountNumbers(db), listAccounts(db)]);
      return { people, names, numbers, accs };
    },
    [],
    { people: [] as Person[], names: [] as SmsName[], numbers: [] as SmsAccountNumber[], accs: [] as AccountWithBalance[] },
  );
  const free = data.names.filter((n) => !n.person);
  const fail = (e: unknown) => toast((e as Error).message, 'error');

  const add = async () => {
    try {
      await savePersonAliases(db, name, []);
      setPicker(name.trim());
      setName('');
    } catch (e) {
      fail(e);
    }
  };
  const removeAlias = (p: Person, alias: string) => savePersonAliases(db, p.name, p.aliases.filter((a) => a !== alias)).catch(fail);
  const removePerson = (p: Person) =>
    Alert.alert(`Remove ${p.name}?`, 'Only the SMS names grouped for them are forgotten. Reminders, loans and splits stay.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => deletePerson(db, (p as Person).id).catch(fail) },
    ]);
  const giveTo = async (person: string) => {
    if (!assign || !person.trim()) return;
    const p = data.people.find((x) => x.name.toLowerCase() === person.trim().toLowerCase());
    try {
      await savePersonAliases(db, person, [...(p?.aliases ?? []), assign.name]);
      toast(`"${assign.name}" is now ${person.trim()}`);
      setAssign(null);
      setAssignTo('');
    } catch (e) {
      fail(e);
    }
  };
  const mapNumber = (accountId: string | null) =>
    number &&
    setAccountAlias(db, number.tail, accountId).then(() => {
      toast(accountId ? `••${number.tail} → ${data.accs.find((a) => a.id === accountId)?.name}` : 'Mapping removed');
      setNumber(null);
    }, fail);

  return (
    <Screen>
      <T v="small">Your bank SMS may name people differently from you (SASI KUMAR, a UPI id). Group those names under the person, so their payments match by itself.</T>

      <Card style={{ gap: 10 }}>
        <SectionTitle title="People" />
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-end' }}>
          <View style={{ flex: 1 }}>
            <Input label="Add a person" value={name} onChangeText={setName} placeholder="Name as you call them, e.g. Sasi" />
          </View>
          <Button title="Add" icon="plus" small onPress={add} />
        </View>
        {data.people.length === 0 ? <T v="small" color={t.textMuted}>No one yet. Add a person, then pick their SMS names.</T> : null}
        {data.people.map((p) => (
          <View key={p.id} style={{ gap: 6, paddingTop: 8, borderTopWidth: 1, borderTopColor: t.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Icon name="account-circle-outline" size={20} color={t.primary} />
              <T v="label" style={{ flex: 1 }}>
                {p.name}
              </T>
              <Button title="Pick SMS names" small variant="secondary" onPress={() => setPicker(p.name)} />
              <Pressable accessibilityLabel={`Remove ${p.name}`} hitSlop={8} onPress={() => removePerson(p)}>
                <Icon name="delete-outline" size={18} color={t.textMuted} />
              </Pressable>
            </View>
            {p.aliases.length ? (
              <ChipRow>
                {p.aliases.map((a) => (
                  <Chip key={a} label={a} icon="close" onPress={() => removeAlias(p, a)} />
                ))}
              </ChipRow>
            ) : (
              <T v="tiny">No SMS names yet.</T>
            )}
          </View>
        ))}
      </Card>

      <Card style={{ gap: 8 }}>
        <SectionTitle title="SMS names not grouped" />
        {free.length === 0 ? <T v="small" color={t.textMuted}>Every name in your bank SMS is grouped (or none read yet).</T> : null}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {free.slice(0, 60).map((n) => (
            <Chip key={n.name} label={`${n.name} · ${smsCounts(n)}`} onPress={() => setAssign(n)} />
          ))}
        </View>
        <T v="tiny">↓ money received from · ↑ money paid to. Tap a name to give it to a person.</T>
      </Card>

      <Card style={{ gap: 8 }}>
        <SectionTitle title="Account numbers in SMS" />
        {data.numbers.length === 0 ? <EmptyState icon="bank-outline" title="No account numbers yet" subtitle="They show here after bank SMS are read." /> : null}
        {data.numbers.map((n) => (
          <Pressable key={n.tail} onPress={() => setNumber(n)} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 }} accessibilityLabel={`Account number ${n.tail}`}>
            <Icon name={n.account ? 'check-circle-outline' : 'alert-circle-outline'} size={20} color={n.account ? t.income : t.warning} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T v="label">••{n.tail}</T>
              <T v="tiny" numberOfLines={1}>
                {n.count} SMS · {n.senders} · last {dayjs(n.last).format('D MMM')}
              </T>
            </View>
            <T v="small" color={n.account ? t.text : t.warning}>
              {n.account ? `${n.account.name}${n.mapped ? ' (set by you)' : ''}` : 'Not matched'}
            </T>
          </Pressable>
        ))}
      </Card>

      <SmsNamesPicker person={picker ?? ''} visible={!!picker} onClose={() => setPicker(null)} />

      <Sheet visible={!!assign} onClose={() => setAssign(null)} title={assign ? `Who is "${assign.name}"?` : undefined}>
        {assign ? (
          <>
            <ChipRow>
              {data.people.map((p) => (
                <Chip key={p.id} label={p.name} onPress={() => giveTo(p.name)} />
              ))}
            </ChipRow>
            <Input label="Or a new person" value={assignTo} onChangeText={setAssignTo} placeholder="Name as you call them" />
            <Button title="Save" icon="check" variant="gradient" onPress={() => giveTo(assignTo)} />
          </>
        ) : null}
      </Sheet>

      <Sheet visible={!!number} onClose={() => setNumber(null)} title={number ? `SMS for ••${number.tail} go to` : undefined}>
        {number ? (
          <>
            <ChipRow>
              {data.accs.map((a) => (
                <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={number.account?.id === a.id} onPress={() => mapNumber(a.id)} />
              ))}
            </ChipRow>
            {number.mapped ? <Button title="Remove this mapping" variant="secondary" onPress={() => mapNumber(null)} /> : null}
            <T v="tiny">Use it when the bank SMS show a number your account does not have (an old card, another digits format).</T>
          </>
        ) : null}
      </Sheet>
    </Screen>
  );
}
