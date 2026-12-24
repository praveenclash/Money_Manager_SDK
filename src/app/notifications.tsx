import React, { memo, useCallback, useMemo, useState } from 'react';
import { Alert, Pressable, SectionList, StyleSheet, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useDbQuery } from '@/hooks/useDbQuery';
import { deleteNotification, deleteNotifications, listNotifications, markAllNotificationsRead, markNotificationRead, type NotificationScope } from '@/db/repo';
import type { AppNotification, NotifKind } from '@/db/types';
import { useSettings } from '@/store/settings';
import { useTheme, withAlpha, type Theme } from '@/theme';
import { closeOpenRow, SwipeRow } from '@/components/SwipeRow';
import { Backdrop, Chip, ChipRow, contentColumn, EmptyState, Icon, Row, Sheet, SwitchRow, T, toast } from '@/components/ui';

const KINDS: Record<NotifKind, { label: string; icon: string; color: string }> = {
  sms: {
    label: 'Bank SMS',
    icon: 'message-processing-outline',
    color: '#2563EB',
  },
  budget: { label: 'Budgets', icon: 'chart-donut', color: '#F97316' },
  bill: { label: 'Bills', icon: 'calendar-clock', color: '#7C3AED' },
  lend: { label: 'Money reminders', icon: 'hand-coin', color: '#0D9488' },
  backup: { label: 'Backup', icon: 'cloud-check-outline', color: '#059669' },
  sheet: {
    label: 'Google Sheet',
    icon: 'google-spreadsheet',
    color: '#16A34A',
  },
};

type Filter = 'all' | 'unread' | NotifKind;

const dayTitle = (ms: number) => {
  const d = dayjs(ms);
  if (d.isSame(dayjs(), 'day')) return 'Today';
  if (d.isSame(dayjs().subtract(1, 'day'), 'day')) return 'Yesterday';
  return d.format('ddd, D MMM YYYY');
};

