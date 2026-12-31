import React from 'react';
import { Alert, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { deleteCardEmi, forecloseCardEmi, listCardEmis, lockedPrincipal, planRows, type CardEmiPlan } from '@/lib/cardEmi';
import { Button, Card, ProgressBar, SectionTitle, T, toast } from '@/components/ui';
import { useMoney } from '@/components/finance';

type PlanView = CardEmiPlan & { merchant: string | null };

/** Credit card screen: purchases on EMI with how many instalments are billed, what is locked, and foreclose / undo. */
export function CardEmiPlans({ cardId }: { cardId: string }) {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const now = useNow();
  const { data: plans } = useDbQuery(
    async (db) => {
      const list = await listCardEmis(db, cardId);
      return Promise.all(list.map(async (p) => ({ ...p, merchant: (await db.getFirstAsync<{ merchant: string | null }>('SELECT merchant FROM transactions WHERE id = ?', [p.txn_id]))?.merchant ?? null })));
    },
    [cardId],
    [] as PlanView[],
  );
  if (!plans.length) return null;

  const foreclose = (p: PlanView) =>
    Alert.alert('Foreclose this EMI?', `${fmt(lockedPrincipal(p, now))} still locked goes on the next bill. No more interest after today.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Foreclose', onPress: () => forecloseCardEmi(db, p.id).then(() => toast('Foreclosed')) },
    ]);
  const undo = (p: PlanView) =>
    Alert.alert('Undo the EMI?', 'The purchase is billed in full again and its EMI interest / fee entries are removed.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Undo', style: 'destructive', onPress: () => deleteCardEmi(db, p.id).then(() => toast('EMI removed')) },
    ]);

  return (
    <Card style={{ gap: 12 }}>
      <SectionTitle title="Purchases on EMI" />
      {plans.map((p) => {
        const rows = planRows(p);
        const stop = p.closed_at != null && p.closed_at <= now ? p.closed_at : null;
        const billed = rows.filter((r) => r.due <= now && (stop == null || r.due <= stop)).length;
        const locked = lockedPrincipal(p, now);
        const next = stop == null ? rows.find((r) => r.due > now) : undefined;
        const interest = rows.reduce((n, r) => n + r.interest + r.gst, 0);
        return (
          <View key={p.id} style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
              <T v="label" numberOfLines={1} style={{ flex: 1 }}>
                {p.merchant || 'Card purchase'}
              </T>
              <T v="label">{fmt(p.principal)}</T>
            </View>
            <ProgressBar value={stop != null ? 1 : billed / p.months} color={stop != null ? t.income : t.primary} />
            <T v="small">
              {stop != null
                ? `Foreclosed ${dayjs(stop).format('D MMM YYYY')}`
                : `${billed} of ${p.months} EMIs billed · ${p.rate ? `${p.rate}%` : 'no-cost'} · locked ${fmt(locked)}`}
            </T>
            {next ? <T v="tiny">Next: {fmt(next.emi)} on the {dayjs(next.due).format('D MMM')} bill{p.rate ? ` (interest ${fmt(next.interest + next.gst)})` : ''}</T> : null}
            {p.rate ? <T v="tiny">Interest + GST over the plan: {fmt(Math.round(interest * 100) / 100)}{p.fee ? ` · fee ${fmt(p.fee)}` : ''}</T> : null}
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {stop == null && locked > 0 ? <Button title="Foreclose" icon="flag-checkered" small variant="secondary" style={{ flex: 1 }} onPress={() => foreclose(p)} /> : null}
              <Button title="Undo EMI" icon="undo-variant" small variant="danger" style={{ flex: 1 }} onPress={() => undo(p)} />
            </View>
          </View>
        );
      })}
    </Card>
  );
}
