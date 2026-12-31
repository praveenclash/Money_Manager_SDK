import React, { useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { Alert, Pressable, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { Text } from '@/components/AppText';
import { SmsNamesButton } from '@/components/SmsNames';
import { useTheme, withAlpha, type Theme } from '@/theme';
import { useSettings } from '@/store/settings';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import {
  deleteLending,
  findBackTwins,
  findLendTwins,
  isPocketLoan,
  lendingRows,
  listAccounts,
  listLendings,
  receiveLending,
  receiveLendingTxn,
  reopenLending,
  repaymentCandidates,
  saveLending,
  unlinkRepayment,
  type RepaymentCandidate,
} from '@/db/repo';
import type { AccountWithBalance, Lending, Transaction } from '@/db/types';
import { evalAmount } from '@/lib/calc';
import { cancelNotification, syncLendReminder as syncReminder } from '@/lib/notify';
import { applyBankRepayments } from '@/lib/smsImport';
import { Button, Card, Chip, ChipRow, EmptyState, HeroCard, Icon, IconCircle, Input, Screen, Sheet, T, toast } from '@/components/ui';
import { DateTimeField, useMoney } from '@/components/finance';
import { receiveFromPerson } from '@/db/move';
import { Calculator } from '@/components/Calculator';
import { defaultLendRemind as defaultRemind, LendRemindFields } from '@/components/LendRemindFields';

/** account_id undefined = not picked yet: the first account. */
type Draft = { id?: string; person: string; amount: string; account_id?: string | null; note: string; lent_on: number; remind: boolean; remind_at: number };
type Receive = { lending: Lending; amount: string; account_id: string | null };
/** "Got money from Anna" for all their reminders at once. */
type Lump = { person: string; due: number; count: number; amount: string; account_id: string | null };

const isPast = (ms: number) => ms <= Date.now();

export default function Lent() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt } = useMoney();
  const blank = (): Draft => ({ person: '', amount: '', note: '', lent_on: Date.now(), remind: true, remind_at: defaultRemind() });
  // the add popup opens only from the "Reminder to someone" button
  const [draft, setDraft] = useState<Draft | null>(null);
  const [calc, setCalc] = useState(false);
  const [receive, setReceive] = useState<Receive | null>(null);
  const [lump, setLump] = useState<Lump | null>(null);
  // people whose many reminders are listed one by one (opened)
  const [openPeople, setOpenPeople] = useState<string[]>([]);
  const [showDone, setShowDone] = useState(false);
  // money reminders whose timeline is open
  const [shown, setShown] = useState<string[]>([]);
  const lendSkipped = useSettings((s) => s.lendSkipped);
  const setSetting = useSettings((s) => s.set);
  const { data } = useDbQuery(
    async (db) => {
      const [items, accounts, rows, cands] = await Promise.all([listLendings(db), listAccounts(db), lendingRows(db), repaymentCandidates(db, lendSkipped)]);
      return { items, accounts, rows, cands };
    },
    [lendSkipped],
    { items: [] as Lending[], accounts: [] as AccountWithBalance[], rows: [] as Transaction[], cands: [] as RepaymentCandidate[] },
  );
  const toggleTimeline = (id: string) => setShown((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]));

  /** An income that is really this friend paying back: move it onto the money reminder. */
  const linkBack = (l: Lending, x: Transaction) => {
    const due = l.amount - l.returned;
    const left = Math.max(0, due - x.amount);
    Alert.alert(
      `Money back from ${l.person}?`,
      `${fmt(x.amount)} on ${dayjs(x.date).format('D MMM, h:mm A')} is counted here instead of as income. ${left > 0.005 ? `${fmt(left)} stays due.` : 'Paid back in full.'}`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Count it',
          onPress: async () => {
            const r = await receiveLendingTxn(db, l.id, x.amount, x.account_id, x.date, { fromTxnId: x.id });
            await syncReminder(db, l.id);
            toast(r.left > 0 ? `Got ${fmt(x.amount)} back · ${fmt(r.left)} still due` : `${l.person} paid back in full 🎉`);
          },
        },
      ],
    );
  };
  const notThis = (l: Lending, x: Transaction) => setSetting(db, 'lendSkipped', [...lendSkipped, `${l.id}:${x.id}`].slice(-300));

  /** A money back on the timeline that is not from this person (e.g. same name, but for something else). */
  const unlink = (l: Lending, r: Transaction) =>
    Alert.alert(
      `Not money back from ${l.person}?`,
      `${r.sms_hash ? `${fmt(r.amount)} stays in ${accName(r.to_account_id) ?? 'the account'} as income` : `This ${fmt(r.amount)} entry is removed`}, and ${fmt(r.amount)} is due again.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Not from them',
          style: 'destructive',
          onPress: async () => {
            const u = await unlinkRepayment(db, r.id);
            if (!u) return;
            // the income stays: never match it to this reminder again
            if (u.keptId) await setSetting(db, 'lendSkipped', [...lendSkipped, `${l.id}:${u.keptId}`, `*:${u.keptId}`].slice(-300));
            await syncReminder(db, l.id);
            toast(`${fmt(r.amount)} is due again`);
          },
        },
      ],
    );

  const open = data.items.filter((l) => !l.settled_at);
  const done = data.items.filter((l) => l.settled_at);
  const totalDue = open.reduce((s, l) => s + (l.amount - l.returned), 0);
  // one card per person: a card given to Anna makes one reminder per spend, shown together under Anna
  const groups = [...open.reduce((m, l) => m.set(l.person.trim().toLowerCase(), [...(m.get(l.person.trim().toLowerCase()) ?? []), l]), new Map<string, Lending[]>()).values()];
  const saveLump = async () => {
    if (!lump) return;
    const amount = evalAmount(lump.amount) ?? 0;
    if (!lump.account_id) return toast('Choose the account the money came into', 'error');
    try {
      await receiveFromPerson(db, lump.person, amount, lump.account_id, Date.now());
      const left = Math.round((lump.due - amount) * 100) / 100;
      toast(left > 0.005 ? `Got ${fmt(amount)} from ${lump.person} · ${fmt(left)} still due` : `${lump.person} paid back in full 🎉`);
      setLump(null);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const dueNow = open.filter((l) => l.remind_at != null && l.remind_at <= now).length;
  const accName = (id: string | null) => data.accounts.find((a) => a.id === id)?.name;

  const draftAccount = draft ? (draft.account_id === undefined ? (data.accounts[0]?.id ?? null) : draft.account_id) : null;
  // editing a reminder whose money left the bank by an SMS-tracked entry: that entry's account / amount stay
  const bankOut = draft?.id ? data.rows.find((r) => r.lending_id === draft.id && r.account_id && !r.to_account_id && r.sms_hash) : undefined;

  const edit = (l: Lending) => {
    if (l.split_id) {
      router.push('/splits');
      return;
    }
    setCalc(false);
    setDraft({ id: l.id, person: l.person, amount: String(l.amount), account_id: l.account_id, note: l.note ?? '', lent_on: l.lent_on, remind: l.remind_at != null, remind_at: l.remind_at ?? defaultRemind() });
  };

  const { entry } = useLocalSearchParams<{ entry?: string }>();
  const [opened, setOpened] = useState<string>();
  const selected = entry && entry !== opened ? data.items.find(row => row.id === entry) : null;
  React.useEffect(() => {
    if (selected?.split_id) router.replace('/splits');
  }, [selected?.split_id]);
  if (selected && !selected.split_id) {
    setOpened(selected.id);
    edit(selected);
  }

  /** `fromTxn` = the expense a bank SMS already added for this money: it becomes the reminder (its date and account). */
  const save = async (checked = false, fromTxn?: Transaction) => {
    if (!draft) return;
    const amount = evalAmount(draft.amount);
    if (!draft.person.trim()) return toast('Who did you give the money to?', 'error');
    if (!amount || amount <= 0) return toast('Enter the amount', 'error');
    if (draft.remind && isPast(draft.remind_at)) return toast('Pick a reminder time in the future', 'error');
    const prev = draft.id ? data.items.find((x) => x.id === draft.id) : null;
    if (prev && amount < prev.returned) return toast(`${fmt(prev.returned)} is already paid back: the amount can't be less`, 'error');
    // the bank SMS of this payment may be in Activity already: use that entry, do not take the money twice
    // (Cash / "just a note" picked: only a bank SMS that names this person, e.g. the account was left on Cash by mistake)
    const bank = data.accounts.find((a) => a.id === draftAccount);
    if (!draft.id && !checked) {
      const twin = (await findLendTwins(db, { person: draft.person, amount, date: draft.lent_on, namedOnly: !bank || bank.type === 'cash' }))[0];
      if (twin) {
        Alert.alert(
          'Already added from SMS?',
          `A bank SMS already added ${fmt(amount)}${twin.merchant ? ` · ${twin.merchant}` : ''} on ${dayjs(twin.date).format('D MMM, h:mm A')}. Make that entry this money reminder?`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Add new', onPress: () => save(true) },
            { text: 'Use that entry', onPress: () => save(true, twin) },
          ],
        );
        return;
      }
    }
    const accountId = fromTxn ? fromTxn.account_id : draftAccount;
    const id = await saveLending(db, {
      id: draft.id,
      person: draft.person,
      amount,
      account_id: accountId,
      note: draft.note,
      lent_on: fromTxn ? fromTxn.date : draft.lent_on,
      remind_at: draft.remind ? draft.remind_at : null,
      from_txn_id: fromTxn?.id ?? null,
    });
    // money back from bank SMS that came in before this reminder was made
    const back = (await applyBankRepayments(db)).filter((x) => x.lendingId === id);
    await syncReminder(db, id);
    setDraft(null);
    setCalc(false);
    const acc = accName(accountId);
    const got = back.reduce((s, x) => s + x.amount, 0);
    toast(
      got > 0
        ? `Saved · ${fmt(got)} already back (bank SMS) · ${fmt(back[back.length - 1].left)} still due`
        : draft.id
          ? 'Reminder updated'
          : fromTxn
            ? 'Saved · the bank SMS entry is now this reminder'
            : acc
              ? `Saved · ${fmt(amount)} taken from ${acc}`
              : 'Saved',
    );
  };

  /** `fromTxn` = the bank-SMS income that is this money back (it moves onto the reminder, not counted again). */
  const confirmReceive = async (checked = false, fromTxn?: Transaction) => {
    if (!receive) return;
    const l = receive.lending;
    const got = evalAmount(receive.amount);
    const due = l.amount - l.returned;
    if (!got || got <= 0) return toast('Enter the amount you got back', 'error');
    if (got > due + 0.005) return toast(`Only ${fmt(due)} is due`, 'error');
    // The credit SMS may already have added this money as income (it did not name the friend): use it, not twice.
    if (!checked) {
      const twin = (await findBackTwins(db, l, got, lendSkipped))[0];
      if (twin) {
        Alert.alert(
          'Already added from SMS?',
          `A bank SMS already added ${fmt(twin.amount)} income${twin.merchant ? ` · ${twin.merchant}` : ''} on ${dayjs(twin.date).format('D MMM, h:mm A')}${twin.account_id ? ` into ${accName(twin.account_id) ?? 'an account'}` : ''}. Is that this money back?`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Add new', onPress: () => confirmReceive(true) },
            { text: 'Use that entry', onPress: () => confirmReceive(true, twin) },
          ],
        );
        return;
      }
    }
    const r = fromTxn
      ? await receiveLendingTxn(db, l.id, fromTxn.amount, fromTxn.account_id, fromTxn.date, { fromTxnId: fromTxn.id })
      : { left: await receiveLending(db, l.id, got, receive.account_id) };
    await syncReminder(db, l.id);
    setReceive(null);
    toast(r.left > 0 ? `Got ${fmt(got)} · ${fmt(r.left)} still due` : `${l.person} paid back in full 🎉`);
  };

  const remove = (l: Lending) =>
    Alert.alert(
      `Delete reminder for ${l.person}?`,
      isPocketLoan(l.id) ? 'This removes the Pocket withdrawal and its repayments. Bank SMS receipts stay as income.' : l.account_id || l.returned
        ? 'Entries you added by hand are removed. Ones from a bank SMS stay in Activity as expense / income, since that money really moved, so your balance still matches the bank.'
        : 'Only this reminder is removed.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await cancelNotification(l.notification_id);
            const { kept, incomeIds } = await deleteLending(db, l.id);
            // its bank-SMS money back is income now: not moved onto another reminder of this person by itself
            if (incomeIds.length) await setSetting(db, 'lendSkipped', [...lendSkipped, ...incomeIds.map((x) => `*:${x}`)].slice(-300));
            setDraft(null);
            toast(kept ? `Reminder deleted · ${kept} bank SMS entr${kept === 1 ? 'y' : 'ies'} kept in Activity` : 'Reminder deleted');
          },
        },
      ],
    );

  const undo = (l: Lending) =>
    Alert.alert('Mark as not paid back?', `${fmt(l.amount)} from ${l.person} becomes due again. Money-back entries you added are removed; ones from a bank SMS stay in the account as income.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Mark due',
        onPress: async () => {
          let kept: string[];
          try {
            kept = await reopenLending(db, l.id);
          } catch (error) {
            return toast((error as Error).message, 'error');
          }
          // those incomes are not this money back: no "Money back?" for them again
          if (kept.length) await setSetting(db, 'lendSkipped', [...lendSkipped, ...kept.flatMap((x) => [`${l.id}:${x}`, `*:${x}`])].slice(-300));
          await syncReminder(db, l.id);
          toast('Due again');
        },
      },
    ]);

  return (
    <Screen>
      <ChipRow>
        <Chip label="I lent" icon="arrow-top-right" selected />
        <Chip label="I borrowed" icon="arrow-bottom-left" onPress={() => router.push('/borrow')} />
        <Chip label="Friends" icon="account-group-outline" onPress={() => router.push('/splits')} />
      </ChipRow>
      <HeroCard>
        <Text style={{ color: 'rgba(255,255,255,0.8)' }}>Money to collect</Text>
        <Text style={{ color: '#fff', fontSize: 28, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
          {fmt(totalDue)}
        </Text>
        <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 12 }}>
          {open.length ? `${groups.length} ${groups.length === 1 ? 'person' : 'people'}${dueNow ? ` · ${dueNow} reminder${dueNow === 1 ? '' : 's'} due` : ''}` : 'Nobody owes you money'}
        </Text>
      </HeroCard>

      <Button
        title="Reminder to someone"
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
      {groups.map((g) => (g.length === 1 ? renderOpen(g[0]) : renderPerson(g)))}

      {done.length ? (
        <Card style={{ gap: 4 }}>
          <Pressable onPress={() => setShowDone(!showDone)} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <T v="h2">Paid back ({done.length})</T>
            <Icon name={showDone ? 'chevron-up' : 'chevron-down'} color={t.textMuted} />
          </Pressable>
          {showDone
            ? done.map((l) => (
                <View key={l.id} style={{ gap: 4, paddingVertical: 6 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <Pressable onPress={() => toggleTimeline(l.id)} style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10 }} accessibilityLabel={`Timeline of ${l.person}`}>
                      <IconCircle icon="check-circle" color={t.income} size={34} />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <T v="label" numberOfLines={1}>
                          {l.person} · {fmt(l.amount)}
                        </T>
                        <T v="tiny">Paid back {dayjs(l.settled_at!).format('D MMM YYYY')} · Timeline</T>
                      </View>
                      <Icon name={shown.includes(l.id) ? 'chevron-up' : 'chevron-down'} size={18} color={t.textMuted} />
                    </Pressable>
                    <Button title="Undo" small variant="secondary" onPress={() => undo(l)} />
                    <Pressable onPress={() => l.split_id ? router.push('/splits') : remove(l)} hitSlop={8} accessibilityLabel={l.split_id ? 'View split' : `Delete ${l.person}`}>
                      <Icon name={l.split_id ? 'account-group-outline' : 'delete-outline'} color={t.textMuted} />
                    </Pressable>
                  </View>
                  {shown.includes(l.id) ? <Timeline l={l} rows={data.rows} accName={accName} fmt={fmt} t={t} onNotThis={(r) => unlink(l, r)} /> : null}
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
            <SmsNamesButton person={draft.person} />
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
            {isPocketLoan(draft.id) ? <T v="label">Pocket savings</T> : bankOut ? (
              <T v="tiny" color={t.textMuted}>
                {fmt(bankOut.amount)} left {accName(bankOut.account_id) ?? 'the account'} as its bank SMS says, so that stays. Changing the amount here only changes what is to collect.
              </T>
            ) : (
              <>
                <ChipRow>
                  {data.accounts.map((a) => (
                    <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={draftAccount === a.id} onPress={() => setDraft({ ...draft, account_id: a.id })} />
                  ))}
                  <Chip label="Just a note" icon="note-text-outline" selected={!draftAccount} onPress={() => setDraft({ ...draft, account_id: null })} />
                </ChipRow>
                <T v="tiny">{draftAccount ? `${accName(draftAccount) ?? 'The account'} balance goes down now and back up when you get it back.` : 'Balances are not changed (e.g. you lent it before using this app).'}</T>
              </>
            )}
            <DateTimeField label="Given on" value={draft.lent_on} onChange={(ms) => setDraft({ ...draft, lent_on: ms })} showTime={false} />
            <LendRemindFields remind={draft.remind} remindAt={draft.remind_at} onChange={(remind, remind_at) => setDraft({ ...draft, remind, remind_at })} />
            <Input label="Note" icon="note-text-outline" value={draft.note} onChangeText={(v) => setDraft({ ...draft, note: v })} placeholder="e.g. For his bike repair, return by Pongal" multiline />
            <Button title="Save" icon="check" variant="gradient" onPress={() => save().catch(e => toast(e.message, 'error'))} />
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

      {/* Got money from one person for all their reminders */}
      <Sheet visible={!!lump} onClose={() => setLump(null)} title={lump ? `Got money from ${lump.person}` : undefined}>
        {lump ? (
          <>
            <T v="small">{lump.person} owes {fmt(lump.due)} on {lump.count} reminders. It clears the oldest first.</T>
            <Input label="Amount got back" icon="cash" value={lump.amount} onChangeText={(v) => setLump({ ...lump, amount: v })} keyboardType="numbers-and-punctuation" />
            <ChipRow>
              <Chip label="Full amount" icon="check-all" selected={evalAmount(lump.amount) === lump.due} onPress={() => setLump({ ...lump, amount: String(lump.due) })} />
            </ChipRow>
            <T v="small">Into</T>
            <ChipRow>
              {data.accounts.map((a) => (
                <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={lump.account_id === a.id} onPress={() => setLump({ ...lump, account_id: a.id })} />
              ))}
            </ChipRow>
            <T v="tiny">Paid into their card instead? Pick that card.</T>
            <Button title="Save" icon="check" variant="gradient" onPress={saveLump} />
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
              <Chip label={isPocketLoan(receive.lending.id) ? 'Pocket savings' : 'Not into an account'} icon="note-text-outline" selected={!receive.account_id} onPress={() => setReceive({ ...receive, account_id: null })} />
            </ChipRow>
            {!receive.account_id && receive.lending.account_id ? (
              <T v="tiny" color={t.warning}>
                The money left {accName(receive.lending.account_id) ?? 'an account'}; pick an account so your balance comes back up.
              </T>
            ) : null}
            <Button title="Save" icon="check" variant="gradient" onPress={() => confirmReceive()} />
          </>
        ) : null}
      </Sheet>
    </Screen>
  );

  /** One person with several reminders (e.g. every spend on the card given to them): total, then the list on tap. */
  function renderPerson(g: Lending[]) {
    const person = g[0].person.trim();
    const key = person.toLowerCase();
    const due = Math.round(g.reduce((n, l) => n + Math.round((l.amount - l.returned) * 100), 0)) / 100;
    const oldest = Math.min(...g.map((l) => l.lent_on));
    const late = g.filter((l) => l.remind_at != null && l.remind_at <= now).length;
    const opened = openPeople.includes(key);
    return (
      <View key={'p:' + key} style={{ gap: 8 }}>
        <Card style={{ gap: 10 }}>
          <Pressable onPress={() => setOpenPeople(opened ? openPeople.filter((x) => x !== key) : [...openPeople, key])} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }} accessibilityLabel={`${person}: ${g.length} reminders`}>
            <IconCircle icon="account-cash-outline" color={t.primary} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T v="label" numberOfLines={1}>{person}</T>
              <T v="tiny" numberOfLines={1}>
                {g.length} reminders since {dayjs(oldest).format('D MMM')}{late ? ` · ${late} due` : ''}
              </T>
            </View>
            <T v="label">{fmt(due)}</T>
            <Icon name={opened ? 'chevron-up' : 'chevron-down'} size={18} color={t.textMuted} />
          </Pressable>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button
              title="Got money"
              icon="hand-coin"
              small
              style={{ flex: 1 }}
              onPress={() => setLump({ person, due, count: g.length, amount: String(due), account_id: data.accounts.find((a) => a.type !== 'card')?.id ?? null })}
            />
            <Button title={opened ? 'Hide list' : `See all ${g.length}`} small variant="secondary" style={{ flex: 1 }} onPress={() => setOpenPeople(opened ? openPeople.filter((x) => x !== key) : [...openPeople, key])} />
          </View>
        </Card>
        {opened ? g.map((l) => renderOpen(l)) : null}
      </View>
    );
  }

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
              {isPocketLoan(l.id) ? ' · from Pocket' : l.account_id ? ` · from ${accName(l.account_id) ?? 'account'}` : ''}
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
        {l.returned ? (
          <View style={{ gap: 4 }}>
            <View style={{ height: 6, borderRadius: 3, backgroundColor: t.cardAlt, overflow: 'hidden' }}>
              <View style={{ width: `${Math.min(100, (l.returned / l.amount) * 100)}%`, height: 6, borderRadius: 3, backgroundColor: t.income }} />
            </View>
            <T v="tiny">
              Got back {fmt(l.returned)} of {fmt(l.amount)} · {fmt(due)} still due
            </T>
          </View>
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Icon name={l.remind_at ? 'bell-ring-outline' : 'bell-off-outline'} size={14} color={late ? t.danger : t.textMuted} />
          <T v="tiny" color={late ? t.danger : undefined} style={{ flex: 1 }}>
            {l.remind_at ? `${late ? 'Reminder was' : 'Remind'} ${dayjs(l.remind_at).format('ddd, D MMM · h:mm A')}` : 'No reminder'}
          </T>
          <Pressable onPress={() => toggleTimeline(l.id)} hitSlop={8} style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }} accessibilityLabel={`Timeline of ${l.person}`}>
            <T v="tiny" color={t.primary}>
              Timeline
            </T>
            <Icon name={shown.includes(l.id) ? 'chevron-up' : 'chevron-down'} size={16} color={t.primary} />
          </Pressable>
        </View>
        {shown.includes(l.id) ? <Timeline l={l} rows={data.rows} accName={accName} fmt={fmt} t={t} onNotThis={(r) => unlink(l, r)} /> : null}
        {data.cands
          .filter((c) => c.lending_id === l.id)
          .slice(0, 2)
          .map(({ txn: x }) => (
            <View key={x.id} style={{ gap: 8, padding: 10, borderRadius: 14, backgroundColor: withAlpha(t.income, t.dark ? 0.16 : 0.1) }}>
              <T v="small">
                Money back? {fmt(x.amount)} came in on {dayjs(x.date).format('D MMM, h:mm A')}
                {x.account_id ? ` to ${accName(x.account_id) ?? 'an account'}` : ''} and was added as income.
              </T>
              <ChipRow>
                <Chip label={`Yes, from ${l.person}`} icon="link-variant" onPress={() => linkBack(l, x)} />
                <Chip label="Not this" icon="close" onPress={() => notThis(l, x)} />
              </ChipRow>
            </View>
          ))}
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button title="Got it back" icon="hand-coin" small style={{ flex: 1 }} onPress={() => setReceive({ lending: l, amount: String(due), account_id: isPocketLoan(l.id) ? null : l.account_id ?? data.accounts[0]?.id ?? null })} />
          <Button title={l.split_id ? 'Split' : 'Edit'} icon={l.split_id ? 'account-group-outline' : 'pencil-outline'} small variant="secondary" style={{ flex: 1 }} onPress={() => edit(l)} />
        </View>
      </Card>
    );
  }
}

type TimelineProps = {
  l: Lending;
  rows: Transaction[];
  accName: (id: string | null) => string | undefined;
  fmt: (n: number) => string;
  t: Theme;
  /** A money back that is not from this person: off the reminder. */
  onNotThis: (r: Transaction) => void;
};

/** What happened to one money reminder: given, each money back (bank SMS or by hand), what is still due. */
function Timeline({ l, rows, accName, fmt, t, onNotThis }: TimelineProps) {
  const mine = rows.filter((r) => r.lending_id === l.id);
  // Account references can be detached. The original leg has a stable ID.
  const out = mine.find((r) => r.id === 'lend-' + l.id);
  const backs = mine.filter((r) => r !== out);
  const noAccount = Math.round((l.returned - backs.reduce((s, r) => s + r.amount, 0)) * 100) / 100;
  const when = (ms: number) => dayjs(ms).format('D MMM YYYY, h:mm A');
  const items: { key: string; icon: string; color: string; title: string; sub: string; row?: Transaction }[] = [
    {
      key: 'out',
      icon: 'arrow-top-right',
      color: t.expense,
      title: `Gave ${fmt(l.amount)}`,
      sub: `${when(out?.date ?? l.lent_on)} · ${isPocketLoan(l.id) ? 'from Pocket' : l.account_id ? `from ${accName(l.account_id) ?? 'an account'}` : 'just a note'}${out?.sms_hash ? ' · bank SMS' : ''}`,
    },
    ...backs.map((r) => ({
      key: r.id,
      icon: 'arrow-bottom-left',
      color: t.income,
      title: `Got back ${fmt(r.amount)}`,
      sub: `${when(r.date)} · into ${accName(r.to_account_id) ?? 'an account'}${r.sms_hash ? ' · bank SMS' : ''}`,
      row: r,
    })),
    ...(noAccount > 0.005 ? [{ key: 'na', icon: 'arrow-bottom-left', color: t.income, title: `Got back ${fmt(noAccount)}`, sub: isPocketLoan(l.id) ? 'Returned to Pocket' : 'Not added to an account' }] : []),
    l.settled_at
      ? { key: 'end', icon: 'check-circle', color: t.income, title: 'Paid back in full', sub: when(l.settled_at) }
      : {
          key: 'end',
          icon: 'timer-sand',
          color: t.warning,
          title: `${fmt(l.amount - l.returned)} still due`,
          sub: l.remind_at ? `Reminder ${dayjs(l.remind_at).format('ddd, D MMM · h:mm A')}` : 'No reminder set',
        },
  ];
  return (
    <View style={{ paddingLeft: 4, paddingTop: 2 }}>
      {items.map((it, i) => (
        <View key={it.key} style={{ flexDirection: 'row', gap: 10 }}>
          <View style={{ alignItems: 'center', width: 26 }}>
            <View style={{ width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center', backgroundColor: withAlpha(it.color, t.dark ? 0.24 : 0.14) }}>
              <Icon name={it.icon} size={15} color={it.color} />
            </View>
            {i < items.length - 1 ? <View style={{ width: 2, flex: 1, minHeight: 10, backgroundColor: t.glassBorder }} /> : null}
          </View>
          <View style={{ flex: 1, minWidth: 0, paddingBottom: i < items.length - 1 ? 10 : 0 }}>
            <T v="label">{it.title}</T>
            <T v="tiny">{it.sub}</T>
          </View>
          {it.row ? (
            <Pressable onPress={() => onNotThis(it.row!)} hitSlop={8} style={{ paddingTop: 2 }} accessibilityLabel={`Not money back from ${l.person}`}>
              <T v="tiny" color={t.primary}>
                Not this
              </T>
            </Pressable>
          ) : null}
        </View>
      ))}
    </View>
  );
}
