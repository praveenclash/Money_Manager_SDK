import React, { useState } from 'react';
import { Alert, View } from 'react-native';
import { Text } from '@/components/AppText';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { addToGoal, deleteGoal, listGoals, saveGoal } from '@/db/repo';
import type { Goal } from '@/db/types';
import { evalAmount } from '@/lib/calc';
import { Button, Card, Chip, ChipRow, EmptyState, HeroCard, IconCircle, Input, ProgressBar, Screen, Sheet, SwitchRow, T, toast } from '@/components/ui';
import { ColorDots, DateTimeField, IconGrid, useMoney } from '@/components/finance';

type Draft = { id?: string; name: string; target: string; saved: string; icon: string; color: string; deadline: number | null; note: string; archived: number; created_at?: number };

const GOAL_ICONS = ['piggy-bank', 'airplane', 'car', 'home-city', 'cellphone', 'laptop', 'school', 'ring', 'gift', 'medical-bag', 'motorbike', 'shield-check'];

export default function Goals() {
  const t = useTheme();
  const db = useSQLiteContext();
  const now = useNow();
  const { fmt } = useMoney();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [money, setMoney] = useState<{ goal: Goal; sign: 1 | -1; value: string } | null>(null);
  const { data: goals } = useDbQuery((db) => listGoals(db, true), [], [] as Goal[]);

  const active = goals.filter((g) => !g.archived);
  const done = goals.filter((g) => g.archived);
  const totalSaved = active.reduce((s, g) => s + g.saved, 0);
  const totalTarget = active.reduce((s, g) => s + g.target, 0);

  const save = async () => {
    if (!draft) return;
    const target = evalAmount(draft.target);
    if (!draft.name.trim()) return toast('Name the goal', 'error');
    if (!target || target <= 0) return toast('Enter a target amount', 'error');
    await saveGoal(db, {
      id: draft.id,
      name: draft.name,
      target,
      saved: evalAmount(draft.saved) ?? 0,
      icon: draft.icon,
      color: draft.color,
      deadline: draft.deadline,
      note: draft.note,
      archived: draft.archived,
      created_at: draft.created_at,
    });
    setDraft(null);
    toast(draft.id ? 'Goal updated' : 'Goal created');
  };

  const applyMoney = async () => {
    if (!money) return;
    const v = evalAmount(money.value);
    if (!v || v <= 0) return toast('Enter an amount', 'error');
    try {
      await addToGoal(db, money.goal.id, money.sign * v);
    } catch (error) {
      return toast((error as Error).message, 'error');
    }
    const after = money.goal.saved + money.sign * v;
    setMoney(null);
    toast(after >= money.goal.target ? `🎉 "${money.goal.name}" reached!` : money.sign > 0 ? `Added ${fmt(v)}` : `Took out ${fmt(v)}`);
  };

  const edit = (g?: Goal) =>
    setDraft(
      g
        ? { id: g.id, name: g.name, target: String(g.target), saved: String(g.saved), icon: g.icon, color: g.color, deadline: g.deadline, note: g.note ?? '', archived: g.archived, created_at: g.created_at }
        : { name: '', target: '', saved: '0', icon: 'piggy-bank', color: '#0F766E', deadline: null, note: '', archived: 0 },
    );

  return (
    <Screen>
      <HeroCard>
        <Text style={{ color: 'rgba(255,255,255,0.8)' }}>Saved for goals</Text>
        <Text style={{ color: '#fff', fontSize: 28, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
          {fmt(totalSaved)}
        </Text>
        <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 12, marginBottom: 8 }}>
          of {fmt(totalTarget)} · {active.length} active goal{active.length === 1 ? '' : 's'}
        </Text>
        <ProgressBar value={totalTarget ? totalSaved / totalTarget : 0} color="#FFFFFF" />
      </HeroCard>

      <Button title="New goal" icon="plus" variant="gradient" onPress={() => edit()} />

      {active.length === 0 ? <EmptyState icon="flag-checkered" title="No goals yet" subtitle="Save for a phone, a trip or an emergency fund and track it here." /> : null}
      {active.map((g) => renderGoal(g))}

      {done.length ? (
        <Card style={{ gap: 6 }}>
          <T v="h2">Completed / paused</T>
          {done.map((g) => (
            <View key={g.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 }}>
              <IconCircle icon={g.icon} color={g.color} size={34} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="label" numberOfLines={1}>
                  {g.name}
                </T>
                <T v="tiny">
                  {fmt(g.saved)} of {fmt(g.target)}
                </T>
              </View>
              <Button title="Open" small variant="secondary" onPress={() => edit(g)} />
            </View>
          ))}
        </Card>
      ) : null}

      {/* Add / take out money */}
      <Sheet visible={!!money} onClose={() => setMoney(null)} title={money?.sign === -1 ? 'Take out money' : 'Add money'}>
        {money ? (
          <>
            <T v="small">
              {money.goal.name}: {fmt(money.goal.saved)} of {fmt(money.goal.target)}
            </T>
            <Input value={money.value} onChangeText={(v) => setMoney({ ...money, value: v })} placeholder="Amount (you can type 500+250)" keyboardType="numbers-and-punctuation" autoFocus />
            <ChipRow>
              {[500, 1000, 2000, 5000].map((a) => (
                <Chip key={a} label={fmt(a)} onPress={() => setMoney({ ...money, value: String(a) })} />
              ))}
              {money.sign > 0 && money.goal.target > money.goal.saved ? (
                <Chip label="Remaining" icon="flag-checkered" onPress={() => setMoney({ ...money, value: String(Math.ceil(money.goal.target - money.goal.saved)) })} />
              ) : null}
            </ChipRow>
            <Button title={money.sign > 0 ? 'Add to goal' : 'Take out'} icon={money.sign > 0 ? 'plus' : 'minus'} variant="gradient" onPress={applyMoney} />
          </>
        ) : null}
      </Sheet>

      {/* Edit */}
      <Sheet visible={!!draft} onClose={() => setDraft(null)} title={draft?.id ? 'Edit goal' : 'New goal'}>
        {draft ? (
          <>
            <View style={{ alignItems: 'center' }}>
              <IconCircle icon={draft.icon} color={draft.color} size={64} />
            </View>
            <Input label="Goal name" value={draft.name} onChangeText={(v) => setDraft({ ...draft, name: v })} placeholder="e.g. New phone" />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Input label="Target" value={draft.target} onChangeText={(v) => setDraft({ ...draft, target: v })} keyboardType="numbers-and-punctuation" placeholder="50000" />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Input label="Saved already" value={draft.saved} onChangeText={(v) => setDraft({ ...draft, saved: v })} keyboardType="numbers-and-punctuation" />
              </View>
            </View>
            <SwitchRow icon="calendar-clock" title="Target date" subtitle={draft.deadline ? dayjs(draft.deadline).format('D MMM YYYY') : 'No deadline'} value={draft.deadline != null} onChange={(v) => setDraft({ ...draft, deadline: v ? dayjs().add(6, 'month').valueOf() : null })} />
            {draft.deadline != null ? <DateTimeField value={draft.deadline} onChange={(ms) => setDraft({ ...draft, deadline: ms })} showTime={false} /> : null}
            <T v="small">Colour</T>
            <ColorDots value={draft.color} onChange={(c) => setDraft({ ...draft, color: c })} />
            <T v="small">Icon</T>
            <ChipRow>
              {GOAL_ICONS.map((i) => (
                <Chip key={i} label="" icon={i} selected={draft.icon === i} color={draft.color} onPress={() => setDraft({ ...draft, icon: i })} />
              ))}
            </ChipRow>
            <IconGrid value={draft.icon} color={draft.color} onChange={(i) => setDraft({ ...draft, icon: i })} />
            <Input label="Note" value={draft.note} onChangeText={(v) => setDraft({ ...draft, note: v })} placeholder="Optional" />
            {draft.id ? <SwitchRow icon="check-circle-outline" title="Completed / paused" value={!!draft.archived} onChange={(v) => setDraft({ ...draft, archived: v ? 1 : 0 })} /> : null}
            <Button title="Save" icon="check" variant="gradient" onPress={save} />
            {draft.id ? (
              <Button
                title="Delete goal"
                icon="delete-outline"
                variant="danger"
                onPress={() =>
                  Alert.alert('Delete goal?', 'Only the goal is removed; your transactions are not touched.', [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete',
                      style: 'destructive',
                      onPress: async () => {
                        await deleteGoal(db, draft.id!);
                        setDraft(null);
                        toast('Goal deleted');
                      },
                    },
                  ])
                }
              />
            ) : null}
          </>
        ) : null}
      </Sheet>
    </Screen>
  );

  function renderGoal(g: Goal) {
    const pct = g.target ? g.saved / g.target : 0;
    const left = Math.max(0, g.target - g.saved);
    const monthsLeft = g.deadline ? Math.max(1, Math.ceil(dayjs(g.deadline).diff(dayjs(now), 'month', true))) : null;
    const late = g.deadline != null && g.deadline < now && left > 0;
    return (
      <Card key={g.id} style={{ gap: 10 }} onPress={() => edit(g)}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <IconCircle icon={g.icon} color={g.color} size={44} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="label" numberOfLines={1}>
              {g.name}
            </T>
            <T v="small" numberOfLines={1}>
              {fmt(g.saved)} of {fmt(g.target)}
            </T>
          </View>
          <T v="h2" color={pct >= 1 ? t.income : g.color}>
            {Math.min(999, Math.round(pct * 100))}%
          </T>
        </View>
        <ProgressBar value={pct} color={pct >= 1 ? t.income : g.color} height={10} />
        <T v="tiny" color={late ? t.danger : undefined}>
          {pct >= 1
            ? 'Goal reached 🎉'
            : g.deadline
              ? late
                ? `Target date passed · ${fmt(left)} to go`
                : `${fmt(left)} to go · save ${fmt(left / (monthsLeft ?? 1))}/month till ${dayjs(g.deadline).format('MMM YYYY')}`
              : `${fmt(left)} to go`}
        </T>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button title="Add money" icon="plus" small style={{ flex: 1 }} onPress={() => setMoney({ goal: g, sign: 1, value: '' })} />
          <Button title="Take out" icon="minus" small variant="secondary" style={{ flex: 1 }} onPress={() => setMoney({ goal: g, sign: -1, value: '' })} />
        </View>
      </Card>
    );
  }
}
