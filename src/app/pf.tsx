import React, { useState } from 'react';
import { Alert, Linking, Pressable, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { Text } from '@/components/AppText';
import { useTheme, withAlpha } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { useSettings } from '@/store/settings';
import { listAccounts } from '@/db/repo';
import { deletePF, listPF, savePF, updatePF, type PFEntry, type PFKind } from '@/db/extra';
import type { AccountWithBalance } from '@/db/types';
import { evalAmount } from '@/lib/calc';
import { fyEnd, fyInterest, fyLabel, fyOf, fySummaries, missingInterest, monthlyIn, pfBalance, projectPF, recentMonthly } from '@/lib/pf';
import { Button, Card, Chip, ChipRow, EmptyState, HeroCard, Icon, IconCircle, Input, Screen, SectionTitle, Sheet, T, toast } from '@/components/ui';
import { SpendBars } from '@/components/charts';
import { DateTimeField, useMoney } from '@/components/finance';

// clock for a new entry's date and "this year" (read in handlers / the query, not during a pure calculation)
const nowMs = () => Date.now();
const PASSBOOK = 'https://passbook.epfindia.gov.in/';

const KINDS: { key: PFKind; label: string; icon: string; color: string; hint: string }[] = [
  { key: 'opening', label: 'Opening balance', icon: 'bank-outline', color: '#2563EB', hint: 'Your PF balance when you start tracking (from the passbook).' },
  { key: 'employee', label: 'My contribution', icon: 'account-arrow-right-outline', color: '#16A34A', hint: 'Usually cut from salary. Pick an account only if you paid it from one (VPF).' },
  { key: 'employer', label: 'Employer', icon: 'office-building-outline', color: '#0EA5E9', hint: 'The company’s share, as on the passbook.' },
  { key: 'interest', label: 'Interest', icon: 'percent-outline', color: '#9333EA', hint: 'Yearly interest credited to PF.' },
  { key: 'withdrawal', label: 'Withdrawal', icon: 'cash-fast', color: '#DC2626', hint: 'Money taken out of PF. Pick the account it came into.' },
];
const kindOf = (k: PFKind) => KINDS.find((x) => x.key === k)!;
const FILTERS: { key: PFKind | 'all'; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'employee', label: 'Mine' },
  { key: 'employer', label: 'Employer' },
  { key: 'interest', label: 'Interest' },
  { key: 'withdrawal', label: 'Withdrawals' },
];

type Draft = { id?: string; kind: PFKind; amount: string; date: number; account: string | null; note: string; fromSms?: boolean };
type Plan = { birthYear: string; retireAge: string; hike: string; rate: string; uan: string };

/**
 * Provident fund: opening balance, my and employer contributions, interest and withdrawals, by financial year
 * (April–March). EPF-style interest estimate for this year, finished years whose interest is not added yet, money put
 * in month by month, and what PF may be at retirement. Its balance is kept apart from the bank balance; only a
 * withdrawal (into an account) or a contribution paid from an account moves money.
 */
