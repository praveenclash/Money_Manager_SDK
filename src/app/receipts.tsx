import React, { useState } from 'react';
import { Alert, Image, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme, withAlpha } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listAllAttachments } from '@/db/repo';
import type { AttachmentKind, AttachmentView, TxnType } from '@/db/types';
import { attachmentUri, KIND_ICON, openAttachmentFile, removeAttachment, shareAttachment, sizeText } from '@/lib/attachments';
import { Card, Chip, ChipRow, EmptyState, Icon, Screen, T, toast } from '@/components/ui';
import { useMoney } from '@/components/finance';
import { ImageViewer } from '@/components/Attachments';

type KindFilter = 'all' | AttachmentKind;
type TypeFilter = 'all' | TxnType;

const KINDS: { key: KindFilter; label: string; icon: string }[] = [
  { key: 'all', label: 'All', icon: 'paperclip' },
  { key: 'image', label: 'Photos', icon: 'image-outline' },
  { key: 'pdf', label: 'PDF', icon: 'file-pdf-box' },
  { key: 'csv', label: 'CSV', icon: 'file-delimited-outline' },
  { key: 'file', label: 'Other', icon: 'file-outline' },
];
const TYPES: { key: TypeFilter; label: string }[] = [
  { key: 'all', label: 'All entries' },
  { key: 'expense', label: 'Expense' },
  { key: 'income', label: 'Income' },
  { key: 'transfer', label: 'Transfer' },
];

/** Every bill / receipt attached to an entry, filtered by file type and entry type, by month. */
export default function Receipts() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const [kind, setKind] = useState<KindFilter>('all');
  const [type, setType] = useState<TypeFilter>('all');
  const [viewer, setViewer] = useState<AttachmentView | null>(null);
  const { data: all } = useDbQuery((db) => listAllAttachments(db), [], [] as AttachmentView[]);

  const ofType = all.filter((a) => type === 'all' || a.type === type);
  const count = (k: KindFilter) => ofType.filter((a) => k === 'all' || a.kind === k).length;
  const list = ofType.filter((a) => kind === 'all' || a.kind === kind);
  const bytes = list.reduce((s, a) => s + (a.size ?? 0), 0);
  const months: { key: string; items: AttachmentView[] }[] = [];
  for (const a of list) {
    const key = dayjs(a.date).format('MMMM YYYY');
    const last = months[months.length - 1];
    if (last?.key === key) last.items.push(a);
    else months.push({ key, items: [a] });
  }

  const openEntry = (a: AttachmentView) => {
    setViewer(null);
    router.push({ pathname: '/transaction/[id]', params: { id: a.txn_id } });
  };
  const share = (a: AttachmentView) => shareAttachment(a).catch((e) => toast(`Could not share: ${(e as Error).message}`, 'error'));
  const remove = (a: AttachmentView) =>
    Alert.alert('Delete this file?', `${a.name} is removed from this phone. The entry stays.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          setViewer(null);
          await removeAttachment(db, a.id);
          toast('File deleted');
        },
      },
    ]);
  const open = (a: AttachmentView) => {
    if (a.kind === 'image') return setViewer(a);
    openAttachmentFile(a).catch((e) => toast(`Could not open: ${(e as Error).message}`, 'error'));
  };
  const more = (a: AttachmentView) =>
    Alert.alert(a.name, undefined, [
      { text: 'Open entry', onPress: () => openEntry(a) },
      { text: 'Share', onPress: () => share(a) },
      { text: 'Delete', style: 'destructive', onPress: () => remove(a) },
      { text: 'Cancel', style: 'cancel' },
    ]);

  const sign = (a: AttachmentView) => (a.type === 'income' ? '+' : a.type === 'expense' ? '−' : '');
  const color = (a: AttachmentView) => (a.type === 'income' ? t.income : a.type === 'transfer' ? t.transfer : t.expense);

  return (
    <Screen>
      <ChipRow>
        {KINDS.map((k) => (
          <Chip key={k.key} label={`${k.label} ${count(k.key)}`} icon={k.icon} selected={kind === k.key} onPress={() => setKind(k.key)} />
        ))}
      </ChipRow>
      <ChipRow>
        {TYPES.map((k) => (
          <Chip key={k.key} label={k.label} selected={type === k.key} color={t.textMuted} onPress={() => setType(k.key)} />
        ))}
      </ChipRow>

      {!all.length ? (
        <EmptyState icon="paperclip" title="No bills yet" subtitle="Add a photo, PDF or CSV while adding or editing an expense, income or transfer. They all show here." />
      ) : !list.length ? (
        <EmptyState icon="filter-off-outline" title="Nothing here" subtitle="No files match this filter." />
      ) : (
        <>
          <T v="small">
            {list.length} file{list.length === 1 ? '' : 's'}
            {bytes ? ` · ${sizeText(bytes)}` : ''}
          </T>
          {months.map((m) => (
            <Card key={m.key} style={{ gap: 12 }}>
              <T v="label">{m.key}</T>
              {m.items.map((a) => (
                <Pressable
                  key={a.id}
                  onPress={() => open(a)}
                  onLongPress={() => more(a)}
                  accessibilityLabel={`Open ${a.name}`}
                  style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, opacity: pressed ? 0.75 : 1 })}
                >
                  <View
                    style={{
                      width: 54,
                      height: 54,
                      borderRadius: 14,
                      overflow: 'hidden',
                      backgroundColor: withAlpha(a.kind === 'pdf' ? t.expense : a.kind === 'csv' ? t.income : t.primary, t.dark ? 0.2 : 0.12),
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {a.kind === 'image' ? (
                      <Image source={{ uri: attachmentUri(a) }} style={{ width: 54, height: 54 }} resizeMode="cover" />
                    ) : (
                      <Icon name={KIND_ICON[a.kind]} size={28} color={a.kind === 'pdf' ? t.expense : a.kind === 'csv' ? t.income : t.primary} />
                    )}
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <T v="label" numberOfLines={1}>
                      {a.merchant || a.category_name || (a.type === 'transfer' ? 'Transfer' : a.name)}
                    </T>
                    <T v="small" numberOfLines={1}>
                      <T v="small" color={color(a)}>
                        {sign(a)}
                        {fmt(a.amount)}
                      </T>
                      {` · ${dayjs(a.date).format('D MMM')} · ${a.name}`}
                    </T>
                  </View>
                  <Pressable onPress={() => more(a)} hitSlop={10} accessibilityLabel={`More for ${a.name}`} style={{ padding: 4 }}>
                    <Icon name="dots-vertical" size={20} color={t.textMuted} />
                  </Pressable>
                </Pressable>
              ))}
            </Card>
          ))}
        </>
      )}

      <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start', paddingHorizontal: 4 }}>
        <Icon name="information-outline" size={16} color={t.textMuted} />
        <T v="tiny" style={{ flex: 1 }}>
          Files stay on this phone. Drive backup and CSV keep your entries, not these files: use Share to keep an important bill somewhere else too.
        </T>
      </View>

      <ImageViewer
        item={viewer ? { uri: attachmentUri(viewer), name: viewer.name } : null}
        onClose={() => setViewer(null)}
        actions={
          viewer
            ? [
                { label: 'Entry', icon: 'open-in-new', onPress: () => openEntry(viewer) },
                { label: 'Share', icon: 'share-variant', onPress: () => share(viewer) },
                { label: 'Delete', icon: 'trash-can-outline', danger: true, onPress: () => remove(viewer) },
              ]
            : []
        }
      />
    </Screen>
  );
}
