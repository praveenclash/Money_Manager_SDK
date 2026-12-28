import React, { useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { syncAffectedReminders } from '@/lib/recurring';
import { deleteCategoryWith, listCategories, saveCategory, saveOrder, setCategoryArchived, usageCounts, type DeleteMode } from '@/db/repo';
import type { Category, CategoryType } from '@/db/types';
import { Button, Card, Chip, ChipRow, EmptyState, Icon, IconCircle, Input, Screen, Segmented, Sheet, SwitchRow, T, tapFeedback, toast } from '@/components/ui';
import { ColorDots, IconGrid, useMoney } from '@/components/finance';



type Draft = { id?: string; name: string; type: CategoryType; icon: string; color: string; archived: number; parent_id: string | null };

export default function Categories() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { compact } = useMoney();
  const [type, setType] = useState<CategoryType>('expense');
  const [showArchived, setShowArchived] = useState(false);
  const [arrange, setArrange] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<Category | null>(null);
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const [mode, setMode] = useState<DeleteMode['kind']>('move');
  // Main categories whose sub-categories are shown (collapsed by default: every category has a few).
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) => {
    tapFeedback();
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const { data } = useDbQuery(
    async (db) => {
      const [cats, usage] = await Promise.all([listCategories(db, type, true), usageCounts(db)]);
      return { cats, usage: usage.categories };
    },
    [type],
    { cats: [] as Category[], usage: new Map<string, { n: number; total: number }>() },
  );
  const active = data.cats.filter((c) => !c.archived);
  const archived = data.cats.filter((c) => c.archived);
  const used = (id: string) => data.usage.get(id)?.n ?? 0;
  // Main categories, each followed by its sub-categories (e.g. EMI & Loans → Bike EMI, Mobile EMI).
  const isMain = (c: Category) => !c.parent_id || !active.some((p) => p.id === c.parent_id);
  const mains = active.filter(isMain);
  const childrenOf = (id: string) => active.filter((c) => c.parent_id === id);
  const subCount = (id: string) => data.cats.filter((c) => c.parent_id === id).length;
  const newDraft = (parent?: Category): Draft => ({ name: '', type: parent?.type ?? type, icon: parent?.icon ?? 'tag', color: parent?.color ?? '#0EA5E9', archived: 0, parent_id: parent?.id ?? null });

  const save = async () => {
    if (!draft?.name.trim()) return toast('Enter a name', 'error');
    const clash = data.cats.find((c) => c.id !== draft.id && c.name.trim().toLowerCase() === draft.name.trim().toLowerCase());
    if (clash) return toast(`"${clash.name}" already exists`, 'error');
    await saveCategory(db, draft);
    if (draft.id) await setCategoryArchived(db, draft.id, !!draft.archived);
    setDraft(null);
    toast(draft.id ? 'Category updated' : 'Category added');
  };

  /** Moves a category up / down among its siblings (main list, or the sub-categories of one parent). */
  const move = async (list: Category[], index: number, dir: -1 | 1) => {
    const j = index + dir;
    if (j < 0 || j >= list.length) return;
    tapFeedback();
    const ids = list.map((c) => c.id);
    [ids[index], ids[j]] = [ids[j], ids[index]];
    await saveOrder(db, 'categories', ids);
  };

  const startDelete = (c: Category) => {
    setDraft(null);
    setRemoving(c);
    setMode(used(c.id) ? 'move' : 'detach');
    setMoveTo(active.find((x) => x.id !== c.id && x.name === 'Others')?.id ?? active.find((x) => x.id !== c.id)?.id ?? null);
  };

  const confirmDelete = () => {
    if (!removing) return;
    const n = used(removing.id);
    const target = active.find((c) => c.id === moveTo);
    if (n && mode === 'move' && !target) return toast('Pick a category to move them to', 'error');
    const what =
      !n || mode === 'detach'
        ? n
          ? `${n} transactions become "Uncategorised".`
          : 'It has no transactions.'
        : mode === 'move'
          ? `${n} transactions move to "${target!.name}".`
          : `${n} transactions are deleted too. This cannot be undone.`;
    Alert.alert(`Delete "${removing.name}"?`, what, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            const affected = await deleteCategoryWith(db, removing.id, mode === 'move' && n ? { kind: 'move', to: target!.id } : mode === 'deleteTxns' ? { kind: 'deleteTxns' } : { kind: 'detach' });
            setRemoving(null);
            await syncAffectedReminders(db, affected).then(
              () => toast('Category deleted'),
              () => toast('Category deleted. Check reminder settings.', 'error'),
            );
          } catch (e) {
            toast((e as Error).message, 'error');
          }
        },
      },
    ]);
  };

  return (
    <Screen>
      <Segmented
        value={type}
        onChange={(v) => {
          setType(v);
          setArrange(false);
        }}
        options={[
          { key: 'expense', label: `Expense` },
          { key: 'income', label: `Income` },
        ]}
      />

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="New category" icon="plus" variant="gradient" small style={{ flex: 1 }} onPress={() => setDraft(newDraft())} />
        <Button title={arrange ? 'Done' : 'Reorder'} icon={arrange ? 'check' : 'swap-vertical'} variant="secondary" small style={{ flex: 1 }} onPress={() => setArrange(!arrange)} />
      </View>

      <Card padded={false} style={{ paddingHorizontal: 14, paddingVertical: 4 }}>
        {active.length === 0 ? <EmptyState icon="shape-outline" title="No categories" /> : null}
        {mains.map((c, i) => (
          <View key={c.id}>
            {renderRow(c, i, mains)}
            {expanded.has(c.id) ? childrenOf(c.id).map((k, j, list) => renderRow(k, j, list, true)) : null}
            {expanded.has(c.id) && !arrange ? (
              <Pressable onPress={() => setDraft(newDraft(c))} hitSlop={4} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginLeft: 50, paddingVertical: 8 }}>
                <Icon name="plus" size={16} color={t.primary} />
                <T v="small" color={t.primary}>
                  Add to {c.name}
                </T>
              </Pressable>
            ) : null}
          </View>
        ))}
      </Card>
      <T v="tiny" style={{ textAlign: 'center' }}>
        Tap a category to rename, change icon / colour, hide or delete it. Open its options to see or add sub-categories (like Bike EMI).
      </T>

      {archived.length ? (
        <Card style={{ gap: 4 }}>
          <Pressable onPress={() => setShowArchived(!showArchived)} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <T v="h2">Hidden ({archived.length})</T>
            <Icon name={showArchived ? 'chevron-up' : 'chevron-down'} color={t.textMuted} />
          </Pressable>
          {showArchived ? archived.map((c, i) => renderRow(c, i, archived)) : null}
        </Card>
      ) : null}

      {/* Edit */}
      <Sheet visible={!!draft} onClose={() => setDraft(null)} title={draft?.id ? 'Edit category' : draft?.parent_id ? 'New sub-category' : 'New category'}>
        {draft ? (
          <>
            <View style={{ alignItems: 'center', gap: 6 }}>
              <IconCircle icon={draft.icon} color={draft.color} size={64} />
              <T v="label">{draft.name || 'Category name'}</T>
            </View>
            <Input label="Name" value={draft.name} onChangeText={(v) => setDraft({ ...draft, name: v })} placeholder="e.g. Petrol" />
            {!draft.id || !used(draft.id) ? (
              <Segmented
                value={draft.type}
                onChange={(v) => setDraft({ ...draft, type: v, parent_id: null })}
                options={[
                  { key: 'expense', label: 'Expense' },
                  { key: 'income', label: 'Income' },
                ]}
              />
            ) : null}
            {draft.id && subCount(draft.id) ? (
              <T v="small">Has {subCount(draft.id)} sub-categories, so it stays a main category.</T>
            ) : (
              <>
                <T v="small">Inside (optional)</T>
                <ChipRow>
                  <Chip label="Main category" icon="shape-outline" selected={!draft.parent_id} onPress={() => setDraft({ ...draft, parent_id: null })} />
                  {mains
                    .filter((c) => c.id !== draft.id && c.type === draft.type)
                    .map((c) => (
                      <Chip key={c.id} label={c.name} icon={c.icon} color={c.color} selected={draft.parent_id === c.id} onPress={() => setDraft({ ...draft, parent_id: c.id })} />
                    ))}
                </ChipRow>
              </>
            )}
            <T v="small">Colour</T>
            <ColorDots value={draft.color} onChange={(c) => setDraft({ ...draft, color: c })} />
            <T v="small">Icon</T>
            <IconGrid value={draft.icon} color={draft.color} onChange={(i) => setDraft({ ...draft, icon: i })} />
            {draft.id ? (
              <SwitchRow icon="eye-off-outline" title="Hide from pickers" subtitle="Past transactions keep it" value={!!draft.archived} onChange={(v) => setDraft({ ...draft, archived: v ? 1 : 0 })} />
            ) : null}
            <Button title="Save" icon="check" variant="gradient" onPress={save} />
            {draft.id && !draft.parent_id ? (
              <Button
                title="Add sub-category"
                icon="file-tree"
                variant="secondary"
                onPress={() => {
                  const c = data.cats.find((x) => x.id === draft.id);
                  if (c) setDraft(newDraft(c));
                }}
              />
            ) : null}
            {draft.id ? (
              <Button
                title="Delete category"
                icon="delete-outline"
                variant="danger"
                onPress={() => {
                  const c = data.cats.find((x) => x.id === draft.id);
                  if (c) startDelete(c);
                }}
              />
            ) : null}
          </>
        ) : null}
      </Sheet>

      {/* Delete with options */}
      <Sheet visible={!!removing} onClose={() => setRemoving(null)} title="Delete category">
        {removing ? (
          <>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <IconCircle icon={removing.icon} color={removing.color} size={48} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="h2" numberOfLines={1}>
                  {removing.name}
                </T>
                <T v="small">{used(removing.id) ? `${used(removing.id)} transactions use it` : 'Not used by any transaction'}</T>
                {subCount(removing.id) ? <T v="small">Its {subCount(removing.id)} sub-categories become main categories.</T> : null}
              </View>
            </View>
            {used(removing.id) ? (
              <>
                <T v="small">What should happen to its transactions?</T>
                {renderOption('move', 'folder-move-outline', 'Move them to another category', 'Best for merging two categories')}
                {mode === 'move' ? (
                  <ChipRow>
                    {active
                      .filter((c) => c.id !== removing.id)
                      .map((c) => (
                        <Chip key={c.id} label={c.name} icon={c.icon} color={c.color} selected={moveTo === c.id} onPress={() => setMoveTo(c.id)} />
                      ))}
                  </ChipRow>
                ) : null}
                {renderOption('detach', 'tag-off-outline', 'Keep them, uncategorised', 'Amounts stay in your totals')}
                {renderOption('deleteTxns', 'delete-sweep-outline', 'Delete them too', 'Removes the transactions for good', true)}
              </>
            ) : null}
            <Button title="Delete category" icon="delete" variant="danger" onPress={confirmDelete} />
            <Button title="Just hide it instead" icon="eye-off-outline" variant="secondary" onPress={async () => {
              await setCategoryArchived(db, removing.id, true);
              setRemoving(null);
              toast('Category hidden');
            }} />
          </>
        ) : null}
      </Sheet>
    </Screen>
  );

  function renderRow(c: Category, i: number, list: Category[], sub = false) {
    const u = data.usage.get(c.id);
    return (
      <Pressable
        key={c.id}
        onPress={() => !arrange && setDraft({ id: c.id, name: c.name, type: c.type, icon: c.icon, color: c.color, archived: c.archived, parent_id: c.parent_id })}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: sub ? 7 : 10, marginLeft: sub ? 26 : 0, opacity: pressed && !arrange ? 0.6 : c.archived ? 0.55 : 1 })}
      >
        {sub ? <Icon name="subdirectory-arrow-right" size={16} color={t.textFaint} /> : null}
        <IconCircle icon={c.icon} color={c.color} size={sub ? 32 : 38} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T v="label" numberOfLines={1}>
            {c.name}
          </T>
          <T v="tiny" numberOfLines={1}>
            {u ? `${u.n} transactions · ${compact(u.total)}` : 'Not used yet'}
          </T>
        </View>
        {arrange && !c.archived ? (
          <View style={{ flexDirection: 'row', gap: 6 }}>
            <Pressable onPress={() => move(list, i, -1)} disabled={i === 0} hitSlop={6} style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: t.cardAlt, alignItems: 'center', justifyContent: 'center', opacity: i === 0 ? 0.3 : 1 }}>
              <Icon name="arrow-up" size={18} />
            </Pressable>
            <Pressable
              onPress={() => move(list, i, 1)}
              disabled={i === list.length - 1}
              hitSlop={6}
              style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: t.cardAlt, alignItems: 'center', justifyContent: 'center', opacity: i === list.length - 1 ? 0.3 : 1 }}
            >
              <Icon name="arrow-down" size={18} />
            </Pressable>
          </View>
        ) : c.archived ? (
          <Button title="Unhide" small variant="secondary" onPress={() => setCategoryArchived(db, c.id, false)} />
        ) : !sub ? (
          <Pressable
            onPress={() => toggle(c.id)}
            hitSlop={6}
            accessibilityLabel={`${expanded.has(c.id) ? 'Hide' : 'Show'} options of ${c.name}`}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 2, height: 30, paddingLeft: 10, paddingRight: 6, borderRadius: 15, backgroundColor: expanded.has(c.id) ? t.primarySoft : t.cardAlt }}
          >
            <T v="tiny" color={expanded.has(c.id) ? t.primary : t.textMuted}>
              {childrenOf(c.id).length ? `${childrenOf(c.id).length} options` : 'Add'}
            </T>
            <Icon name={expanded.has(c.id) ? 'chevron-up' : 'chevron-down'} size={18} color={expanded.has(c.id) ? t.primary : t.textMuted} />
          </Pressable>
        ) : (
          <Icon name="chevron-right" color={t.textFaint} />
        )}
      </Pressable>
    );
  }

  function renderOption(k: DeleteMode['kind'], icon: string, title: string, sub: string, danger?: boolean) {
    const sel = mode === k;
    const c = danger ? t.danger : t.primary;
    return (
      <Pressable
        key={k}
        onPress={() => {
          tapFeedback();
          setMode(k);
        }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: 16, borderWidth: 1.5, borderColor: sel ? c : t.border, backgroundColor: sel ? t.primarySoft : 'transparent' }}
      >
        <Icon name={icon} size={22} color={sel ? c : t.textMuted} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T v="label" color={danger && sel ? t.danger : undefined}>
            {title}
          </T>
          <T v="tiny">{sub}</T>
        </View>
        <Icon name={sel ? 'radiobox-marked' : 'radiobox-blank'} size={22} color={sel ? c : t.textFaint} />
      </Pressable>
    );
  }
}
