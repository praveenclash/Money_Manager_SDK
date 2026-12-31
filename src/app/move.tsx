import React, { useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { router, useLocalSearchParams, type Href } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme, withAlpha } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { getTxn, listAccounts, listLendings } from '@/db/repo';
import { listBorrows } from '@/db/extra';
import {
  billsFor,
  lumpPeople,
  moneyBackFromPerson,
  moveToCardPayment,
  moveOptions,
  moveToBill,
  moveToBorrow,
  moveToLent,
  moveToMoneyBack,
  moveToPF,
  moveToPocket,
  moveToRepay,
  moveToSplit,
  undoInfo,
  undoMove,
  undoTitle,
  type MoveTarget,
  type UndoKind,
} from '@/db/move';
import { installmentAmount } from '@/lib/emi';
import { Button, Card, Chip, ChipRow, EmptyState, Icon, IconCircle, Input, Screen, T, toast } from '@/components/ui';
import { useMoney } from '@/components/finance';
import { SmsNamesButton } from '@/components/SmsNames';

const INFO: Record<MoveTarget, { icon: string; color: string; title: string; text: string }> = {
  lent: { icon: 'hand-coin', color: '#0D9488', title: 'Money I lent', text: 'Someone will pay it back. Not counted as spending; shows in Money reminders.' },
  split: { icon: 'account-group-outline', color: '#087F8C', title: 'Split with friends', text: 'You paid for everyone. Only your share is spending; friends’ shares are to collect.' },
  pocket: { icon: 'wallet-giftcard', color: '#9333EA', title: 'Pocket savings', text: 'Pocket money given to you / taken out. Stays in this account’s balance; shows in Pocket savings.' },
  borrow: { icon: 'account-arrow-down-outline', color: '#D97706', title: 'Money I borrowed', text: 'A loan to repay. Not counted as income; shows in Borrowed.' },
  repay: { icon: 'cash-minus', color: '#D97706', title: 'Repaying a loan', text: 'Paying back money you borrowed. Not counted as spending.' },
  moneyBack: { icon: 'cash-refund', color: '#0D9488', title: 'Money paid back to me', text: 'Someone returned money you lent. Not counted as income.' },
  pf: { icon: 'piggy-bank-outline', color: '#0F766E', title: 'Provident fund', text: 'A PF contribution (VPF) or a PF withdrawal. Shows in Provident fund.' },
  bill: { icon: 'calendar-check-outline', color: '#2563EB', title: 'Bill / EMI payment', text: 'This paid a bill or a loan EMI. The bill moves to its next due date.' },
  cardPay: { icon: 'credit-card-check-outline', color: '#4F46E5', title: 'Credit card bill payment', text: 'This paid a credit card bill. The money moves to the card (its spends are already counted), not spending.' },
  emi: { icon: 'calendar-clock', color: '#DB2777', title: 'Convert to card EMI', text: 'The bank turned this card swipe into EMIs. Spending stays once; the card bills it monthly.' },
};

const UNDO_DEST: Record<UndoKind, Href> = { lent: '/lent', split: '/splits', pocket: '/pocket', borrow: '/borrow', repay: '/borrow', moneyBack: '/lent', pf: '/pf', bill: '/bills', cardPay: '/credit-cards', cardEmi: '/credit-cards' };

/**
 * "Move to…": an Activity entry belongs to another feature. Pick where it goes; the entry becomes that feature's
 * entry (bank SMS and bills go with it), so it is never counted twice and the account balance does not change.
 * An entry already in a feature (moved by mistake) can be moved back to a plain income / expense here.
 */
