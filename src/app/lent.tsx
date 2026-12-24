import React, { useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useSQLiteContext, type SQLiteDatabase } from 'expo-sqlite';
import dayjs from 'dayjs';
import { Text } from '@/components/AppText';
import { useTheme } from '@/theme';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { deleteLending, getLending, listAccounts, listLendings, receiveLending, reopenLending, saveLending, setLendingNotification } from '@/db/repo';
import type { AccountWithBalance, Lending } from '@/db/types';
import { evalAmount } from '@/lib/calc';
import { cancelNotification, scheduleLendReminder } from '@/lib/notify';
import { Button, Card, Chip, ChipRow, EmptyState, HeroCard, Icon, IconCircle, Input, Screen, Sheet, SwitchRow, T, toast } from '@/components/ui';
import { DateTimeField, useMoney } from '@/components/finance';
import { Calculator } from '@/components/Calculator';

/** account_id undefined = not picked yet: the first account. */
type Draft = { id?: string; person: string; amount: string; account_id?: string | null; note: string; lent_on: number; remind: boolean; remind_at: number };
type Receive = { lending: Lending; amount: string; account_id: string | null };

/** Default reminder: a week from now, 10 AM. */
const defaultRemind = () => dayjs().add(7, 'day').hour(10).minute(0).second(0).millisecond(0).valueOf();

/** (Re)schedules the reminder notification of one lending; none once it is paid back. */
async function syncReminder(db: SQLiteDatabase, id: string) {
  const l = await getLending(db, id);
  if (!l) return;
  await cancelNotification(l.notification_id);
  const next = l.settled_at ? null : await scheduleLendReminder(l);
  await setLendingNotification(db, id, next);
}