/** Everything the app told you: bank SMS, budget alerts, bill / money reminders, backups. Tap one to open its screen. */
export default function Notifications() {
  const t = useTheme();
  const db = useSQLiteContext();
  const [filter, setFilter] = useState<Filter>('all');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const smsNotify = useSettings((s) => s.smsNotify);
  const budgetAlerts = useSettings((s) => s.budgetAlerts);
  const set = useSettings((s) => s.set);
  const { data } = useDbQuery((db) => listNotifications(db), [], [] as AppNotification[]);

  const unread = data.filter((n) => !n.read_at).length;
  const read = data.length - unread;
  const kindFilter = filter !== 'all' && filter !== 'unread' ? filter : null;
  const kindCount = kindFilter ? data.filter((n) => n.kind === kindFilter).length : 0;
  const kinds = useMemo(() => (Object.keys(KINDS) as NotifKind[]).filter((k) => data.some((n) => n.kind === k)), [data]);
  const sections = useMemo(() => {
    const shown = data.filter((n) => (filter === 'all' ? true : filter === 'unread' ? !n.read_at : n.kind === filter));
    const out: { title: string; data: AppNotification[] }[] = [];
    for (const n of shown) {
      const title = dayTitle(n.created_at);
      const last = out[out.length - 1];
      if (last?.title === title) last.data.push(n);
      else out.push({ title, data: [n] });
    }
    return out;
  }, [data, filter]);

  const open = useCallback(
    (n: AppNotification) => {
      if (!n.read_at) markNotificationRead(db, n.id);
      if (n.url) router.push(n.url as Href);
    },
    [db],
  );
  const remove = useCallback((n: AppNotification) => deleteNotification(db, n.id), [db]);
  const toggleRead = useCallback(
    async (n: AppNotification) => {
      if (n.read_at) await db.runAsync('UPDATE notifications SET read_at = NULL WHERE id = ?', [n.id]);
      else await markNotificationRead(db, n.id);
    },
    [db],
  );

  /** Asks once, then deletes the chosen group. Transactions, reminders and backups stay as they are. */
  const confirmDelete = (what: string, count: number, scope: NotificationScope) => {
    setDeleteOpen(false);
    const noun = count === 1 ? 'notification' : 'notifications';
    // after the sheet has closed (an alert opened while a sheet closes can be lost on iOS)
    setTimeout(
      () =>
        Alert.alert(`Delete ${what}?`, `${count} ${noun} will be removed from this list. Your transactions, reminders and backups are not touched.`, [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
            style: 'destructive',
            onPress: async () => {
              const n = await deleteNotifications(db, scope);
              // back to All: the filter chips hide when the list is empty, so a kind filter could not be undone
              setFilter('all');
              toast(`${n} ${n === 1 ? 'notification' : 'notifications'} deleted`);
            },
          },
        ]),
      300,
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: t.bg }}>
      <Backdrop />
      <SectionList
        sections={sections}
        keyExtractor={(n) => n.id}
        style={{ flex: 1 }}
        contentContainerStyle={[contentColumn, { paddingHorizontal: 16, paddingBottom: 40 }]}
        stickySectionHeadersEnabled={false}
        onScrollBeginDrag={closeOpenRow}
        ListHeaderComponent={
          <View style={{ gap: 10, paddingTop: 12 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <T v="small" style={{ flex: 1 }}>
                {unread ? `${unread} unread` : data.length ? 'All read' : ''}
              </T>
              {unread ? <Chip label="Mark all read" icon="check-all" onPress={() => markAllNotificationsRead(db)} /> : null}
              {data.length ? <Chip label="Delete" icon="delete-sweep-outline" onPress={() => setDeleteOpen(true)} /> : null}
              <Pressable onPress={() => setSettingsOpen(true)} hitSlop={8} accessibilityLabel="Notification settings" style={{ padding: 6 }}>
                <Icon name="cog-outline" size={22} color={t.textMuted} />
              </Pressable>
            </View>
            {data.length ? (
              <ChipRow>
                <Chip label="All" selected={filter === 'all'} onPress={() => setFilter('all')} />
                <Chip label={`Unread${unread ? ` (${unread})` : ''}`} selected={filter === 'unread'} onPress={() => setFilter('unread')} />
                {kinds.map((k) => (
                  <Chip key={k} label={KINDS[k].label} icon={KINDS[k].icon} selected={filter === k} onPress={() => setFilter(filter === k ? 'all' : k)} />
                ))}
              </ChipRow>
            ) : null}
          </View>
        }
        renderSectionHeader={({ section }) => (
          <T v="small" style={{ fontWeight: '700', paddingTop: 14, paddingBottom: 6 }}>
            {section.title}
          </T>
        )}
        renderItem={({ item }) => <NotifItem n={item} t={t} onOpen={open} onDelete={remove} onToggleRead={toggleRead} />}
        ListEmptyComponent={
          <EmptyState
            icon="bell-outline"
            title={filter === 'all' ? 'No notifications yet' : 'Nothing here'}
            subtitle={filter === 'all' ? 'Bank SMS, budget alerts, bill and money reminders, and backups show up here. Tap one to open it.' : 'No notifications of this kind.'}
          />
        }
      />

      <Sheet visible={deleteOpen} onClose={() => setDeleteOpen(false)} title="Delete notifications">
        <Row icon="delete-sweep-outline" iconColor={t.expense} title="Delete all" subtitle={`All ${data.length} in the list`} onPress={() => confirmDelete('all notifications', data.length, {})} />
        {read ? (
          <Row
            icon="email-open-outline"
            iconColor={t.expense}
            title="Delete read ones"
            subtitle={`${read} already read · unread ones stay`}
            onPress={() => confirmDelete('read notifications', read, { readOnly: true })}
          />
        ) : null}
        {kindFilter && kindCount ? (
          <Row
            icon={KINDS[kindFilter].icon}
            iconColor={t.expense}
            title={`Delete ${KINDS[kindFilter].label}`}
            subtitle={`${kindCount} of this kind · others stay`}
            onPress={() => confirmDelete(`${KINDS[kindFilter].label} notifications`, kindCount, { kind: kindFilter })}
          />
        ) : null}
        <T v="tiny">To delete just one, swipe it left. Deleted reminders are not added back.</T>
      </Sheet>

      <Sheet visible={settingsOpen} onClose={() => setSettingsOpen(false)} title="Notification settings">
        <SwitchRow icon="message-processing-outline" title="Bank SMS alerts" subtitle="When a bank SMS is added or waits for review" value={smsNotify} onChange={(v) => set(db, 'smsNotify', v)} />
        <SwitchRow icon="chart-donut" title="Budget alerts" subtitle="At 80% and 100% of a budget" value={budgetAlerts} onChange={(v) => set(db, 'budgetAlerts', v)} />
        <Row
          icon="alarm"
          title="Daily reminder and more"
          subtitle="Profile → Notifications"
          onPress={() => {
            setSettingsOpen(false);
            router.push('/settings');
          }}
        />
        <T v="tiny">Bill and money reminders are set on each bill / reminder. The list keeps the last 90 days.</T>
      </Sheet>
    </View>
  );
}

