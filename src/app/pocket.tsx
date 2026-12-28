import React, { useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { defaultLendRemind, LendRemindFields } from '@/components/LendRemindFields';
import { syncLendReminder } from '@/lib/notify';
import { isPocketLoan, saveLending } from '@/db/repo';
import { Alert, Pressable, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { Text } from '@/components/AppText';
import { useTheme, withAlpha } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { deletePocket, listAccounts, listPocket, pocketSummary, savePocket, type PocketSummary } from '@/db/repo';
import type { AccountWithBalance, PocketView } from '@/db/types';
import { evalAmount } from '@/lib/calc';
import { Button, Card, Chip, ChipRow, EmptyState, HeroCard, Icon, IconCircle, Input, Screen, SectionTitle, Segmented, Sheet, SwitchRow, T, toast } from '@/components/ui';
import { DateTimeField, useMoney } from '@/components/finance';

/** account_id: null = keep it in pocket savings only; set = also add it to the main balance on that account */
type Draft = { id?: string; kind: 'in' | 'out'; amount: string; person: string; note: string; date: number; account_id: string | null };

const nowMs = () => Date.now();
const EMPTY: PocketSummary = { total: 0, got: 0, tookOut: 0, inBalance: 0, byPerson: [] };

/** Pocket savings: money kept aside (pocket money, cash put away). Its own list: never in an account balance. */
export default function Pocket() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [lend, setLend] = useState(false);
  const [remind, setRemind] = useState(true);
  const [remindAt, setRemindAt] = useState(defaultLendRemind);
  const [saving, setSaving] = useState(false);
  const lending = draft?.kind === 'out' && lend;
  const [who, setWho] = useState<string | null>(null);
  const { data } = useDbQuery(
    async (db) => {
      const [list, sum, accounts] = await Promise.all([listPocket(db), pocketSummary(db), listAccounts(db)]);
      return { list, sum, accounts };
    },
    [],
    { list: [] as PocketView[], sum: EMPTY, accounts: [] as AccountWithBalance[] },
  );
  const { list, sum, accounts } = data;
  // the last account chosen for "Add to my main balance" (else the first one, usually Cash)
  const [lastAccount, setLastAccount] = useState<string | null>(null);
  const defaultAccount = lastAccount && accounts.some((a) => a.id === lastAccount) ? lastAccount : (accounts[0]?.id ?? null);

  // what was kept aside in the pocket right after each entry (oldest → newest); entries in the main balance do not count
  const after = new Map<string, number>();
  let run = 0;
  for (const e of [...list].reverse()) {
    if (e.account_id) continue;
    run += e.kind === 'in' ? e.amount : -e.amount;
    after.set(e.id, Math.round(run * 100) / 100);
  }
  const shown = who ? list.filter((e) => e.kind === 'in' && (e.person?.trim() || 'Someone').toLowerCase() === who.toLowerCase()) : list;
  const months: { key: string; items: PocketView[] }[] = [];
  for (const e of shown) {
    const key = dayjs(e.date).format('MMMM YYYY');
    const last = months[months.length - 1];
    if (last?.key === key) last.items.push(e);
    else months.push({ key, items: [e] });
  }
  const people = sum.byPerson.map((p) => p.person).filter((p) => p !== 'Someone');

  const open = (kind: 'in' | 'out', e?: PocketView) => {
    setLend(false);
    setRemind(true);
    setRemindAt(defaultLendRemind());
    setDraft(
      e
        ? { id: e.id, kind: e.kind, amount: String(e.amount), person: e.person ?? '', note: e.note ?? '', date: e.date, account_id: e.account_id ?? null }
        : { kind, amount: '', person: '', note: '', date: nowMs(), account_id: null },
    );
  };

  const { entry } = useLocalSearchParams<{ entry?: string }>();
  const [opened, setOpened] = useState<string>();
  const selected = entry && entry !== opened ? list.find(row => row.id === entry) : null;
  if (selected) {
    setOpened(selected.id);
    open(selected.kind, selected);
  }

  const save = async () => {
    if (!draft || saving) return;
    const amount = evalAmount(draft.amount);
    if (!amount || amount <= 0) return toast('Enter the amount', 'error');
    if (draft.kind === 'out' && !draft.account_id) {
      // what is kept aside without this entry (when editing it)
      const prev = draft.id ? list.find((e) => e.id === draft.id) : null;
      const have = sum.total + (prev && !prev.account_id ? (prev.kind === 'in' ? -prev.amount : prev.amount) : 0);
      if (amount > have + 0.005) return toast(`Only ${fmt(Math.max(0, have))} in your pocket`, 'error');
    }
    if (lending) {
      if (!draft.person.trim()) return toast('Enter who you lent it to', 'error');
      if (remind && remindAt <= nowMs()) return toast('Pick a reminder time in the future', 'error');
      setSaving(true);
      try {
        const id = await saveLending(db, {
          pocket: { replaceId: draft.id }, amount, person: draft.person, note: draft.note,
          account_id: draft.account_id, lent_on: draft.date, remind_at: remind ? remindAt : null,
        });
        setDraft(null);
        await syncLendReminder(db, id);
        toast('Saved to Money reminders');
      } finally {
        setSaving(false);
      }
      return;
    }
    await savePocket(db, { id: draft.id, kind: draft.kind, amount, person: draft.person, note: draft.note, date: draft.date, account_id: draft.account_id });
    if (draft.account_id) setLastAccount(draft.account_id);
    setDraft(null);
    const acc = accounts.find((a) => a.id === draft.account_id)?.name;
    toast(
      draft.id
        ? 'Updated'
        : acc
          ? `${fmt(amount)} ${draft.kind === 'in' ? 'added to' : 'taken from'} your main balance (${acc})`
          : draft.kind === 'in'
            ? `${fmt(amount)} added to pocket savings`
            : `Took ${fmt(amount)} out of pocket savings`,
    );
  };

  const remove = (e: PocketView) =>
    Alert.alert('Delete this entry?', `${e.kind === 'in' ? '+' : '−'}${fmt(e.amount)}${e.person ? ` · ${e.person}` : ''} on ${dayjs(e.date).format('D MMM YYYY')} is removed from pocket savings${e.account_id ? ` and from your main balance (${e.account_name ?? 'account'})` : ''}.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await deletePocket(db, e.id);
          } catch (error) {
            return toast((error as Error).message, 'error');
          }
          setDraft(null);
          toast('Entry deleted');
        },
      },
    ]);

  return (
    <Screen>
      <HeroCard>
        <Text style={{ color: 'rgba(255,255,255,0.85)' }}>Pocket savings</Text>
        <Text style={{ color: '#fff', fontSize: 30, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
          {fmt(sum.total)}
        </Text>
        <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 12 }}>Kept aside · not added to your balance</Text>
        <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 12, marginTop: 4 }}>
          Got {fmt(sum.got)} · Took out {fmt(sum.tookOut)}
        </Text>
        {sum.inBalance ? (
          <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 12, marginTop: 2 }}>
            {fmt(sum.inBalance)} more added to your main balance
          </Text>
        ) : null}
      </HeroCard>

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Add money" icon="plus" variant="gradient" style={{ flex: 1 }} onPress={() => open('in')} />
        <Button title="Take out" icon="minus" variant="secondary" style={{ flex: 1 }} onPress={() => open('out')} />
      </View>

      {sum.byPerson.length ? (
        <Card style={{ gap: 8 }}>
          <SectionTitle title="Who gave" />
          <ChipRow>
            <Chip label="All" selected={!who} onPress={() => setWho(null)} />
            {sum.byPerson.map((p) => (
              <Chip key={p.person} label={`${p.person} ${fmt(p.amount)}`} icon="account-heart-outline" selected={who?.toLowerCase() === p.person.toLowerCase()} onPress={() => setWho(who?.toLowerCase() === p.person.toLowerCase() ? null : p.person)} />
            ))}
          </ChipRow>
          {who ? (
            <T v="tiny">
              {(() => {
                const p = sum.byPerson.find((x) => x.person.toLowerCase() === who.toLowerCase());
                return p ? `${p.person} gave ${fmt(p.amount)} in ${p.count} time${p.count === 1 ? '' : 's'} · last on ${dayjs(p.last).format('D MMM YYYY')}` : '';
              })()}
            </T>
          ) : null}
        </Card>
      ) : null}

      {!list.length ? (
        <EmptyState icon="wallet-giftcard" title="No pocket savings yet" subtitle="Pocket money from family, cash you keep aside… note who gave it. It stays here, apart from your bank and cash balance." />
      ) : null}

      {months.map((m) => (
        <Card key={m.key} style={{ gap: 4 }}>
          <T v="label">{m.key}</T>
          {m.items.map((e, i) => {
            const isIn = e.kind === 'in';
            const color = isIn ? t.income : t.expense;
            return (
              <Pressable
                key={e.id}
                onPress={() => isPocketLoan(e.id) ? router.push({ pathname: '/lent', params: { entry: e.id.split(':')[0] } }) : open(e.kind, e)}
                accessibilityLabel={`${isIn ? 'Got' : 'Took out'} ${fmt(e.amount)}`}
                style={({ pressed }) => ({ flexDirection: 'row', gap: 12, opacity: pressed ? 0.75 : 1 })}
              >
                {/* timeline rail */}
                <View style={{ alignItems: 'center', width: 36 }}>
                  <IconCircle icon={isIn ? 'arrow-bottom-left' : 'arrow-top-right'} color={color} size={36} />
                  {i < m.items.length - 1 ? <View style={{ width: 2, flex: 1, minHeight: 10, backgroundColor: t.glassBorder }} /> : null}
                </View>
                <View style={{ flex: 1, minWidth: 0, paddingBottom: 12 }}>
                  <T v="label" numberOfLines={1}>
                    {isPocketLoan(e.id) ? `${isIn ? 'Returned by' : 'Lent to'} ${e.person}` : isIn ? `From ${e.person || 'someone'}` : e.person ? `Took out · ${e.person}` : 'Took out'}
                  </T>
                  <T v="tiny" numberOfLines={2}>
                    {dayjs(e.date).format('D MMM YYYY, h:mm A')}
                    {e.note ? ` · ${e.note}` : ''}
                  </T>
                  {e.account_id ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 }}>
                      <Icon name="bank-transfer" size={13} color={t.primary} />
                      <T v="tiny" color={t.primary}>
                        In main balance · {e.account_name ?? 'account'}
                      </T>
                    </View>
                  ) : null}
                </View>
                <View style={{ alignItems: 'flex-end', gap: 2 }}>
                  <T v="label" color={color}>
                    {isIn ? '+' : '−'}
                    {fmt(e.amount)}
                  </T>
                  {!who && after.has(e.id) ? <T v="tiny">Pocket {fmt(after.get(e.id) ?? 0)}</T> : null}
                </View>
                {isPocketLoan(e.id) ? <Icon name="bell-outline" size={18} color={t.primary} /> : <Pressable onPress={() => remove(e)} hitSlop={10} accessibilityLabel="Delete entry" style={{ paddingTop: 6, paddingLeft: 2 }}>
                  <Icon name="trash-can-outline" size={18} color={withAlpha(t.danger, 0.85)} />
                </Pressable>}
              </Pressable>
            );
          })}
        </Card>
      ))}

      <Sheet visible={!!draft} onClose={() => setDraft(null)} title={draft?.id ? 'Edit entry' : draft?.kind === 'out' ? 'Take out' : 'Add money'}>
        {draft ? (
          <>
            <Segmented
              value={draft.kind}
              onChange={(k) => setDraft({ ...draft, kind: k })}
              options={[
                { key: 'in', label: 'Got money', color: t.income },
                { key: 'out', label: 'Took out', color: t.expense },
              ]}
            />
            <Input label="Amount" icon="cash" value={draft.amount} onChangeText={(v) => setDraft({ ...draft, amount: v })} keyboardType="numbers-and-punctuation" placeholder="e.g. 500 (you can type 500+250)" />
            <ChipRow>
              {[100, 500, 1000, 2000].map((a) => (
                <Chip key={a} label={fmt(a)} onPress={() => setDraft({ ...draft, amount: String(a) })} />
              ))}
              {draft.kind === 'out' && sum.total > 0 ? <Chip label="All of it" icon="wallet-outline" onPress={() => setDraft({ ...draft, amount: String(sum.total) })} /> : null}
            </ChipRow>
            {draft.kind === 'out' ? (
              <SwitchRow icon="hand-coin-outline" title="Money reminder" subtitle="Lent to someone · get it back later" value={lend} onChange={setLend} />
            ) : null}
            <Input
              label={lending ? 'Who did you lend it to?' : draft.kind === 'in' ? 'Who gave it?' : 'What for? (optional)'}
              icon={draft.kind === 'in' ? 'account-heart-outline' : 'tag-outline'}
              value={draft.person}
              onChangeText={(v) => setDraft({ ...draft, person: v })}
              placeholder={lending ? 'Enter a name' : draft.kind === 'in' ? 'e.g. Amma, Appa, Uncle' : 'e.g. Books, Trip'}
            />
            {lending ? (
              <LendRemindFields remind={remind} remindAt={remindAt} onChange={(on, at) => {
                setRemind(on);
                setRemindAt(at);
              }} />
            ) : null}
            {draft.kind === 'in' && people.length ? (
              <ChipRow>
                {people.slice(0, 8).map((p) => (
                  <Chip key={p} label={p} icon="account" selected={draft.person.trim().toLowerCase() === p.toLowerCase()} onPress={() => setDraft({ ...draft, person: p })} />
                ))}
              </ChipRow>
            ) : null}
            <DateTimeField label="When" value={draft.date} onChange={(ms) => setDraft({ ...draft, date: ms })} />
            {/* merge into the main balance, or keep it apart in the pocket */}
            <SwitchRow
              icon="bank-transfer"
              title={lending ? 'Lend from a main account' : 'Add to my main balance'}
              subtitle={
                lending ? (draft.account_id ? 'Saved as a transfer in Money reminders. Pocket stays unchanged.' : 'Deduct from Pocket and track the money to collect.') : draft.account_id
                  ? `Counts in your balance and reports as ${draft.kind === 'in' ? 'income' : 'an expense'}`
                  : 'Off: stays in pocket savings only, not in your balance'
              }
              value={!!draft.account_id}
              onChange={(v) => setDraft({ ...draft, account_id: v ? defaultAccount : null })}
            />
            {draft.account_id ? (
              <ChipRow>
                {accounts.map((a) => (
                  <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={draft.account_id === a.id} onPress={() => setDraft({ ...draft, account_id: a.id })} />
                ))}
              </ChipRow>
            ) : null}
            <Input label="Note" icon="note-text-outline" value={draft.note} onChangeText={(v) => setDraft({ ...draft, note: v })} placeholder="Optional (e.g. Pongal gift)" multiline />
            <Button title="Save" loading={saving} icon="check" variant="gradient" onPress={() => save().catch(e => toast(e.message, 'error'))} />
            {draft.id ? (
              <Button
                title="Delete entry"
                icon="trash-can-outline"
                variant="danger"
                onPress={() => {
                  const e = list.find((x) => x.id === draft.id);
                  if (e) remove(e);
                }}
              />
            ) : null}
          </>
        ) : null}
      </Sheet>
    </Screen>
  );
}