export default function Lent() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt } = useMoney();
  const params = useLocalSearchParams<{ new?: string }>();
  const blank = (): Draft => ({ person: '', amount: '', note: '', lent_on: Date.now(), remind: true, remind_at: defaultRemind() });
  // Opened from the + button (?new=1): start a new one straight away.
  const [draft, setDraft] = useState<Draft | null>(() => (params.new ? blank() : null));
  const [calc, setCalc] = useState(false);
  const [receive, setReceive] = useState<Receive | null>(null);
  const [showDone, setShowDone] = useState(false);
  const { data } = useDbQuery(
    async (db) => {
      const [items, accounts] = await Promise.all([listLendings(db), listAccounts(db)]);
      return { items, accounts };
    },
    [],
    { items: [] as Lending[], accounts: [] as AccountWithBalance[] },
  );

  const open = data.items.filter((l) => !l.settled_at);
  const done = data.items.filter((l) => l.settled_at);
  const totalDue = open.reduce((s, l) => s + (l.amount - l.returned), 0);
  const dueNow = open.filter((l) => l.remind_at != null && l.remind_at <= now).length;
  const accName = (id: string | null) => data.accounts.find((a) => a.id === id)?.name;

  const draftAccount = draft ? (draft.account_id === undefined ? (data.accounts[0]?.id ?? null) : draft.account_id) : null;

  const edit = (l: Lending) => {
    setCalc(false);
    setDraft({ id: l.id, person: l.person, amount: String(l.amount), account_id: l.account_id, note: l.note ?? '', lent_on: l.lent_on, remind: l.remind_at != null, remind_at: l.remind_at ?? defaultRemind() });
  };

  const save = async () => {
    if (!draft) return;
    const amount = evalAmount(draft.amount);
    if (!draft.person.trim()) return toast('Who did you give the money to?', 'error');
    if (!amount || amount <= 0) return toast('Enter the amount', 'error');
    if (draft.remind && draft.remind_at <= Date.now()) return toast('Pick a reminder time in the future', 'error');
    const prev = draft.id ? data.items.find((x) => x.id === draft.id) : null;
    if (prev && amount < prev.returned) return toast(`${fmt(prev.returned)} is already paid back: the amount can't be less`, 'error');
    const id = await saveLending(db, {
      id: draft.id,
      person: draft.person,
      amount,
      account_id: draftAccount,
      note: draft.note,
      lent_on: draft.lent_on,
      remind_at: draft.remind ? draft.remind_at : null,
    });
    await syncReminder(db, id);
    setDraft(null);
    setCalc(false);
    const acc = accName(draftAccount);
    toast(draft.id ? 'Reminder updated' : acc ? `Saved · ${fmt(amount)} taken from ${acc}` : 'Saved');
  };

  const confirmReceive = async () => {
    if (!receive) return;
    const got = evalAmount(receive.amount);
    const due = receive.lending.amount - receive.lending.returned;
    if (!got || got <= 0) return toast('Enter the amount you got back', 'error');
    if (got > due + 0.005) return toast(`Only ${fmt(due)} is due`, 'error');
    const left = await receiveLending(db, receive.lending.id, got, receive.account_id);
    await syncReminder(db, receive.lending.id);
    setReceive(null);
    toast(left > 0 ? `Got ${fmt(got)} · ${fmt(left)} still due` : `${receive.lending.person} paid back in full 🎉`);
  };

  const remove = (l: Lending) =>
    Alert.alert(
      `Delete reminder for ${l.person}?`,
      l.account_id || l.returned ? 'Its entries in Activity are removed too, so your balances go back to as if it never happened.' : 'Only this reminder is removed.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await cancelNotification(l.notification_id);
            await deleteLending(db, l.id);
            setDraft(null);
            toast('Reminder deleted');
          },
        },
      ],
    );

  const undo = (l: Lending) =>
    Alert.alert('Mark as not paid back?', `${fmt(l.amount)} from ${l.person} becomes due again; the money-back entries are removed.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Mark due',
        onPress: async () => {
          await reopenLending(db, l.id);
          await syncReminder(db, l.id);
          toast('Due again');
        },
      },
    ]);

  return (
    <Screen>
      <HeroCard>
        <Text style={{ color: 'rgba(255,255,255,0.8)' }}>Money to collect</Text>
        <Text style={{ color: '#fff', fontSize: 28, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
          {fmt(totalDue)}
        </Text>
        <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 12 }}>
          {open.length ? `${open.length} ${open.length === 1 ? 'person' : 'people'}${dueNow ? ` · ${dueNow} reminder${dueNow === 1 ? '' : 's'} due` : ''}` : 'Nobody owes you money'}
        </Text>
      </HeroCard>

      <Button
        title="Lent money to someone"
        icon="plus"
        variant="gradient"
        onPress={() => {
          setCalc(false);
          setDraft(blank());
        }}
      />
      <T v="tiny" style={{ textAlign: 'center' }}>
        The amount leaves the account you pick (your balance shows what you really have) and comes back when you mark it received. Reports don&apos;t count it as spending.
      </T>

      {open.length === 0 ? <EmptyState icon="hand-coin-outline" title="No money reminders" subtitle="Gave money to a friend? Note it here and get a reminder to collect it." /> : null}
      {open.map((l) => renderOpen(l))}

      {done.length ? (
        <Card style={{ gap: 4 }}>
          <Pressable onPress={() => setShowDone(!showDone)} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <T v="h2">Paid back ({done.length})</T>
            <Icon name={showDone ? 'chevron-up' : 'chevron-down'} color={t.textMuted} />
          </Pressable>
          {showDone
            ? done.map((l) => (
                <View key={l.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 }}>
                  <IconCircle icon="check-circle" color={t.income} size={34} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <T v="label" numberOfLines={1}>
                      {l.person} · {fmt(l.amount)}
                    </T>
                    <T v="tiny">Paid back {dayjs(l.settled_at!).format('D MMM YYYY')}</T>
                  </View>
                  <Button title="Undo" small variant="secondary" onPress={() => undo(l)} />
                  <Pressable onPress={() => remove(l)} hitSlop={8} accessibilityLabel={`Delete ${l.person}`}>
                    <Icon name="delete-outline" color={t.textMuted} />
                  </Pressable>
                </View>
              ))
            : null}
        </Card>
      ) : null}

      {/* Add / edit */}
      <Sheet
        visible={!!draft}
        onClose={() => {
          setDraft(null);
          setCalc(false);
        }}
        title={draft?.id ? 'Edit money reminder' : 'Lent money'}
      >
        {draft ? (
          <>
            <Input label="Given to" icon="account-outline" value={draft.person} onChangeText={(v) => setDraft({ ...draft, person: v })} placeholder="Friend's name" autoFocus={!draft.id} />
            <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Input label="Amount" icon="cash" value={draft.amount} onChangeText={(v) => setDraft({ ...draft, amount: v })} keyboardType="numbers-and-punctuation" placeholder="e.g. 2000" />
              </View>
              <Pressable
                accessibilityLabel="Calculator"
                onPress={() => setCalc(!calc)}
                style={({ pressed }) => ({ width: 52, height: 52, borderRadius: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: calc ? t.primary : t.primarySoft, opacity: pressed ? 0.75 : 1 })}
              >
                <Icon name="calculator-variant" size={24} color={calc ? '#fff' : t.primary} />
              </Pressable>
            </View>
            {draft.amount && evalAmount(draft.amount) != null && /[+\-*/]/.test(draft.amount) ? <T v="small">= {fmt(evalAmount(draft.amount)!, { decimals: true })}</T> : null}
            {calc ? (
              <Calculator
                key={draft.id ?? 'new'}
                initial={draft.amount}
                onUse={(v) => {
                  setDraft({ ...draft, amount: String(v) });
                  setCalc(false);
                }}
              />
            ) : null}
            <T v="small">Money went out of</T>
            <ChipRow>
              {data.accounts.map((a) => (
                <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={draftAccount === a.id} onPress={() => setDraft({ ...draft, account_id: a.id })} />
              ))}
              <Chip label="Just a note" icon="note-text-outline" selected={!draftAccount} onPress={() => setDraft({ ...draft, account_id: null })} />
            </ChipRow>
            <T v="tiny">{draftAccount ? `${accName(draftAccount) ?? 'The account'} balance goes down now and back up when you get it back.` : 'Balances are not changed (e.g. you lent it before using this app).'}</T>
            <DateTimeField label="Given on" value={draft.lent_on} onChange={(ms) => setDraft({ ...draft, lent_on: ms })} showTime={false} />
            <SwitchRow icon="bell-ring-outline" title="Remind me to collect" subtitle={draft.remind ? dayjs(draft.remind_at).format('ddd, D MMM · h:mm A') : 'No reminder'} value={draft.remind} onChange={(v) => setDraft({ ...draft, remind: v })} />
            {draft.remind ? (
              <>
                <ChipRow>
                  {[
                    { label: 'Tomorrow', at: dayjs().add(1, 'day') },
                    { label: 'In 3 days', at: dayjs().add(3, 'day') },
                    { label: '1 week', at: dayjs().add(7, 'day') },
                    { label: '1 month', at: dayjs().add(1, 'month') },
                  ].map((o) => {
                    const at = o.at.hour(10).minute(0).second(0).millisecond(0).valueOf();
                    return <Chip key={o.label} label={o.label} selected={dayjs(draft.remind_at).isSame(at, 'day')} onPress={() => setDraft({ ...draft, remind_at: at })} />;
                  })}
                </ChipRow>
                <DateTimeField label="Remind on" value={draft.remind_at} onChange={(ms) => setDraft({ ...draft, remind_at: ms })} />
              </>
            ) : null}
            <Input label="Note" icon="note-text-outline" value={draft.note} onChangeText={(v) => setDraft({ ...draft, note: v })} placeholder="e.g. For his bike repair, return by Pongal" multiline />
            <Button title="Save" icon="check" variant="gradient" onPress={save} />
            {draft.id ? (
              <Button
                title="Delete reminder"
                icon="delete-outline"
                variant="danger"
                onPress={() => {
                  const l = data.items.find((x) => x.id === draft.id);
                  if (l) remove(l);
                }}
              />
            ) : null}
          </>
        ) : null}
      </Sheet>

      {/* Got money back */}
      <Sheet visible={!!receive} onClose={() => setReceive(null)} title="Got money back">
        {receive ? (
          <>
            <T v="small">
              {receive.lending.person} owes {fmt(receive.lending.amount - receive.lending.returned)}
              {receive.lending.returned ? ` (paid ${fmt(receive.lending.returned)} of ${fmt(receive.lending.amount)})` : ''}
            </T>
            <Input label="Amount got back" icon="cash" value={receive.amount} onChangeText={(v) => setReceive({ ...receive, amount: v })} keyboardType="numbers-and-punctuation" />
            <ChipRow>
              <Chip label="Full amount" icon="check-all" selected={evalAmount(receive.amount) === receive.lending.amount - receive.lending.returned} onPress={() => setReceive({ ...receive, amount: String(receive.lending.amount - receive.lending.returned) })} />
              <Chip label="Half" onPress={() => setReceive({ ...receive, amount: String(Math.round((receive.lending.amount - receive.lending.returned) / 2)) })} />
            </ChipRow>
            <T v="small">Into</T>
            <ChipRow>
              {data.accounts.map((a) => (
                <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={receive.account_id === a.id} onPress={() => setReceive({ ...receive, account_id: a.id })} />
              ))}
              <Chip label="Not into an account" icon="note-text-outline" selected={!receive.account_id} onPress={() => setReceive({ ...receive, account_id: null })} />
            </ChipRow>
            {!receive.account_id && receive.lending.account_id ? (
              <T v="tiny" color={t.warning}>
                The money left {accName(receive.lending.account_id) ?? 'an account'}; pick an account so your balance comes back up.
              </T>
            ) : null}
            <Button title="Save" icon="check" variant="gradient" onPress={confirmReceive} />
          </>
        ) : null}
      </Sheet>
    </Screen>
  );

  function renderOpen(l: Lending) {
    const due = l.amount - l.returned;
    const late = l.remind_at != null && l.remind_at <= now;
    return (
      <Card key={l.id} style={{ gap: 10 }} onPress={() => edit(l)}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <IconCircle icon="account-cash" color={late ? t.danger : t.primary} size={44} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="label" numberOfLines={1}>
              {l.person}
            </T>
            <T v="small" numberOfLines={1}>
              Given {dayjs(l.lent_on).format('D MMM')}
              {l.account_id ? ` · from ${accName(l.account_id) ?? 'account'}` : ''}
            </T>
          </View>
          <View style={{ alignItems: 'flex-end' }}>
            <T v="h2" color={late ? t.danger : t.text}>
              {fmt(due)}
            </T>
            {l.returned ? <T v="tiny">of {fmt(l.amount)}</T> : null}
          </View>
        </View>
        {l.note ? (
          <T v="small" numberOfLines={2}>
            📝 {l.note}
          </T>
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Icon name={l.remind_at ? 'bell-ring-outline' : 'bell-off-outline'} size={14} color={late ? t.danger : t.textMuted} />
          <T v="tiny" color={late ? t.danger : undefined}>
            {l.remind_at ? `${late ? 'Reminder was' : 'Remind'} ${dayjs(l.remind_at).format('ddd, D MMM · h:mm A')}` : 'No reminder'}
          </T>
        </View>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button title="Got it back" icon="hand-coin" small style={{ flex: 1 }} onPress={() => setReceive({ lending: l, amount: String(due), account_id: l.account_id ?? data.accounts[0]?.id ?? null })} />
          <Button title="Edit" icon="pencil-outline" small variant="secondary" style={{ flex: 1 }} onPress={() => edit(l)} />
        </View>
      </Card>
    );
  }
}
