import React, { useState } from 'react';
import { View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { useDbQuery } from '@/hooks/useDbQuery';
import { deleteRule, listCategories, listRules, recategorizeMerchant, upsertRule } from '@/db/repo';
import { Button, Card, EmptyState, Input, Row, Screen, Sheet, T, toast } from '@/components/ui';
import { CategoryGrid } from '@/components/finance';

export default function Rules() {
  const db = useSQLiteContext();
  const [draft, setDraft] = useState<{ id?: string; pattern: string; categoryId: string | null } | null>(null);
  const { data } = useDbQuery(
    async (db) => {
      const [rules, cats] = await Promise.all([listRules(db), listCategories(db, 'expense')]);
      return { rules, cats };
    },
    [],
    null,
  );

  const save = async () => {
    if (!draft?.pattern.trim() || !draft.categoryId) return toast('Merchant and category needed', 'error');
    await upsertRule(db, draft.pattern, draft.categoryId);
    const n = await recategorizeMerchant(db, draft.pattern, draft.categoryId);
    setDraft(null);
    toast(n ? `Rule saved · ${n} past transactions updated` : 'Rule saved');
  };

  return (
    <Screen>
      <T v="small">When a merchant matches, SMS & suggestions use this category. Rules are learned automatically when you change a category while editing.</T>
      {data?.rules.length === 0 ? <EmptyState icon="brain" title="No rules yet" subtitle="Edit a transaction's category and they appear here." /> : null}
      {data?.rules.length ? (
        <Card padded={false} style={{ paddingHorizontal: 14, paddingVertical: 4 }}>
          {data.rules.map((r) => (
            <Row
              key={r.id}
              icon={r.category_icon ?? 'tag'}
              iconColor={r.category_color ?? undefined}
              title={r.pattern}
              subtitle={`→ ${r.category_name ?? 'deleted category'}`}
              onPress={() => setDraft({ id: r.id, pattern: r.pattern, categoryId: r.category_id })}
            />
          ))}
        </Card>
      ) : null}
      <Button title="Add rule" icon="plus" variant="gradient" onPress={() => setDraft({ pattern: '', categoryId: null })} />

      <Sheet visible={!!draft} onClose={() => setDraft(null)} title="Merchant rule">
        {draft ? (
          <>
            <Input label="Merchant name (as shown in transactions)" value={draft.pattern} onChangeText={(v) => setDraft({ ...draft, pattern: v })} placeholder="swiggy" autoCapitalize="none" />
            <CategoryGrid categories={data?.cats ?? []} value={draft.categoryId} onChange={(id) => setDraft({ ...draft, categoryId: id })} />
            <Button title="Save & apply to past" variant="gradient" onPress={save} />
            {draft.id ? (
              <View>
                <Button
                  title="Delete rule"
                  variant="danger"
                  onPress={async () => {
                    await deleteRule(db, draft.id!);
                    setDraft(null);
                  }}
                />
              </View>
            ) : null}
          </>
        ) : null}
      </Sheet>
    </Screen>
  );
}
