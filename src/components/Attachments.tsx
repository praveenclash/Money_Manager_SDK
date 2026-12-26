import React from 'react';
import { Image, Modal, Pressable, ScrollView, StatusBar, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme, withAlpha } from '@/theme';
import type { AttachmentKind } from '@/db/types';
import { KIND_ICON, sizeText } from '@/lib/attachments';
import { Chip, ChipRow, Icon, T } from './ui';

/** One file on screen: saved (uri in the app folder) or picked but not saved yet. */
export type AttachmentTile = { key: string; name: string; kind: AttachmentKind; uri: string; size: number | null };

const TILE = 92;

/** Square tiles: photo thumbnail, or an icon + file name for PDF / CSV / other files. */
export function AttachmentTiles({ items, onOpen, onRemove }: { items: AttachmentTile[]; onOpen: (a: AttachmentTile) => void; onRemove?: (a: AttachmentTile) => void }) {
  const t = useTheme();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 10, paddingTop: 6, paddingRight: 8 }}>
      {items.map((a) => (
        <Pressable key={a.key} onPress={() => onOpen(a)} accessibilityLabel={`Open ${a.name}`} style={({ pressed }) => ({ width: TILE, opacity: pressed ? 0.8 : 1 })}>
          <View
            style={{
              width: TILE,
              height: TILE,
              borderRadius: 16,
              overflow: 'hidden',
              backgroundColor: t.cardAlt,
              borderWidth: 1,
              borderColor: t.glassBorder,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {a.kind === 'image' ? (
              <Image source={{ uri: a.uri }} style={{ width: TILE, height: TILE }} resizeMode="cover" />
            ) : (
              <>
                <Icon name={KIND_ICON[a.kind]} size={34} color={a.kind === 'pdf' ? t.expense : a.kind === 'csv' ? t.income : t.primary} />
                <T v="tiny" style={{ marginTop: 4 }}>
                  {a.kind === 'file' ? (a.name.split('.').pop() ?? 'FILE').toUpperCase().slice(0, 5) : a.kind.toUpperCase()}
                </T>
              </>
            )}
          </View>
          <T v="tiny" numberOfLines={1} style={{ marginTop: 4 }}>
            {a.name}
          </T>
          {a.size ? <T v="tiny">{sizeText(a.size)}</T> : null}
          {onRemove ? (
            <Pressable
              onPress={() => onRemove(a)}
              hitSlop={10}
              accessibilityLabel={`Remove ${a.name}`}
              style={{
                position: 'absolute',
                top: -6,
                right: -6,
                width: 26,
                height: 26,
                borderRadius: 13,
                backgroundColor: t.danger,
                alignItems: 'center',
                justifyContent: 'center',
                borderWidth: 2,
                borderColor: t.card,
              }}
            >
              <Icon name="close" size={14} color="#fff" />
            </Pressable>
          ) : null}
        </Pressable>
      ))}
    </ScrollView>
  );
}

/** The add buttons: gallery, camera, PDF / file. */
export function AttachmentButtons({ onGallery, onCamera, onFile }: { onGallery: () => void; onCamera: () => void; onFile: () => void }) {
  const t = useTheme();
  return (
    <ChipRow>
      <Chip label="Gallery" icon="image-multiple-outline" color={t.primary} onPress={onGallery} />
      <Chip label="Camera" icon="camera-outline" color={t.primary} onPress={onCamera} />
      <Chip label="PDF / file" icon="file-document-outline" color={t.primary} onPress={onFile} />
    </ChipRow>
  );
}

/** Full-screen photo of a bill, with Share / Open entry / Delete actions. */
export function ImageViewer({
  item,
  onClose,
  actions = [],
}: {
  item: { uri: string; name: string } | null;
  onClose: () => void;
  actions?: { label: string; icon: string; danger?: boolean; onPress: () => void }[];
}) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={!!item} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <StatusBar barStyle="light-content" />
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.94)' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: insets.top + 8, paddingHorizontal: 16, paddingBottom: 8 }}>
          <T v="label" color="#fff" numberOfLines={1} style={{ flex: 1 }}>
            {item?.name}
          </T>
          <Pressable onPress={onClose} hitSlop={12} accessibilityLabel="Close" style={{ width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: withAlpha('#ffffff', 0.14) }}>
            <Icon name="close" size={22} color="#fff" />
          </Pressable>
        </View>
        {item ? <Image source={{ uri: item.uri }} style={{ flex: 1 }} resizeMode="contain" /> : null}
        {actions.length ? (
          <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 10, paddingTop: 12, paddingBottom: insets.bottom + 16, paddingHorizontal: 16 }}>
            {actions.map((a) => (
              <Pressable
                key={a.label}
                onPress={a.onPress}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  height: 42,
                  paddingHorizontal: 16,
                  borderRadius: 21,
                  backgroundColor: a.danger ? withAlpha(t.danger, 0.85) : withAlpha('#ffffff', 0.16),
                  opacity: pressed ? 0.8 : 1,
                })}
              >
                <Icon name={a.icon} size={17} color="#fff" />
                <T v="label" color="#fff">
                  {a.label}
                </T>
              </Pressable>
            ))}
          </View>
        ) : (
          <View style={{ height: insets.bottom + 16 }} />
        )}
      </View>
    </Modal>
  );
}