export default function Move() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const { txn } = useLocalSearchParams<{ txn: string }>();
  const [pick, setPick] = useState<MoveTarget | null>(null);
  const [person, setPerson] = useState<string | null>(null);
  const [friends, setFriends] = useState<string[]>(['']);
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const { data } = useDbQuery(
    async (db) => {
      const x = txn ? await getTxn(db, txn) : null;
      if (!x) return null;
      const [accs, loans, reminders, plan] = await Promise.all([
        listAccounts(db, true),
        listBorrows(db),
        listLendings(db),
        db.getFirstAsync<{ id: string }>('SELECT id FROM card_emis WHERE txn_id = ?', [x.id]),
      ]);
      const acc = accs.find((a) => a.id === (x.account_id ?? x.to_account_id)) ?? null;
      const openLoans = loans.filter((l) => l.amount - l.returned >= x.amount - 0.005 && l.date <= x.date);
      const openReminders = reminders.filter((l) => !l.settled_at && l.amount - l.returned >= x.amount - 0.005 && l.lent_on <= x.date + 864e5);
      const bills = await billsFor(db, x);
      const undo = await undoInfo(db, x.id);
      const cards = accs.filter((a) => a.type === 'card' && !a.archived && a.id !== x.account_id);
      const people = x.type === 'income' ? await lumpPeople(db, x) : [];
      return { x, acc, openLoans, openReminders, bills, onEmi: !!plan, undo, cards, people };
    },
    [txn],
    null,
  );

  if (!data) return <Screen>{txn ? null : <EmptyState icon="swap-horizontal" title="Entry not found" subtitle="It may have been deleted." />}</Screen>;
  const { x, acc, openLoans, openReminders, bills, onEmi, undo, cards, people } = data;
  const options = moveOptions(x, acc?.type ?? null, { onEmi, openLoans: openLoans.length, openReminders: openReminders.length, bills: bills.length, cards: cards.length, people: people.length });
  const name = person ?? x.merchant ?? '';
  const income = x.type === 'income' || (x.type === 'transfer' && !x.account_id);

  const go = async () => {
    if (!pick) return;
    if (pick === 'emi') return router.replace({ pathname: '/card-emi', params: { txn: x.id } });
    setBusy(true);
    try {
      let moved = '';
      if (pick === 'lent') moved = 'lend-' + (await moveToLent(db, x.id, { person: name }));
      if (pick === 'pocket') moved = 'pocket-' + (await moveToPocket(db, x.id, { person: name }));
      if (pick === 'borrow') moved = await moveToBorrow(db, x.id, { person: name });
      if (pick === 'pf') moved = await moveToPF(db, x.id);
      if (pick === 'split') moved = await moveToSplit(db, x.id, friends.filter((f) => f.trim()).map((f) => ({ person: f })));
      if (pick === 'repay' || pick === 'moneyBack' || pick === 'bill' || pick === 'cardPay') {
        if (!target) throw new Error(pick === 'repay' ? 'Choose the loan.' : pick === 'bill' ? 'Choose the bill / EMI.' : pick === 'cardPay' ? 'Choose the card.' : 'Choose the reminder.');
        if (pick === 'repay') moved = await moveToRepay(db, x.id, target);
        else if (pick === 'bill') moved = await moveToBill(db, x.id, target);
        else if (pick === 'cardPay') moved = await moveToCardPayment(db, x.id, target);
        // one person's reminders together (a lump sum for many spends)
        else if (target.startsWith('person:')) moved = (await moneyBackFromPerson(db, x.id, target.slice('person:'.length)))[0];
        else moved = await moveToMoneyBack(db, x.id, target);
      }
      toast(`Moved to ${INFO[pick].title}`);
      // stay here on the moved entry: open the feature, or undo straight away if it was a mistake
      setPick(null);
      setTarget(null);
      router.setParams({ txn: moved });
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const back = () => {
    if (!undo) return;
    const plain = undo.back === 'income' ? 'income' : 'expense';
    Alert.alert(
      undo.kind === 'cardEmi' ? 'Undo the card EMI?' : `Take it out of ${undoTitle(undo.kind)}?`,
      undo.kind === 'cardEmi'
        ? 'The purchase is billed in full on the card again; the EMI interest / fee entries go.'
        : `It becomes a normal ${plain} of ${fmt(undo.amount)} on ${acc?.name ?? 'its account'} again${undo.moved ? ', as it was before the move' : ''}. The account balance stays the same.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Undo move',
          style: 'destructive',
          onPress: async () => {
            setBusy(true);
            try {
              const id = await undoMove(db, x.id);
              toast(undo.kind === 'cardEmi' ? 'Card EMI removed' : `Back to a normal ${plain}`);
              router.setParams({ txn: id });
            } catch (e) {
              toast((e as Error).message, 'error');
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );
  };

  const share = Math.floor((x.amount * 100) / (friends.filter((f) => f.trim()).length + 1)) / 100;

  return (
    <Screen>
      <Card style={{ gap: 4 }}>
        <T v="small">{[acc?.name, dayjs(x.date).format('D MMM YYYY, h:mm A')].filter(Boolean).join(' · ')}</T>
        <T v="label" numberOfLines={1}>
          {x.merchant || x.note || (income ? 'Income' : 'Expense')}
        </T>
        <T v="h2" color={income ? t.income : t.expense}>
          {income ? '+' : '−'}
          {fmt(x.amount)}
        </T>
      </Card>

      {undo ? (
        <Card style={{ gap: 10, borderWidth: 1.5, borderColor: withAlpha(t.primary, 0.4) }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <IconCircle icon="information-outline" color={t.primary} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T v="label">In {undoTitle(undo.kind)}</T>
              <T v="tiny">
                {undo.kind === 'cardEmi'
                  ? 'This card purchase is paid in EMIs.'
                  : `Not counted as a normal ${undo.back}. Moved here by mistake? Undo it and it is a normal ${undo.back} again.`}
              </T>
            </View>
          </View>
          {undo.blocked ? <T v="small" color={t.warning}>{undo.blocked}</T> : null}
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button title={undo.kind === 'cardEmi' ? 'Open cards' : 'Open it'} icon="open-in-new" small variant="secondary" style={{ flex: 1 }} onPress={() => router.push(UNDO_DEST[undo.kind])} />
            <Button title="Undo move" icon="undo-variant" small variant="danger" style={{ flex: 1 }} disabled={!!undo.blocked} loading={busy} onPress={back} />
          </View>
        </Card>
      ) : null}

      {!options.length && !undo ? (
        <EmptyState icon="swap-horizontal" title="Can't move this entry" subtitle="Only an income or an expense on an account can go to another feature." />
      ) : options.length ? (
        <T v="small">Where does this money belong? The account balance stays the same.</T>
      ) : null}

      {options.map(({ target: k, ok, why }) => {
        const info = INFO[k];
        const on = pick === k;
        return (
          <Card key={k} style={{ gap: 10, borderWidth: on ? 1.5 : 0, borderColor: info.color, opacity: ok ? 1 : 0.55 }}>
            <Pressable disabled={!ok} onPress={() => { setPick(on ? null : k); setTarget(null); }} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }} accessibilityLabel={info.title}>
              <IconCircle icon={info.icon} color={info.color} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="label">{info.title}</T>
                <T v="tiny">{ok ? info.text : why}</T>
              </View>
              <Icon name={!ok ? 'lock-outline' : on ? 'radiobox-marked' : 'radiobox-blank'} color={on ? info.color : t.textMuted} />
            </Pressable>
            {on ? (
              <View style={{ gap: 10, padding: 10, borderRadius: 14, backgroundColor: withAlpha(info.color, 0.06) }}>
                {k === 'lent' || k === 'pocket' || k === 'borrow' ? (
                  <Input
                    label={k === 'lent' ? 'Given to' : k === 'borrow' ? 'Borrowed from' : x.type === 'income' ? 'Who gave it' : 'What it was for'}
                    value={name}
                    onChangeText={setPerson}
                    placeholder="Name"
                  />
                ) : null}
                {k === 'lent' || k === 'borrow' ? <SmsNamesButton person={name} /> : null}
                {k === 'split' ? (
                  <>
                    {friends.map((f, i) => (
                      <Input key={i} label={`Friend ${i + 1}`} value={f} onChangeText={(v) => setFriends(friends.map((y, j) => (j === i ? v : y)))} placeholder="Name" />
                    ))}
                    <Button title="Add friend" icon="plus" small variant="secondary" onPress={() => setFriends([...friends, ''])} />
                    <T v="tiny">Equal shares: each {fmt(share)} (you too). Change amounts later in Split with friends.</T>
                  </>
                ) : null}
                {k === 'repay' || k === 'moneyBack' || k === 'bill' || k === 'cardPay' ? (
                  <ChipRow>
                    {(k === 'repay'
                      ? openLoans.map((l) => ({ id: l.id, label: `${l.person} · ${fmt(l.amount - l.returned)} left` }))
                      : k === 'bill'
                        ? bills.map((b) => ({ id: b.id, label: `${b.title} · ${fmt(installmentAmount(b))} · due ${dayjs(b.next_date).format('D MMM')}` }))
                        : k === 'cardPay'
                          ? cards.map((c) => ({ id: c.id, label: `${c.name}${c.last4 ? ` ••${c.last4.slice(-4)}` : ''}${c.balance < 0 ? ` · owes ${fmt(-c.balance)}` : ''}` }))
                          : [
                              ...openReminders.map((l) => ({ id: l.id, label: `${l.person} · ${fmt(l.amount - l.returned)} due` })),
                              ...people.map((p) => ({ id: 'person:' + p.person, label: `${p.person} · all ${p.count} · ${fmt(p.due)} due` })),
                            ]
                    ).map((o) => (
                      <Chip key={o.id} label={o.label} selected={target === o.id} onPress={() => setTarget(o.id)} />
                    ))}
                  </ChipRow>
                ) : null}
                {k === 'pf' && x.type === 'income' ? <T v="tiny">A withdrawal needs the PF balance first (Provident fund → Opening balance).</T> : null}
                <Button title={k === 'emi' ? 'Set up the EMI' : `Move to ${info.title}`} icon="check" variant="gradient" loading={busy} onPress={go} />
              </View>
            ) : null}
          </Card>
        );
      })}

      {pick ? <T v="tiny">Moved by mistake? Open the entry again and tap Undo move.</T> : null}
    </Screen>
  );
}

