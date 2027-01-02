import React, { useState } from 'react';
import { View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { getTxn, listAccounts } from '@/db/repo';
import { closingAt, parseLimit } from '@/lib/creditCard';
import { convertToEmi, GST_RATE, planRows } from '@/lib/cardEmi';
import { Button, Card, Chip, ChipRow, EmptyState, Input, Screen, SectionTitle, SwitchRow, T, toast } from '@/components/ui';
import { DateTimeField, useMoney } from '@/components/finance';

const TENURES = [3, 6, 9, 12, 18, 24];
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Convert a credit card purchase to EMI, as the bank did it. The purchase stays one expense (spending counted once);
 * the card bills its principal month by month, and interest + GST and the processing fee are added as card charges.
 */
export default function CardEmi() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const now = useNow();
  const { txn } = useLocalSearchParams<{ txn: string }>();
  const { data } = useDbQuery(
    async (db) => {
      const buy = txn ? await getTxn(db, txn) : null;
      const card = buy ? ((await listAccounts(db, true)).find((a) => a.id === buy.account_id) ?? null) : null;
      return { buy, card };
    },
    [txn],
    null,
  );
  const [months, setMonths] = useState(6);
  const [rate, setRate] = useState('15');
  const [fee, setFee] = useState('0');
  const [gst, setGst] = useState(true);
  const [firstDue, setFirstDue] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  if (!data) return <Screen>{null}</Screen>;
  const { buy, card } = data;
  const lent = buy?.type === 'transfer' && buy.lending_id && buy.id === 'lend-' + buy.lending_id && !buy.to_account_id;
  if (!buy || (buy.type !== 'expense' && !lent) || card?.type !== 'card') {
    return (
      <Screen>
        <EmptyState icon="credit-card-off-outline" title="Not a card purchase" subtitle="Open a purchase made on a credit card and tap Convert to EMI." />
      </Screen>
    );
  }
  // normally the first instalment is on the next bill after the purchase / today
  const due = firstDue ?? closingAt(Math.max(now, buy.date), card.statement_day || 7);
  const parsedRate = /^\d+(?:\.\d+)?$/.test(rate.trim()) ? Number(rate) : NaN;
  const parsedFee = fee.trim() ? parseLimit(fee) : 0;
  const invalidRate = !(parsedRate >= 0 && parsedRate <= 60);
  const invalidFee = parsedFee == null || parsedFee >= buy.amount;
  const r = invalidRate ? 0 : parsedRate;
  const feeAmount = invalidFee ? 0 : parsedFee;
  const rows = planRows({ principal: buy.amount, rate: r, months, first_due: due, gst: gst ? 1 : 0 });
  const interest = round2(rows.reduce((n, x) => n + x.interest, 0));
  const tax = round2(rows.reduce((n, x) => n + x.gst, 0) + (gst ? feeAmount * GST_RATE : 0));
  const extra = round2(interest + tax + feeAmount);

  const save = async () => {
    if (invalidRate || invalidFee) return toast('Check interest and fee', 'error');
    setBusy(true);
    try {
      await convertToEmi(db, { txnId: buy.id, months, rate: r, fee: feeAmount, gst, firstDue: due });
      toast(`${fmt(buy.amount)} on EMI · ${months} months`);
      router.back();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Card style={{ gap: 4 }}>
        <T v="small">{[card.name, dayjs(buy.date).format('D MMM YYYY')].join(' · ')}</T>
        <T v="label">{buy.merchant || buy.note || 'Card purchase'}</T>
        <T v="h2">{fmt(buy.amount)}</T>
        <T v="tiny">{lent ? 'The principal stays in Money reminders. Interest, tax and fees are your expenses.' : 'Stays one expense on its date. The card bills it month by month instead of all at once.'}</T>
      </Card>

      <Card style={{ gap: 10 }}>
        <T v="small">Months</T>
        <ChipRow>
          {TENURES.map((m) => (
            <Chip key={m} label={`${m} months`} selected={months === m} onPress={() => setMonths(m)} />
          ))}
        </ChipRow>
        <ChipRow>
          <Chip label="No-cost EMI" icon="tag-outline" selected={!invalidRate && r === 0} onPress={() => setRate('0')} />
          <Chip label="With interest" selected={r > 0} onPress={() => setRate(r > 0 ? rate : '15')} />
        </ChipRow>
        <Input label="Interest % a year" value={rate} onChangeText={setRate} keyboardType="decimal-pad" placeholder="e.g. 15" />
        <Input label="Processing fee (optional)" value={fee} onChangeText={setFee} keyboardType="decimal-pad" placeholder="e.g. 199" />
        <SwitchRow icon="percent-outline" title="18% GST on interest and fee" subtitle="Banks add it to each EMI's interest" value={gst} onChange={setGst} />
        <DateTimeField label="First EMI on the bill of" value={due} onChange={(v) => setFirstDue(dayjs(v).endOf('day').valueOf())} showTime={false} />
      </Card>

      {invalidRate || invalidFee ? (
        <T color={t.expense}>{invalidRate ? 'Enter interest from 0 to 60%. Use 0 for no-cost EMI.' : 'Enter a valid fee below the purchase amount or leave it blank.'}</T>
      ) : <>
        <Card style={{ gap: 6 }}>
          <SectionTitle title="Cost of the EMI" />
          {[
            ['EMI per month', fmt(rows[0]?.emi ?? 0)],
            ['Interest', fmt(interest)],
            ['GST', fmt(tax)],
            ['Processing fee', fmt(feeAmount)],
            ['Extra you pay', fmt(extra)],
            ['Total', fmt(round2(buy.amount + extra))],
          ].map(([label, value]) => (
            <View key={label} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <T v="small">{label}</T>
              <T v="label" color={label === 'Extra you pay' && extra > 0 ? t.expense : undefined}>
                {value}
              </T>
            </View>
          ))}
        </Card>

        <Card style={{ gap: 4 }}>
          <SectionTitle title="Bills" />
          {rows.map((x) => (
            <View key={x.n} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <T v="small">
                {x.n}. {dayjs(x.due).format('D MMM YYYY')}
              </T>
              <T v="small">
                {fmt(x.principal)}
                {x.interest ? ` + ${fmt(round2(x.interest + x.gst))} interest` : ''}
              </T>
            </View>
          ))}
        </Card>

      </>}
      <Button disabled={invalidRate || invalidFee} title="Convert to EMI" icon="check" variant="gradient" loading={busy} onPress={save} />
    </Screen>
  );
}