type ItemProps = {
  n: AppNotification;
  t: Theme;
  onOpen: (n: AppNotification) => void;
  onDelete: (n: AppNotification) => void;
  onToggleRead: (n: AppNotification) => void;
};

/** One notification: swipe left for read / delete, tap to open its screen. */
const NotifItem = memo(function NotifItem({ n, t, onOpen, onDelete, onToggleRead }: ItemProps) {
  const k = KINDS[n.kind] ?? KINDS.sms;
  const unread = !n.read_at;
  return (
    <SwipeRow
      style={{ marginBottom: 8 }}
      actions={[
        {
          key: 'read',
          label: unread ? 'Read' : 'Unread',
          icon: unread ? 'email-open-outline' : 'email-outline',
          color: t.primary,
          onPress: () => onToggleRead(n),
        },
        {
          key: 'delete',
          label: 'Delete',
          icon: 'trash-can-outline',
          color: t.expense,
          onPress: () => onDelete(n),
        },
      ]}
    >
      {(guard) => (
        <Pressable
          onPress={guard(() => onOpen(n))}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'flex-start',
            gap: 12,
            padding: 12,
            borderRadius: 18,
            backgroundColor: pressed ? t.cardAlt : unread ? withAlpha(k.color, t.dark ? 0.12 : 0.06) : t.card,
            borderWidth: StyleSheet.hairlineWidth * 2,
            borderColor: unread ? withAlpha(k.color, 0.35) : t.glassBorder,
          })}
        >
          <View
            style={{
              width: 38,
              height: 38,
              borderRadius: 12,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: withAlpha(k.color, t.dark ? 0.24 : 0.14),
            }}
          >
            <Icon name={k.icon} size={20} color={k.color} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <T v="label" numberOfLines={2} style={{ flex: 1, fontWeight: unread ? '700' : '500' }}>
                {n.title}
              </T>
              {unread ? (
                <View
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    backgroundColor: k.color,
                  }}
                />
              ) : null}
            </View>
            {n.body ? (
              <T v="small" numberOfLines={3}>
                {n.body}
              </T>
            ) : null}
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                marginTop: 2,
              }}
            >
              <T v="tiny">{`${k.label} · ${dayjs(n.created_at).format('h:mm A')}`}</T>
              {n.url ? (
                <T v="tiny" color={t.primary} style={{ marginLeft: 'auto' }}>
                  Open ›
                </T>
              ) : null}
            </View>
          </View>
        </Pressable>
      )}
    </SwipeRow>
  );
});
