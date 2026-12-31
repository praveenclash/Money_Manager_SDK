import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { useTheme, withAlpha } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { getPerson, savePersonAliases, smsNames, type SmsName } from '@/db/people';
import { Button, Chip, Icon, Input, Sheet, T, toast } from '@/components/ui';

/** "↓2 ↑1": how many SMS received money from / paid money to this name. */
export const smsCounts = (x: Pick<SmsName, 'income' | 'expense'>) => [x.income ? `↓${x.income}` : '', x.expense ? `↑${x.expense}` : ''].filter(Boolean).join(' ');

/**
 * Pick the names a person's bank SMS use (multi-select): payers from income SMS and payees from expense SMS, most
 * used first. Saved, money back / loans / splits for this person also match those SMS.
 */
export function SmsNamesPicker({ person, visible, onClose }: { person: string; visible: boolean; onClose: () => void }) {
  const t = useTheme();
  const db = useSQLiteContext();
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const { data } = useDbQuery(
    async (db) => (visible ? { names: await smsNames(db), mine: (await getPerson(db, person))?.aliases ?? [] } : null),
    [visible, person],
    null,
  );
  const chosen = picked ?? new Set((data?.mine ?? []).map((a) => a.toLowerCase()));
  const toggle = (n: string) => {
    const next = new Set(chosen);
    if (next.has(n.toLowerCase())) next.delete(n.toLowerCase());
    else next.add(n.toLowerCase());
    setPicked(next);
  };
  const filter = (list: SmsName[]) => list.filter((x) => !q.trim() || x.name.toLowerCase().includes(q.trim().toLowerCase()));
  const save = async () => {
    const all = [...new Set([...(data?.names ?? []).map((x) => x.name), ...(data?.mine ?? [])])];
    try {
      await savePersonAliases(db, person, all.filter((n) => chosen.has(n.toLowerCase())));
      toast(`SMS names saved for ${person}`);
      setPicked(null);
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const section = (title: string, list: SmsName[]) =>
    list.length ? (
      <View style={{ gap: 6 }}>
        <T v="small">{title}</T>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {list.map((x) => (
            <Chip
              key={x.name}
              label={`${x.name} · ${smsCounts(x)}${x.person && x.person.toLowerCase() !== person.trim().toLowerCase() ? ` · ${x.person}` : ''}`}
              icon={chosen.has(x.name.toLowerCase()) ? 'check' : undefined}
              selected={chosen.has(x.name.toLowerCase())}
              onPress={() => toggle(x.name)}
            />
          ))}
        </View>
      </View>
    ) : null;
  const names = filter(data?.names ?? []);
  return (
    <Sheet visible={visible} onClose={() => { setPicked(null); onClose(); }} title={`SMS names for ${person || '…'}`}>
      <T v="tiny">Pick every name {person || 'this person'}’s bank SMS show (you can pick many). Their payments are then found by any of them.</T>
      <Input icon="magnify" placeholder="Search names in SMS" value={q} onChangeText={setQ} />
      {section('Names in your bank SMS (↓ received from · ↑ paid to)', names)}
      {data && !names.length ? <T v="small" color={t.textMuted}>No names found in your bank SMS yet.</T> : null}
      <Button title={`Save ${chosen.size} name${chosen.size === 1 ? '' : 's'}`} icon="check" variant="gradient" onPress={save} />
    </Sheet>
  );
}

/** Under a person's name field: the SMS names grouped for them, and a tap to change them. */
export function SmsNamesButton({ person }: { person: string }) {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  const { data: p } = useDbQuery((db) => (person.trim() ? getPerson(db, person) : Promise.resolve(null)), [person, open], null);
  if (!person.trim()) return null;
  const list = p?.aliases ?? [];
  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        accessibilityLabel={`SMS names for ${person}`}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, borderRadius: 12, backgroundColor: withAlpha(t.primary, 0.07) }}
      >
        <Icon name="message-text-outline" size={16} color={t.primary} />
        <T v="small" style={{ flex: 1 }} numberOfLines={2}>
          {list.length ? `In SMS as: ${list.join(', ')}` : `How do ${person.trim()}’s bank SMS show the name? Pick them`}
        </T>
        <T v="small" color={t.primary}>
          {list.length ? 'Change' : 'Pick'}
        </T>
      </Pressable>
      <SmsNamesPicker person={person} visible={open} onClose={() => setOpen(false)} />
    </>
  );
}
