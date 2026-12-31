import React, { useState } from 'react';
import { Alert, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useDbQuery } from '@/hooks/useDbQuery';
import { findTransferTwins, listAccounts, saveTxn, smsEntriesToTransfer } from '@/db/repo';
import { useTheme, withAlpha } from '@/theme';
import { bumpData } from '@/store/dataVersion';
import { ensureNotificationPermission } from '@/lib/notify';
import { lastClosing, loadCards, parseLimit, saveCardSettings, saveCardEvent, saveOpeningBill, type CardLedger, type CardEvent, type Statement } from '@/lib/creditCard';
import type { AccountType } from '@/db/types';
import { transferMode } from '@/lib/format';
import { CardAmounts } from '@/components/CardSummary';
import { CardEmiPlans } from '@/components/CardEmiPlans';
import { CardUsersSheet } from '@/components/CardUsersSheet';
import { plainCardSpends, setCardUsedBy } from '@/db/cardUsers';
import { personDue, routeCardHistory } from '@/db/move';
import { PaymentCardFace } from '@/components/PaymentCardFace';
import { CardDates, CyclePreview } from '@/components/CyclePreview';
import { DateTimeField, useMoney } from '@/components/finance';
import { Button, Card, Chip, ChipRow, EmptyState, IconCircle, Input, Screen, SectionTitle, Sheet, SwitchRow, T, toast } from '@/components/ui';

const dateText = (date: number) => dayjs(date).format('D MMM YYYY');
// clock for the settings hint (not read during a pure calculation)
const nowMs = () => Date.now();
const number = (value: string) => Number(value.replace(/,/g, '').trim());
const paymentDateAllowed = (date: number) => Number.isFinite(date) && date <= Date.now();

export default function CreditCards() {
  const params = useLocalSearchParams<{ id?: string }>();
  const addCard = () => router.push({ pathname: '/accounts', params: { newCard: '1' } });
  const { data, loading, reload } = useDbQuery(async db => {
    try {
      const [cards, accounts] = await Promise.all([loadCards(db), listAccounts(db)]);
      return { cards, sources: accounts.filter(a => a.type !== 'card') };
    } catch { return null; }
  }, [], null);
  const current = data?.cards.find(c => c.card.id === params.id) ?? data?.cards[0];
  return <Screen>
    <SectionTitle title="Your cards" action="Manage accounts" onAction={() => router.push('/accounts')} />
    {loading && !data && <T v="small">Loading cards…</T>}
    {!loading && !data && <Button title="Retry loading cards" onPress={reload} />}
    {data && !current ? <Card>
      <EmptyState icon="credit-card-outline" title="Add a credit card" subtitle="Set your credit limit, available amount and billing dates. Include the last four digits to match SMS." />
      <Button title="Add credit card" icon="plus" onPress={addCard} />
    </Card> : null}
    {data && current ? <>
      <ChipRow>{data.cards.map(({ card }) =>
        <Chip key={card.id} label={card.used_by ? `${card.name} · ${card.used_by}` : card.name} selected={current.card.id === card.id} onPress={() => router.setParams({ id: card.id })} />
      )}<Chip label="Add card" icon="plus" onPress={addCard} /></ChipRow>
      <Details key={current.card.id} ledger={current} sources={data.sources} />
    </> : null}
  </Screen>;
}

