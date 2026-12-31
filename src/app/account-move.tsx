import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listAccounts, listTxns } from '@/db/repo';
import type { AccountWithBalance, TxnView } from '@/db/types';
import { moveTxnsToAccount } from '@/db/move';
import { Button, Card, Chip, ChipRow, EmptyState, Icon, Screen, T, toast } from '@/components/ui';
import { useMoney } from '@/components/finance';

/** Entries a feature owns keep their account (change them on that screen). */
function ownedBy(x: TxnView) {
  if (x.split_id) return 'Split';
  if (x.lending_id) return 'Money reminder';
  if (/^(borrow|repay)-/.test(x.id)) return 'Loan';
  if (x.id.startsWith('pf-')) return 'PF';
  if (x.id.startsWith('pocket-')) return 'Pocket';
  if (x.id.startsWith('cemi-')) return 'Card EMI';
  return null;
}

/**
 * Move entries of one account to another account: pick them (or all), pick the account, move. The money leaves
 * this account's balance and joins the other's; categories, dates and bank SMS links stay.
 */
export default function AccountMove() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const { account } = useLocalSearchParams<{ account: string }>();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [to, setTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { data } = useDbQuery(
    async (db) => {
      const accs = await listAccounts(db);
      return { accs, from: accs.find((a) => a.id === account) ?? null, rows: account ? await listTxns(db, { accountId: account, limit: 300 }) : [] };
    },
    [account],
    { accs: [] as AccountWithBalance[], from: null as AccountWithBalance | null, rows: [] as TxnView[] },
  );
  const { from, rows } = data;
  if (!from) return <Screen>{data.accs.length ? <EmptyState icon="bank-off-outline" title="Account not found" subtitle="It may be hidden or deleted." /> : null}</Screen>;
  const movable = rows.filter((x) => !ownedBy(x));
  const toggle = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const target = data.accs.find((a) => a.id === to);
  const move = async () => {
    if (!to || !picked.size) return;
    setBusy(true);
    try {
      const r = await moveTxnsToAccount(db, [...picked], from.id, to);
      toast(`Moved ${r.moved} to ${target?.name}${r.skipped.length ? ` · ${r.skipped.length} kept (${[...new Set(r.skipped.map((s) => s.why))].join(', ')})` : ''}`);
      setPicked(new Set());
      if (r.moved && movable.length === r.moved) router.back();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const signed = (x: TxnView) => (x.type === 'income' || (x.type === 'transfer' && x.to_account_id === from.id) ? 1 : -1) * x.amount;

  return (
    <Screen>
      <Card style={{ gap: 4 }}>
        <T v="small">Move entries out of</T>
        <T v="label">{from.name}</T>
        <T v="small">Balance {fmt(from.balance)} · {rows.length} entries</T>
      </Card>

      <T v="small">Move to</T>
      <ChipRow>
        {data.accs
          .filter((a) => a.id !== from.id)
          .map((a) => (
            <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={to === a.id} onPress={() => setTo(a.id)} />
          ))}
      </ChipRow>

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title={`Select all (${movable.length})`} small variant="secondary" style={{ flex: 1 }} onPress={() => setPicked(new Set(movable.map((x) => x.id)))} />
        <Button title="Clear" small variant="secondary" style={{ flex: 1 }} onPress={() => setPicked(new Set())} />
      </View>

      {rows.length === 0 ? <EmptyState icon="swap-horizontal" title="No entries in this account" subtitle="Nothing to move." /> : null}
      <Card style={{ gap: 2 }}>
        {rows.map((x) => {
          const owner = ownedBy(x);
          const on = picked.has(x.id);
          const amount = signed(x);
          return (
            <Pressable
              key={x.id}
              disabled={!!owner}
              onPress={() => toggle(x.id)}
              accessibilityLabel={`${x.merchant || x.category_name || x.type} ${fmt(x.amount)}`}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9, opacity: owner ? 0.5 : 1 }}
            >
              <Icon name={owner ? 'lock-outline' : on ? 'checkbox-marked' : 'checkbox-blank-outline'} size={20} color={on ? t.primary : t.textMuted} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="label" numberOfLines={1} style={{ fontSize: 14 }}>
                  {x.merchant || x.category_name || (x.type === 'transfer' ? (x.to_account_id === from.id ? `From ${x.account_name ?? 'account'}` : `To ${x.to_account_name ?? 'account'}`) : x.type)}
                </T>
                <T v="tiny" numberOfLines={1}>
                  {dayjs(x.date).format('D MMM YYYY')}
                  {x.category_name && x.merchant ? ` · ${x.category_name}` : ''}
                  {owner ? ` · ${owner}: change it there` : ''}
                </T>
              </View>
              <T v="label" color={amount > 0 ? t.income : t.text} style={{ fontSize: 14 }}>
                {amount > 0 ? '+' : '−'}
                {fmt(Math.abs(amount))}
              </T>
            </Pressable>
          );
        })}
      </Card>

      <Button
        title={picked.size && target ? `Move ${picked.size} to ${target.name}` : picked.size ? 'Choose the account to move to' : 'Pick entries to move'}
        icon="swap-horizontal"
        variant="gradient"
        disabled={!picked.size || !to}
        loading={busy}
        onPress={move}
      />
    </Screen>
  );
}