export default function PF() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const s = useSettings();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<PFKind | 'all'>('all');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [showPlan, setShowPlan] = useState(false);
  const { data } = useDbQuery(
    async (db) => {
      const [rows, accs] = await Promise.all([listPF(db), listAccounts(db)]);
      const smsIds = new Set((await db.getAllAsync<{ id: string }>("SELECT id FROM transactions WHERE id LIKE 'pf-%' AND sms_hash IS NOT NULL")).map((x) => x.id));
      return { rows, accs: accs.filter((a) => a.type !== 'card'), smsIds, now: nowMs() };
    },
    [],
    { rows: [] as PFEntry[], accs: [] as AccountWithBalance[], smsIds: new Set<string>(), now: 0 },
  );
  const { rows, now } = data;
  const rate = s.pfRate || 8.25;
  const sum = (k: PFKind) => rows.filter((r) => r.kind === k).reduce((n, r) => n + Math.round(r.amount * 100), 0) / 100;
  const balance = pfBalance(rows);
  const putIn = sum('employee') + sum('employer') + sum('opening');
  const hasOpening = rows.some((r) => r.kind === 'opening');
  const accName = (id: string | null) => (id ? data.accs.find((a) => a.id === id)?.name : null);
  const movesMoney = (k: PFKind) => k === 'employee' || k === 'withdrawal';
  const thisFy = fyOf(now || 0);
  const years = fySummaries(rows);
  const current = years.find((y) => y.fy === thisFy);
  const estimate = rows.length && now ? fyInterest(rows, thisFy, rate) : 0;
  const missing = now ? missingInterest(rows, rate, now) : [];
  const months = now ? monthlyIn(rows, now, 12) : [];
  const avgMonthly = now ? recentMonthly(rows, now) : 0;

  // retirement projection from the saved plan (or the defaults)
  const birthYear = s.pfBirthYear || 0;
  const age = birthYear && now ? dayjs(now).year() - birthYear : 0;
  const left = birthYear ? Math.max(0, (s.pfRetireAge - age) * 12) : 0;
  const projection = birthYear && left ? projectPF({ balance, monthly: avgMonthly, rate, hike: s.pfHike, months: left, startYear: dayjs(now).year() }) : null;

  const save = async () => {
    if (!draft) return;
    const amount = evalAmount(draft.amount) ?? 0;
    if (!(amount > 0)) return toast('Enter the amount', 'error');
    setBusy(true);
    try {
      if (draft.id) await updatePF(db, draft.id, { amount, date: draft.date, note: draft.note });
      else await savePF(db, { kind: draft.kind, amount, date: draft.date, account_id: movesMoney(draft.kind) ? draft.account : null, note: draft.note });
      toast(`${kindOf(draft.kind).label} ${fmt(amount)} ${draft.id ? 'updated' : 'saved'}`);
      setDraft(null);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const remove = (r: PFEntry) =>
    Alert.alert('Delete this PF entry?', `${kindOf(r.kind).label} · ${fmt(r.amount)} on ${dayjs(r.date).format('D MMM YYYY')}${r.account_id ? '. Its account movement is removed too (a bank SMS one stays as a plain entry).' : ''}`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          setDraft(null);
          deletePF(db, r.id).then(() => toast('Deleted'), (e: Error) => toast(e.message, 'error'));
        },
      },
    ]);

  const addInterest = (fy: number, amount: number) =>
    savePF(db, { kind: 'interest', amount, date: Math.min(fyEnd(fy), nowMs()), account_id: null, note: `${fyLabel(fy)} interest @ ${rate}%` }).then(
      () => toast(`${fyLabel(fy)} interest ${fmt(amount)} added`),
      (e: Error) => toast(e.message, 'error'),
    );

  const openPlan = () => {
    setPlan({ birthYear: s.pfBirthYear ? String(s.pfBirthYear) : '', retireAge: String(s.pfRetireAge), hike: String(s.pfHike), rate: String(rate), uan: s.pfUan });
    setShowPlan(true);
  };
  const savePlan = async () => {
    if (!plan) return;
    const by = Number(plan.birthYear || 0);
    const ra = Number(plan.retireAge);
    const hk = Number(plan.hike);
    const rt = Number(plan.rate);
    const year = dayjs(nowMs()).year();
    if (plan.birthYear && (!Number.isInteger(by) || by < year - 80 || by > year - 14)) return toast('Enter your birth year, e.g. 1995', 'error');
    if (!Number.isInteger(ra) || ra < 40 || ra > 75) return toast('Retirement age: 40 to 75', 'error');
    if (!(hk >= 0 && hk <= 30)) return toast('Yearly hike: 0 to 30 %', 'error');
    if (!(rt > 0 && rt <= 15)) return toast('Interest rate: up to 15 %', 'error');
    if (plan.uan && !/^\d{12}$/.test(plan.uan.trim())) return toast('UAN has 12 digits', 'error');
    await s.set(db, 'pfBirthYear', by);
    await s.set(db, 'pfRetireAge', ra);
    await s.set(db, 'pfHike', hk);
    await s.set(db, 'pfRate', rt);
    await s.set(db, 'pfUan', plan.uan.trim());
    setShowPlan(false);
    toast('PF settings saved');
  };

  const shown = filter === 'all' ? rows : rows.filter((r) => r.kind === filter);

  return (
    <Screen>
      <HeroCard>
        <Text style={{ color: 'rgba(255,255,255,0.8)' }}>PF balance</Text>
        <Text style={{ color: '#fff', fontSize: 30, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
          {fmt(balance)}
        </Text>
        <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 12 }}>
          {s.pfUan ? `UAN ${s.pfUan} · ` : ''}Kept apart · not in your bank balance
        </Text>
      </HeroCard>

      <Card style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
        {[
          ['My contribution', sum('employee')],
          ['Employer', sum('employer')],
          ['Interest earned', sum('interest')],
          ['Withdrawn', sum('withdrawal')],
          ['Put in (with opening)', putIn],
          ['Interest share', balance > 0 ? `${Math.round((sum('interest') / balance) * 1000) / 10}%` : '—'],
        ].map(([label, value]) => (
          <View key={label as string} style={{ width: '50%', paddingVertical: 4 }}>
            <T v="tiny">{label as string}</T>
            <T v="label">{typeof value === 'number' ? fmt(value) : value}</T>
          </View>
        ))}
      </Card>

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Add PF entry" icon="plus" variant="gradient" style={{ flex: 1 }} onPress={() => setDraft({ kind: hasOpening ? 'employee' : 'opening', amount: '', date: nowMs(), account: null, note: '' })} />
        <Button title="" icon="cog-outline" variant="secondary" onPress={openPlan} />
        <Button title="" icon="open-in-new" variant="secondary" onPress={() => Linking.openURL(PASSBOOK).catch(() => toast('Could not open the EPFO passbook', 'error'))} />
      </View>

      {missing.map((m) => (
        <Card key={m.fy} style={{ gap: 8, borderWidth: 1, borderColor: withAlpha(t.warning, 0.5) }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <IconCircle icon="percent-outline" color="#9333EA" size={36} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T v="label">{m.label} interest not added</T>
              <T v="tiny">About {fmt(m.estimate)} at {rate}% (on each month’s balance). Check the passbook for the exact amount.</T>
            </View>
          </View>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button title={`Add ${fmt(m.estimate)}`} small style={{ flex: 1 }} onPress={() => addInterest(m.fy, m.estimate)} />
            <Button title="Other amount" small variant="secondary" style={{ flex: 1 }} onPress={() => setDraft({ kind: 'interest', amount: String(m.estimate), date: Math.min(fyEnd(m.fy), nowMs()), account: null, note: `${m.label} interest` })} />
          </View>
        </Card>
      ))}

      {rows.length ? (
        <Card style={{ gap: 6 }}>
          <SectionTitle title={`${fyLabel(thisFy)} so far`} />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
            {[
              ['Put in', (current?.employee ?? 0) + (current?.employer ?? 0)],
              ['Taken out', current?.withdrawal ?? 0],
              [`Interest estimate @ ${rate}%`, estimate],
              ['Expected at 31 Mar', balance + estimate],
            ].map(([label, value]) => (
              <View key={label as string} style={{ width: '50%', paddingVertical: 4 }}>
                <T v="tiny">{label as string}</T>
                <T v="label">{fmt(value as number)}</T>
              </View>
            ))}
          </View>
          <T v="tiny">EPF interest is on each month’s closing balance, credited once after the year ends. Months still to come use today’s balance.</T>
        </Card>
      ) : null}

      {months.some((m) => m.value > 0) ? (
        <Card style={{ gap: 8 }}>
          <SectionTitle title="Put in · last 12 months" />
          <SpendBars data={months.map((m) => ({ label: m.label, value: m.value }))} color="#16A34A" height={140} />
          <T v="tiny">Mine + employer each month · recent average {fmt(avgMonthly)} / month</T>
        </Card>
      ) : null}

      {rows.length ? (
        <Card style={{ gap: 8 }}>
          <SectionTitle title="At retirement" action={birthYear ? 'Change' : 'Set up'} onAction={openPlan} />
          {projection ? (
            <>
              <T v="h2">{fmt(projection.corpus)}</T>
              <T v="small">
                At {s.pfRetireAge} in {dayjs(now).year() + Math.ceil(projection.months / 12)} · {fmt(avgMonthly)} / month now, +{s.pfHike}% a year, {rate}% interest
              </T>
              <View style={{ flexDirection: 'row' }}>
                <View style={{ flex: 1 }}>
                  <T v="tiny">Still to put in</T>
                  <T v="label">{fmt(projection.contributed)}</T>
                </View>
                <View style={{ flex: 1 }}>
                  <T v="tiny">Interest to come</T>
                  <T v="label">{fmt(projection.interest)}</T>
                </View>
              </View>
              <ChipRow>
                {projection.byYear.filter((_, i, all) => (i + 1) % 5 === 0 || i === all.length - 1).map((y) => (
                  <Chip key={y.year} label={`${y.year} · ${fmt(y.balance)}`} />
                ))}
              </ChipRow>
              <T v="tiny">An estimate: real rates, salary and withdrawals change it.</T>
            </>
          ) : (
            <T v="small" color={t.textMuted}>{birthYear ? 'You are at or past the retirement age set.' : 'Add your birth year to see what PF may be when you retire.'}</T>
          )}
        </Card>
      ) : null}

      {rows.length === 0 ? <EmptyState icon="piggy-bank-outline" title="No PF entries" subtitle="Start with your PF balance from the passbook, then add contributions and interest." /> : (
        <ChipRow>
          {FILTERS.map((f) => (
            <Chip key={f.key} label={f.label} selected={filter === f.key} onPress={() => setFilter(f.key)} />
          ))}
        </ChipRow>
      )}

      {years.map((y) => {
        const list = shown.filter((r) => fyOf(r.date) === y.fy);
        if (!list.length) return null;
        return (
          <Card key={y.fy} style={{ gap: 8 }}>
            <SectionTitle title={y.label} />
            <T v="tiny">
              {[`Opening ${fmt(y.opening + y.openingEntry)}`, `In ${fmt(y.employee + y.employer)}`, y.interest ? `Interest ${fmt(y.interest)}` : null, y.withdrawal ? `Out ${fmt(y.withdrawal)}` : null, `Closing ${fmt(y.closing)}`].filter(Boolean).join(' · ')}
            </T>
            {list.map((r) => {
              const k = kindOf(r.kind);
              return (
                <Pressable
                  key={r.id}
                  accessibilityLabel={`Edit ${k.label}`}
                  onPress={() => setDraft({ id: r.id, kind: r.kind, amount: String(r.amount), date: r.date, account: r.account_id, note: r.note ?? '', fromSms: data.smsIds.has(r.id) })}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}
                >
                  <IconCircle icon={k.icon} color={k.color} size={36} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <T v="label" numberOfLines={1}>
                      {k.label}
                    </T>
                    <T v="tiny" numberOfLines={1}>
                      {[dayjs(r.date).format('D MMM YYYY'), accName(r.account_id) ? (r.kind === 'withdrawal' ? `into ${accName(r.account_id)}` : `from ${accName(r.account_id)}`) : null, data.smsIds.has(r.id) ? 'bank SMS' : null, r.note].filter(Boolean).join(' · ')}
                    </T>
                  </View>
                  <T v="label" color={r.kind === 'withdrawal' ? t.expense : t.income}>
                    {r.kind === 'withdrawal' ? '−' : '+'}
                    {fmt(r.amount)}
                  </T>
                  <Pressable accessibilityLabel="Delete PF entry" hitSlop={8} onPress={() => remove(r)}>
                    <Icon name="delete-outline" size={18} color={t.textMuted} />
                  </Pressable>
                </Pressable>
              );
            })}
          </Card>
        );
      })}

      <Sheet visible={!!draft} onClose={() => setDraft(null)} title={draft?.id ? `Edit ${kindOf(draft.kind).label.toLowerCase()}` : 'PF entry'}>
        {draft ? (
          <>
            {!draft.id ? (
              <ChipRow>
                {KINDS.filter((k) => k.key !== 'opening' || !hasOpening).map((k) => (
                  <Chip key={k.key} label={k.label} icon={k.icon} color={k.color} selected={draft.kind === k.key} onPress={() => setDraft({ ...draft, kind: k.key, account: movesMoney(k.key) ? draft.account : null })} />
                ))}
              </ChipRow>
            ) : null}
            <T v="tiny">{draft.fromSms ? 'From a bank SMS: the amount and date are as the bank sent them; only the note can change.' : kindOf(draft.kind).hint}</T>
            <Input label="Amount" value={draft.amount} editable={!draft.fromSms} onChangeText={(v) => setDraft({ ...draft, amount: v })} keyboardType="decimal-pad" placeholder="e.g. 1800" />
            {!draft.fromSms ? <DateTimeField label="Date" value={draft.date} onChange={(v) => setDraft({ ...draft, date: Math.min(v, nowMs()) })} showTime={false} /> : null}
            {movesMoney(draft.kind) && !draft.id ? (
              <>
                <T v="small">{draft.kind === 'withdrawal' ? 'Came into' : 'Paid from (optional)'}</T>
                <ChipRow>
                  <Chip label={draft.kind === 'withdrawal' ? 'Not into an account' : 'Cut from salary'} selected={!draft.account} onPress={() => setDraft({ ...draft, account: null })} />
                  {data.accs.map((a) => (
                    <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={draft.account === a.id} onPress={() => setDraft({ ...draft, account: a.id })} />
                  ))}
                </ChipRow>
              </>
            ) : null}
            <Input label="Note" value={draft.note} onChangeText={(v) => setDraft({ ...draft, note: v })} placeholder="Optional" />
            <Button title={draft.id ? 'Save changes' : 'Save'} icon="check" variant="gradient" loading={busy} onPress={save} />
            {draft.id ? <Button title="Delete" icon="trash-can-outline" variant="danger" onPress={() => remove(rows.find((r) => r.id === draft.id)!)} /> : null}
          </>
        ) : null}
      </Sheet>

      <Sheet visible={showPlan} onClose={() => setShowPlan(false)} title="PF settings">
        {plan ? (
          <>
            <Input label="UAN (optional)" value={plan.uan} onChangeText={(v) => setPlan({ ...plan, uan: v.replace(/\D/g, '') })} keyboardType="number-pad" maxLength={12} placeholder="12 digits" />
            <Input label="EPF interest rate % a year" value={plan.rate} onChangeText={(v) => setPlan({ ...plan, rate: v })} keyboardType="decimal-pad" />
            <Input label="Birth year" value={plan.birthYear} onChangeText={(v) => setPlan({ ...plan, birthYear: v })} keyboardType="number-pad" maxLength={4} placeholder="e.g. 1995" />
            <Input label="Retirement age" value={plan.retireAge} onChangeText={(v) => setPlan({ ...plan, retireAge: v })} keyboardType="number-pad" maxLength={2} />
            <Input label="Salary hike % a year" value={plan.hike} onChangeText={(v) => setPlan({ ...plan, hike: v })} keyboardType="decimal-pad" />
            <T v="tiny">The projection uses your recent monthly PF ({fmt(avgMonthly)}), this rate and hike. Nothing here changes your entries.</T>
            <Button title="Save" icon="check" variant="gradient" onPress={savePlan} />
          </>
        ) : null}
      </Sheet>
    </Screen>
  );
}