function Details({ ledger: l, sources }: { ledger: CardLedger; sources: { id: string; name: string; type: AccountType }[] }) {
  const db = useSQLiteContext();
  const t = useTheme();
  const { fmt } = useMoney();
  const { card } = l;
  const [users, showUsers] = useState(false);
  const [sheet, show] = useState<'settings' | 'payment' | 'statement' | null>(null);
  const [settings, set] = useState({ day: '', due: '', limit: '', alerts: false, billed: '', usedBy: '' });
  const [amount, setAmount] = useState('');
  const [source, setSource] = useState('');
  const [date, setDate] = useState(0);
  const [minimum, setMinimum] = useState('');
  const [bill, setBill] = useState<Statement>();
  const [busy, setBusy] = useState(false);
  const saving = React.useRef(false);
  const [count, setCount] = useState(6);
  const [tab, setTab] = useState<'Statements' | 'Transactions' | 'Payments'>('Statements');
  // a card given to someone: what they owe you now (their spends less their paybacks)
  const { data: owes } = useDbQuery((db) => (card.used_by ? personDue(db, card.used_by) : Promise.resolve(0)), [card.used_by], 0);
  const openSettings = () => {
    set({ day: String(card.statement_day ?? 7), due: String(card.payment_day ?? 27), limit: String(card.credit_limit ?? ''), alerts: !!card.card_alerts, billed: '', usedBy: card.used_by ?? '' });
    show('settings');
  };
  const pay = (receipt?: CardEvent) => {
    setAmount(String(receipt?.amount ?? (Math.round((l.overdue + l.payable) * 100) / 100 || l.liability || '')));
    setSource('');
    setDate(receipt?.date ?? Date.now());
    show('payment');
  };
  const edit = (s: Statement) => {
    setAmount(String(s.reported?.amount ?? s.totalAtClose));
    setMinimum(String(s.reported?.minimum ?? ''));
    setDate(s.due);
    setBill(s);
    show('statement');
  };
  const run = async (fn: () => Promise<void | false>) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    try { if (await fn() !== false) show(null); }
    catch (error) { toast((error as Error).message, 'error'); }
    finally { saving.current = false; setBusy(false); }
  };
  const save = async () => {
    if (sheet === 'settings') {
      const limitText = card.shared_limit_id ? '' : settings.limit.trim();
      const limit = limitText ? parseLimit(limitText) : 0;
      if (limit == null || (limitText && limit === 0)) throw new Error('Enter a positive credit limit or leave it blank');
      if (settings.alerts && !(await ensureNotificationPermission())) throw new Error('Allow notifications or turn off reminders');
      const billed = settings.billed.trim() ? number(settings.billed) : 0;
      if (settings.billed.trim() && (!Number.isFinite(billed) || billed < 0 || billed > l.liability + 0.005)) throw new Error('Last bill: enter an amount up to what the card owes');
      await saveCardSettings(db, card.id, number(settings.day), number(settings.due), limit, settings.alerts);
      // the latest statement, not paid yet when the card was added: due on the due day, not unbilled
      if (billed > 0) await saveOpeningBill(db, { id: card.id, statement_day: number(settings.day), payment_day: number(settings.due) }, billed);
      const usedBy = settings.usedBy.trim();
      if (usedBy !== (card.used_by ?? '')) {
        await setCardUsedBy(db, card.id, usedBy || null);
        const earlier = usedBy ? await plainCardSpends(db, card.id) : 0;
        // spends from before the card was given may be yours: ask
        if (earlier) {
          Alert.alert(`${usedBy} uses this card`, `New spends on ${card.name} become money ${usedBy} owes you. Move the ${earlier} earlier spend${earlier === 1 ? '' : 's'} too?`, [
            { text: 'Only new ones', style: 'cancel' },
            { text: 'Move earlier too', onPress: () => routeCardHistory(db, card.id).then((n) => toast(`${n} moved to Money reminders`), (e: Error) => toast(e.message, 'error')) },
          ]);
        } else toast(usedBy ? `New spends on ${card.name} become money ${usedBy} owes you` : 'Card spends are yours again');
      }
      return;
    }
    const value = number(amount);
    if (!amount.trim() || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * 100))) throw new Error('Enter a valid amount');
    if (sheet === 'statement' && bill) {
      const min = number(minimum);
      if (!Number.isFinite(min) || min < 0 || min > value) throw new Error('Check minimum due');
      if (date <= bill.close) throw new Error('Choose a date after statement close');
      await saveCardEvent(db, { id: bill.reported?.id ?? 'manual-' + card.id + '-' + bill.close, account_id: card.id,
        kind: 'statement', date: bill.close, due: date, amount: value, minimum: minimum.trim() ? min : null });
      return;
    }
    if (!source || !sources.some(a => a.id === source)) throw new Error('Choose the account you paid from');
    if (value < 0.01 || !paymentDateAllowed(date)) throw new Error('Check payment amount and date');
    await saveTxn(db, { type: 'transfer', amount: value, account_id: source, to_account_id: card.id, date,
      payment_mode: transferMode(sources.find(a => a.id === source)?.type), merchant: 'Credit card payment', note: card.name });
    toast('Payment recorded');
  };
  const submit = async (): Promise<void | false> => {
    if (sheet === 'payment' && l.history.some(r => r.to_account_id === card.id && r.account_id === source && r.amount === number(amount) && Math.abs(r.date - date) <= 2 * 86400000)) {
      Alert.alert('Similar payment found', 'A payment for this amount already exists nearby. Did you make another payment?', [
        { text: 'Cancel' }, { text: 'Record another', onPress: () => run(save) },
      ]);
      return false;
    }
    if (sheet === 'payment' && source && number(amount) > 0) {
      const { out } = await findTransferTwins(db, { amount: number(amount), date, from: source, to: card.id });
      if (out) {
        Alert.alert('Bank debit found', `${fmt(out.amount)} on ${dateText(out.date)} · ${out.merchant ?? 'Bank SMS'}. Is this the same payment?`, [
          { text: 'Cancel' }, { text: 'Record separately', onPress: () => run(save) },
          { text: 'Use bank debit', onPress: () => run(async () => {
            await smsEntriesToTransfer(db, { outId: out.id, from: source, to: card.id, note: 'Credit card payment' });
          }) },
        ]);
        return false;
      }
    }
    await save();
  };
  const adjust = (s: Statement, diff: number) => {
    Alert.alert('Adjust card balance?', `This will ${diff > 0 ? 'increase' : 'decrease'} the debt recorded in Accounts by ${fmt(Math.abs(diff))} on ${dateText(s.close)}. Check for missing purchases or payments first. This adjustment excludes income and expenses.`, [
      { text: 'Cancel' }, { text: 'Adjust balance', onPress: () => run(async () => {
        await saveTxn(db, { type: 'transfer', account_id: diff > 0 ? card.id : null, to_account_id: diff < 0 ? card.id : null,
          amount: Math.abs(diff), date: s.close, merchant: 'Statement adjustment', note: card.name });
      }) },
    ]);
  };
  const limit = l.sharedLimit ?? card.credit_limit;
  const used = l.sharedUsed ?? l.liability;
  const usage = limit ? Math.max(0, used / limit * 100) : 0;
  const shared = !!card.shared_limit_id || l.sharedNames?.length > 1;
  const rows = l.history.filter(r => tab !== 'Payments' || (r.type === 'transfer' && r.to_account_id === card.id && r.account_id));
  return <>
    <PaymentCardFace kind="credit" nickname={card.name} bank={card.bank} digits={card.last4}
      amount={fmt(l.liability)} shared={shared} />
    <View style={{ flexDirection: 'row', gap: 8 }}>
      <Button small variant="secondary" title="Card users" icon="account-multiple-outline" style={{ flex: 1 }} onPress={() => showUsers(true)} />
      <Button small variant="secondary" title="Card settings" icon="tune" style={{ flex: 1 }} onPress={openSettings} />
    </View>
    {card.used_by ? <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: withAlpha(t.primary, 0.08) }}>
      <IconCircle icon="account-arrow-right-outline" color={t.primary} size={36} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T v="label" numberOfLines={1}>{card.used_by} uses this card</T>
        <T v="tiny">{(owes ?? 0) > 0 ? `${card.used_by} owes you ${fmt(owes ?? 0)} · their spends are not your spending` : `Nothing due from ${card.used_by}`}</T>
      </View>
      <Button small variant="secondary" title="Reminders" onPress={() => router.push('/lent')} />
    </Card> : null}
    {users && <CardUsersSheet id={card.id} name={card.name} close={() => showUsers(false)} />}
    <Card style={{ gap: 12 }}>
      {l.advance > 0 ? <T color={t.income}>Advance credit {fmt(l.advance)}</T> : null}
      {limit && l.available != null ? <>
        {shared && <View style={{ gap: 3 }}>
          <T v="label">Shared credit limit</T>
          <T v="small">{l.sharedNames.join(' · ')}</T>
          <T v="tiny">{fmt(used)} used across these cards. Each bill stays separate.</T>
        </View>}
        <View style={{ backgroundColor: t.cardAlt, height: 8, borderRadius: 4, overflow: 'hidden' }}>
          <View style={{ backgroundColor: usage > 100 ? t.danger : card.color, width: `${Math.min(100, usage)}%`, height: 8 }} />
        </View>
        <View style={{ flexDirection: 'row', gap: 12 }}>
          <View style={{ flex: 1 }}><T v="tiny">{l.available < 0 ? 'Over limit' : 'Available limit'}</T>
            <T v="label" fit color={l.available < 0 ? t.danger : t.income}>{fmt(Math.abs(l.available))}</T></View>
          <View style={{ flex: 1 }}><T v="tiny">Total limit · {Math.round(usage)}% used</T>
            <T v="label" fit>{fmt(limit)}</T></View>
        </View>
      </> : <Button small variant="secondary" title="Set credit limit and billing dates" onPress={openSettings} />}
      <CardAmounts cards={[l]} />
      <CardDates start={l.cycleStart} end={l.next} due={l.nextDue} />
      <Button title="Record payment" icon="bank-transfer" variant="gradient" onPress={() => pay()} />
      <Button title="Transfer to bank" icon="bank-transfer-out" variant="secondary" small onPress={() =>
        router.push({ pathname: '/transaction/new', params: { type: 'transfer', fromCard: card.id } })} />
      <Button title="Add card EMI" icon="calendar-clock" variant="secondary" small onPress={() => router.push({ pathname: '/bills', params: { emiCard: card.id } })} />
      <T v="tiny">Swiped and then converted to EMI by the bank? Open that purchase and tap Convert to EMI, so it is counted once.</T>
    </Card>
    <CardEmiPlans cardId={card.id} />
    {l.receipts.map(e => <Card key={e.id} style={{ gap: 8 }}>
      <T v="label">Payment confirmation · {fmt(e.amount)}</T>
      <T v="tiny">{dateText(e.date)} · Check your bank entries before recording this payment.</T>
      <Button title="Choose paying account" small onPress={() => pay(e)} />
      <Button title="Already accounted for" small variant="ghost" onPress={() => run(async () => {
        await db.runAsync('UPDATE card_events SET dismissed=1 WHERE id=?', [e.id]);
        bumpData();
      })} />
    </Card>)}
    <ChipRow>{(['Statements', 'Transactions', 'Payments'] as const).map(k =>
      <Chip key={k} label={k} selected={tab === k} onPress={() => { setTab(k); setCount(6); }} />
    )}</ChipRow>
    {tab === 'Statements' ? <>
      {!l.statements.length ? <T v="small">Your first bill will appear after the cycle closes.</T> : null}
      {l.statements.slice(0, count).map(s => {
        const diff = Math.round(((s.reported?.amount ?? s.totalAtClose) - s.totalAtClose) * 100) / 100;
        return <Card key={s.close} style={{ gap: 8 }}>
          <SectionTitle title={dateText(s.close)} action="Edit statement" onAction={() => edit(s)} />
          <T v="small">New charges {fmt(s.billed)} · Recorded at close {fmt(s.totalAtClose)}</T>
          <T v="label" color={s.remaining ? t.text : t.income}>{s.remaining ? fmt(s.remaining) + ' left · due ' + dateText(s.due)
            : !s.billed && s.totalAtClose > 0 && s.reported?.amount ? 'Balance from earlier statements' : 'Paid'}</T>
          {s.reported?.minimum != null ? <T v="tiny">Statement minimum {fmt(s.reported.minimum)}</T> : null}
          {s.allocations.map(a => <T key={a.id} v="tiny">{dateText(a.date)} · {fmt(a.amount)} applied</T>)}
          {diff ? <>
            <T color={t.warning}>Statement {fmt(s.reported!.amount)} · Difference {fmt(diff)}</T>
            {diff > 0 && <T v="tiny">The statement balance is included in dues. Review missing entries before adjusting your account.</T>}
            <Button title="Review balance adjustment" small variant="secondary" onPress={() => adjust(s, diff)} />
          </> : null}
        </Card>;
      })}
    </> : <>
      {!rows.length ? <T v="small">No entries yet</T> : null}
      {rows.slice(0, count).map(r => <Card key={r.id} onPress={() => router.push({ pathname: '/transaction/[id]', params: { id: r.id } })}>
        <T v="label">{r.bank_destination ? 'Credit card → ' + r.bank_destination : r.merchant || r.note || 'Card transaction'}</T>
        {r.card_user_name ? <T v="small">Used by {r.card_user_name}</T> : null}
        {r.coupon_discount ? <T v="tiny" color={t.income}>{r.coupon_name || 'Coupon'} · saved {fmt(r.coupon_discount)}</T> : null}
        <T v="small">{dateText(r.date)} · {r.type === 'income' || r.to_account_id === card.id ? 'Credit' : 'Debit'} {fmt(r.amount)}</T>
      </Card>)}
    </>}
    {(tab === 'Statements' ? l.statements.length : rows.length) > count ? <Button title="Show more" variant="secondary" onPress={() => setCount(count + 12)} /> : null}
    <Sheet visible={!!sheet} title={sheet === 'settings' ? 'Card settings' : sheet === 'statement' ? 'Statement details' : 'Record payment'} onClose={() => show(null)}>
      {sheet === 'settings' ? <>
        <Input label="Used by (leave blank if it is your card)" icon="account-arrow-right-outline" value={settings.usedBy} onChangeText={usedBy => set({ ...settings, usedBy })} placeholder="e.g. Anna" />
        <T v="tiny">Given to someone else? Their spends on this card become money they owe you (Money reminders), not your spending. The card bill stays yours; their payback clears it.</T>
        {card.shared_limit_id
          ? <T v="small">This card uses a shared limit. Change it on the primary card or unlink this card in Accounts.</T>
          : <Input label={shared ? 'Shared credit limit' : 'Credit limit'} keyboardType="decimal-pad" value={settings.limit} onChangeText={limit => set({ ...settings, limit })} />}
        <Input label="Statement day (1–31)" editable={card.cycle_end == null} keyboardType="number-pad" value={settings.day} onChangeText={day => set({ ...settings, day })} />
        <Input label="Due day (1–31)" keyboardType="number-pad" value={settings.due} onChangeText={due => set({ ...settings, due })} />
        <CyclePreview statement={number(settings.day)} due={number(settings.due)}
          start={card.cycle_end != null ? l.cycleStart : undefined} end={card.cycle_end != null ? l.next : undefined} />
        <T v="tiny">{card.cycle_end != null ? 'The first cycle sets the statement day. Edit the exact dates in Accounts.' : 'The next cycle begins after closing. Short months use the last day.'} Changing dates recalculates past cycles.</T>
        <Button title="Edit cycle dates & sharing" variant="secondary" small disabled={busy}
          onPress={() => { show(null); router.push({ pathname: '/accounts', params: { editCard: card.id } }); }} />
        <Input label="Last bill not paid yet (optional)" keyboardType="decimal-pad" value={settings.billed} onChangeText={billed => set({ ...settings, billed })} placeholder="e.g. 25000" />
        <T v="tiny">{`The amount on your ${dateText(lastClosing(nowMs(), number(settings.day) || 7))} statement that is still to pay (part of what the card owes). It becomes due on the due day, so reminders come on time. A statement SMS from the bank does this by itself.`}</T>
        <SwitchRow title="Payment reminders" icon="bell-outline" subtitle="7, 3 and 1 day before, due day and one day overdue at 10 AM" value={settings.alerts} onChange={alerts => set({ ...settings, alerts })} />
      </> : sheet ? <>
        {sheet === 'payment' ? <>
          <T v="small">Paid from</T>
          <ChipRow>{sources.map(a => <Chip key={a.id} label={a.name} selected={source === a.id} onPress={() => setSource(a.id)} />)}</ChipRow>
          <T v="tiny">Records a transfer only. Oldest bills are cleared first, then unbilled charges.</T>
        </> : <Input label="Minimum due" value={minimum} onChangeText={setMinimum} keyboardType="decimal-pad" />}
        <Input label={sheet === 'payment' ? 'Amount paid' : 'Bank statement total including prior dues'} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
        <DateTimeField label={sheet === 'payment' ? 'Paid on' : 'Due date'} value={date} onChange={setDate} showTime={sheet === 'payment'} />
      </> : null}
      <Button loading={busy} title="Save" onPress={() => run(submit)} />
    </Sheet>
  </>;
}
