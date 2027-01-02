import React, { useRef, useState } from 'react';
import { Alert, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listCategories } from '@/db/repo';
import type { PaymentMode } from '@/db/types';
import { checkBudgetAlerts } from '@/lib/notify';
import { paymentForAccount, paymentModesFor } from '@/lib/format';
import { recordSalaryExpense, changeSalaryPart, planSalary, salaries, salaryParts, salaryPayments, type SalaryPart } from '@/db/salary';
import { Button, Card, Chip, ChipRow, Input, Row, Screen, Sheet, T, toast } from '@/components/ui';
import { CategoryGrid, useMoney } from '@/components/finance';
import { parseLimit } from '@/lib/creditCard';
import { useTheme } from '@/theme';

type Draft = { id?: string; label: string; amount: string };
const date = (time: number) => dayjs(time).format('D MMM YYYY · h:mm A');

export default function SalarySplit() {
  const { income } = useLocalSearchParams<{ income?: string }>();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const theme = useTheme();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<SalaryPart | null>(null);
  const [recording, setRecording] = useState(false);
  const [category, setCategory] = useState<string | null>(null);
  const [mode, setMode] = useState<PaymentMode | null>(null);
  const { data: categories } = useDbQuery(db => recording ? listCategories(db, 'expense') : Promise.resolve([]), [recording], []);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(12);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const { data, loading } = useDbQuery(async db => {
    const rows = await salaries(db);
    const salary = rows.find(x => x.id === income);
    const parts = salary ? await salaryParts(db, salary.id) : [];
    return { rows, salary, parts };
  }, [income], null);
  const { data: matches } = useDbQuery(async db => selected
    ? { id: selected.id, rows: await salaryPayments(db, selected.id) } : null, [selected?.id], null);

  const run = async (work: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await work();
      setDraft(null);
      setSelected(null);
      setRecording(false);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  if (!data) return <Screen><T>{loading ? 'Loading income…' : 'Could not load income.'}</T></Screen>;
  const { rows, salary, parts } = data;
  if (!salary) {
    const filtered = rows.filter(r => [r.title, r.account, date(r.date), String(r.amount)].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
    return <Screen>
      <T v="h2">Choose a salary deposit</T>
      <T v="small">Use the income already recorded by SMS or entered by you. Planning never changes your balance.</T>
      <Input placeholder="Search by name, account or amount" value={search} onChangeText={v => { setSearch(v); setLimit(12); }} />
      {filtered.slice(0, limit).map(r => (
        <Row key={r.id} icon="wallet-outline" title={r.title + ' · ' + fmt(r.amount)}
          subtitle={r.account + ' · ' + date(r.date) + (r.planned ? ' · ' + fmt(r.completed / 100) + ' done' : '')}
          onPress={() => router.push({ pathname: '/salary', params: { income: r.id } })} />
      ))}
      {!filtered.length && <T v="small">No matching income.</T>}
      {filtered.length > limit && <Button variant="secondary" title="Show more" onPress={() => setLimit(limit + 12)} />}
      <Button title="Record missing income" icon="plus" variant="secondary" onPress={() => router.push({pathname:'/transaction/new',params:{type:'income'}})} />
    </Screen>;
  }
  const left = Math.round(salary.amount * 100) - salary.planned;
  const paid = parts.reduce((n,p) => n + (p.payment_id ? p.paise : 0), 0);
  const done = parts.filter(x => x.payment_id || x.reserved).length;
  const payments = selected && matches?.id === selected.id ? matches.rows : null;
  return <Screen>
    <Card style={{ gap: 10 }}>
      <T v="small">{salary.title} · {salary.account} · {date(salary.date)}</T>
      <T v="h2">{fmt(salary.amount)}</T>
      <View style={{ height: 8, borderRadius: 4, backgroundColor: theme.cardAlt }}>
        <View style={{ height: 8, borderRadius: 4, width: `${Math.min(100, salary.completed / salary.amount)}%`, backgroundColor: theme.primary }} />
      </View>
      <T v="label">{done} of {parts.length} done · {fmt(salary.completed / 100)}</T>
      <T v="small">Paid {fmt(paid / 100)} · Set aside {fmt((salary.completed - paid) / 100)}</T>
      <T v="small">Pending {fmt((salary.planned - salary.completed) / 100)} · Unallocated {fmt(left / 100)}</T>
    </Card>
    {left > 0 && <Button title="Add allocation" icon="plus" variant="gradient" onPress={() => setDraft({label:'',amount:''})} />}
    <T v="small">Link a recorded payment once, or mark money set aside without posting a transaction. This checklist does not move or lock funds.</T>
    {parts.map(part => {
      const status = part.payment_id ? 'Paid · linked' : part.reserved ? 'Set aside' : 'Pending';
      return <Card key={part.id} style={{ gap: 10 }}>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <View style={{flex:1}}><T v="label">{part.label}</T><T v="tiny">{status}</T></View>
          <T v="h2" fit>{fmt(part.paise / 100)}</T>
        </View>
        {part.payment_id || part.reserved ? <>
          {part.payment_id && <T v="tiny">{part.paid_title} · {part.paid_date ? date(part.paid_date) : ''} · Reopening keeps this payment.</T>}
          <Button title="Reopen" small variant="secondary" disabled={busy} onPress={() => run(() => changeSalaryPart(db,part.id,'undo'))} />
        </> : <View style={{ flexDirection:'row', flexWrap:'wrap', gap:8 }}>
          <Button title="Complete" small onPress={() => { setRecording(false); setSelected(part); }} />
          <Button title="Edit" small variant="secondary" onPress={() => setDraft({id:part.id,label:part.label,amount:String(part.paise/100)})} />
          <Button title="Remove" small variant="ghost" onPress={() => Alert.alert('Remove allocation?',part.label,[
            {text:'Cancel',style:'cancel'}, {text:'Remove',style:'destructive',onPress:()=>run(()=>changeSalaryPart(db,part.id,'remove'))},
          ])} />
        </View>}
      </Card>;
    })}
    <Sheet visible={!!draft} title={draft?.id ? 'Edit allocation' : 'New allocation'} onClose={() => setDraft(null)}>
      {draft && <>
        <T v="small">Available to plan {fmt((left + (parts.find(p=>p.id===draft.id)?.paise ?? 0))/100)}</T>
        <Input label="Purpose" placeholder="Loan EMI, rent, savings" value={draft.label} onChangeText={label=>setDraft({...draft,label})} />
        <Input label="Amount" placeholder="Amount to allocate" keyboardType="decimal-pad" value={draft.amount} onChangeText={amount=>setDraft({...draft,amount})} />
        <Button title="Save allocation" loading={busy} onPress={()=>run(()=>planSalary(db,salary.id,draft.label,parseLimit(draft.amount) ?? 0,draft.id))} />
      </>}
    </Sheet>
    <Sheet visible={!!selected} title={selected?.label} onClose={() => setSelected(null)}>
      {selected && <>
        <T v="h2">{fmt(selected.paise / 100)}</T>
        {recording && payments?.length === 0 ? <>
          <T v="label">New expense from {salary.account}</T>
          <T v="small">Record only a payment you already made. For loan repayments and scheduled EMIs, use their own screens first.</T>
          <CategoryGrid categories={categories} value={category} onChange={setCategory} />
          <ChipRow>{paymentModesFor(salary.account_type).map(m =>
            <Chip key={m.key} icon={m.icon} label={m.label} selected={paymentForAccount(salary.account_type,mode) === m.key} onPress={() => setMode(m.key)} />
          )}</ChipRow>
          <Button title="Save expense & complete" loading={busy} disabled={!category} onPress={() => run(async () => {
            if (!category) return;
            await recordSalaryExpense(db, selected, category, paymentForAccount(salary.account_type,mode));
            checkBudgetAlerts(db).catch(() => {});
            toast('Expense recorded and linked');
          })} />
          <Button title="Back" variant="ghost" onPress={() => setRecording(false)} />
        </> : <>
        <T v="small">Choose a matching payment from {salary.account} since payday. Linking will not deduct it again.</T>
        {!payments ? <T>Finding payments…</T> : payments.length ? payments.map(p => (
          <Row key={p.id} icon="link-variant" title={'Link ' + p.title} subtitle={date(p.date) + ' · ' + fmt(p.amount)}
            onPress={()=>run(()=>changeSalaryPart(db,selected.id,'link',p.id))} />
        )) : <T v="small">No unused match. Record the payment in its usual screen first, then return here.</T>}
        {payments?.length === 0 && <Button title="Record a new expense" variant="secondary" onPress={() => {
          setCategory(null);
          setMode(null);
          setRecording(true);
        }} />}
        <Button title="Bills & EMIs" variant="secondary" onPress={()=>{setSelected(null);router.push('/bills');}} />
        <Button title="Borrowed loans" variant="secondary" onPress={()=>{setSelected(null);router.push('/borrow');}} />
        <Button title="Mark set aside" variant="ghost" disabled={busy} onPress={()=>run(()=>changeSalaryPart(db,selected.id,'reserve'))} />
        </>}
      </>}
    </Sheet>
  </Screen>;
}
