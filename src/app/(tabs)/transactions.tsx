import React, { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, Platform, SectionList, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { useSettings } from '@/store/settings';
import { useDbQuery } from '@/hooks/useDbQuery';
import { deleteTxn, duplicateTxn, listAccounts, listCategories, listTxns, type TxnFilter } from '@/db/repo';
import { listGroups, type AccountGroup } from '@/db/groups';
import { moveTargets, owned } from '@/db/move';
import type { TxnSource, TxnType, TxnView } from '@/db/types';
import { dayLabel, monthPeriod, periodSlug } from '@/lib/format';
import { exportTransactionsCsv } from '@/lib/csv';
import { syncLendReminder } from '@/lib/notify';
import { syncBillReminder } from '@/lib/recurring';
import { Backdrop, Chip, ChipRow, contentColumn, EmptyState, TAB_BAR_SPACE, GradientHeader, HeaderIconButton, Icon, Input, Sheet, T, toast, Button } from '@/components/ui';
import { CategoryGrid, managedTxnRoute, transactionTags, TxnRow, useMoney } from '@/components/finance';
import { PeriodPicker } from '@/components/PeriodPicker';
import { usePullRefresh } from '@/components/PullRefresh';
import { closeOpenRow, SwipeRow } from '@/components/SwipeRow';
import type { Theme } from '@/theme';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

type Range = 'month' | 'all';

export default function Transactions() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const startDay = useSettings((s) => s.monthStartDay);
  const [period, setPeriod] = useState(() => monthPeriod(dayjs(), startDay));
  const [range, setRange] = useState<Range>('month');
  const [type, setType] = useState<TxnType | 'all'>('all');
  const [source, setSource] = useState<TxnSource | undefined>();
  const [tag, setTag] = useState<string | undefined>();
  const [categoryId, setCategoryId] = useState<string | undefined>();
  // Home's account tiles open this tab filtered to one account (at = tap time, so the same tile works again)
  const params = useLocalSearchParams<{ account?: string; at?: string }>();
  const [accountId, setAccountId] = useState<string | undefined>(params.account || undefined);
  // entries of one account group
  const [groupId, setGroupId] = useState<string | undefined>();
  const [search, setSearch] = useState('');
  const [openedAt, setOpenedAt] = useState(params.at);
  if (params.at !== openedAt) {
    setOpenedAt(params.at);
    if (params.account) {
      setAccountId(params.account);
      setType('all');
      setSource(undefined);
      setTag(undefined);
      setCategoryId(undefined);
      setSearch('');
    }
  }
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Search inside the Filters sheet (long category / account lists).
  const [filterQuery, setFilterQuery] = useState('');

  const filter: TxnFilter = {
    from: range === 'month' ? period.from : undefined,
    to: range === 'month' ? period.to : undefined,
    type,
    source,
    tag,
    categoryId,
    accountId,
    groupId,
    search,
  };

  const { data } = useDbQuery(
    async (db) => {
      const [rows, cats, accs, groups] = await Promise.all([listTxns(db, filter), listCategories(db), listAccounts(db), listGroups(db)]);
      return { rows, cats, accs, groups };
    },
    [JSON.stringify(filter)],
    { rows: [] as TxnView[], cats: [], accs: [], groups: [] as AccountGroup[] },
  );

  // Only fetch the full tag index when someone opens Filters.
  const { data: tags } = useDbQuery(async db => {
    if (!filtersOpen) return [];
    const rows = await db.getAllAsync<{ tags: string }>("SELECT DISTINCT tags FROM transactions WHERE tags IS NOT NULL AND tags <> ''");
    return transactionTags(rows.map(x => x.tags).join(',')).sort((a, b) => a.localeCompare(b));
  }, [filtersOpen], [] as string[]);
  const [tagLimit, setTagLimit] = useState(12);

  const sections = useMemo(() => {
    const map = new Map<string, TxnView[]>();
    for (const r of data.rows) {
      const k = dayjs(r.date).format('YYYY-MM-DD');
      if (!map.has(k)) map.set(k, []);
      map.get(k)!.push(r);
    }
    return Array.from(map.entries()).map(([k, rows]) => ({
      key: k,
      title: dayLabel(rows[0].date),
      net: rows.reduce((s, r) => s + (r.type === 'income' ? r.amount : r.type === 'expense' ? -r.amount : 0), 0),
      data: rows,
    }));
  }, [data.rows]);

  const totals = useMemo(() => {
    let inc = 0;
    let exp = 0;
    for (const r of data.rows) {
      if (r.type === 'income') inc += r.amount;
      else if (r.type === 'expense') exp += r.amount;
    }
    return { inc, exp };
  }, [data.rows]);

  const activeFilters = [source, categoryId, accountId, groupId, tag].filter(Boolean).length;

  const q = filterQuery.trim().toLowerCase();
  const shownTags = tags.filter(x => x.toLowerCase().includes(q.replace(/^#+/, '')));
  // The picked account stays visible even when the shared search only matches a category.
  const shownAccs = q ? data.accs.filter((a) => a.id === accountId || a.name.toLowerCase().includes(q)) : data.accs;
  const closeFilters = () => {
    setFiltersOpen(false);
    setFilterQuery('');
    setTagLimit(12);
  };

  const onLong = (x: TxnView) => {
    const toMove = () => router.push({ pathname: '/move', params: { txn: x.id } });
    // an entry of a feature (loan, PF, split, pocket, reminder, bill): open it there, or undo the move
    if (owned(x) && !x.id.startsWith('cemi-')) {
      return Alert.alert(x.merchant || x.category_name || 'Transaction', fmt(x.amount), [
        { text: 'Open', onPress: () => edit(x) },
        { text: 'Undo move…', onPress: toMove },
        ...(Platform.OS === 'android' ? [] : [{ text: 'Cancel', style: 'cancel' as const }]),
      ], { cancelable: true });
    }
    if (managedTxnRoute(x)) return edit(x);
    // tapping a row edits it, so an entry that can belong to another feature offers Move here instead (Android: 3 buttons)
    const movable = (moveTargets(x, data.accs.find((a) => a.id === x.account_id)?.type ?? null)?.length ?? 0) > 0;
    Alert.alert(x.merchant || x.category_name || 'Transaction', fmt(x.amount), [
      movable
        ? { text: 'Move to…', onPress: toMove }
        : { text: 'Edit', onPress: () => edit(x) },
      ...(x.recurring_id || x.lending_id || x.id.startsWith('pocket-') ? [] : [{
        text: 'Duplicate',
        onPress: async () => {
          await duplicateTxn(db, x.id);
          toast('Duplicated for today');
        },
      }]),
      { text: 'Delete', style: 'destructive', onPress: () => confirmDelete(x) },
      ...(Platform.OS === 'android' ? [] : [{ text: 'Cancel', style: 'cancel' as const }]),
    ], { cancelable: true });
  };

  const edit = (x: TxnView) => router.push(managedTxnRoute(x) ?? { pathname: '/transaction/[id]', params: { id: x.id } });

  /** Always asks first: a swipe alone never deletes. */
  const confirmDelete = (x: TxnView) => {
    if (managedTxnRoute(x)) return edit(x);
    Alert.alert(
      'Delete this transaction?',
      `${x.merchant || x.category_name || 'Transaction'} · ${fmt(x.amount)}${x.sms_hash ? '\nThis bank SMS will not be imported again.' : ''}${
        x.lending_id ? (x.id === 'lend-' + x.lending_id ? '\nThe money reminder stays, without taking money from your balance.' : '\nThis amount becomes due again in Money reminders.') : ''
      }${x.recurring_id ? '\nThis removes a bill payment and may reopen the bill or EMI.' : ''}${x.id.startsWith('pocket-') ? '\nThe matching Pocket entry will also be removed.' : ''}`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => remove(x) },
      ],
    );
  };

  const remove = async (x: TxnView) => {
    const bill = await deleteTxn(db, x.id);
    await syncBillReminder(db, bill);
    if (x.lending_id) await syncLendReminder(db, x.lending_id);
    toast(bill ? 'Deleted · due again in Bills' : 'Deleted');
  };

  const swipeTipSeen = useSettings((x) => x.swipeTipSeen);
  const setSetting = useSettings((x) => x.set);

  // Stable handlers, so scrolling doesn't re-render every row.
  const latest = useRef({ edit, confirmDelete, onLong, onOpen: () => {} });
  useLayoutEffect(() => {
    latest.current = {
      edit,
      confirmDelete,
      onLong,
      onOpen: () => {
        if (!swipeTipSeen) setSetting(db, 'swipeTipSeen', true);
      },
    };
  });
  const onEditRow = useCallback((x: TxnView) => latest.current.edit(x), []);
  const onDeleteRow = useCallback((x: TxnView) => latest.current.confirmDelete(x), []);
  const onLongRow = useCallback((x: TxnView) => latest.current.onLong(x), []);
  const onOpenRow = useCallback(() => latest.current.onOpen(), []);
  const onTag = useCallback((value: string) => {
    setTag(current => current?.toLowerCase() === value.toLowerCase() ? undefined : value);
    closeOpenRow();
  }, []);

  const onExport = async () => {
    try {
      const n = await exportTransactionsCsv(db, filter, range === 'month' ? periodSlug(period) : 'all');
      toast(`Exported ${n} rows`);
    } catch (e) {
      toast(`Export failed: ${(e as Error).message}`, 'error');
    }
  };

  const insets = useSafeAreaInsets();
  const pull = usePullRefresh(insets.top + 8);

  return (
    <View style={{ flex: 1, backgroundColor: t.bg }}>
      <Backdrop />
      <GradientHeader
        title="Activity"
        subtitle={`${data.rows.length} transaction${data.rows.length === 1 ? '' : 's'}`}
        right={
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <HeaderIconButton icon="file-delimited-outline" onPress={onExport} />
            <HeaderIconButton icon="filter-variant" badge={activeFilters || undefined} onPress={() => setFiltersOpen(true)} />
          </View>
        }
      >
        {range === 'month' ? (
          <PeriodPicker period={period} onChange={setPeriod} light />
        ) : null}
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
          <View style={{ flex: 1, minWidth: 0, backgroundColor: 'rgba(255,255,255,0.16)', borderRadius: 16, padding: 10 }}>
            <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 11.5 }}>In</Text>
            <Text style={{ color: '#fff', fontWeight: '800', fontSize: 16 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>{fmt(totals.inc)}</Text>
          </View>
          <View style={{ flex: 1, minWidth: 0, backgroundColor: 'rgba(255,255,255,0.16)', borderRadius: 16, padding: 10 }}>
            <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 11.5 }}>Out</Text>
            <Text style={{ color: '#fff', fontWeight: '800', fontSize: 16 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>{fmt(totals.exp)}</Text>
          </View>
          <View style={{ flex: 1, minWidth: 0, backgroundColor: 'rgba(255,255,255,0.16)', borderRadius: 16, padding: 10 }}>
            <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 11.5 }}>Net</Text>
            <Text style={{ color: '#fff', fontWeight: '800', fontSize: 16 }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>{fmt(totals.inc - totals.exp, { sign: true })}</Text>
          </View>
        </View>
      </GradientHeader>

      <View style={[contentColumn, { paddingHorizontal: 16, paddingTop: 12, gap: 10 }]}>
        <Input icon="magnify" placeholder="Merchant, tag, category, note or amount" value={search} onChangeText={setSearch} returnKeyType="search" />
        <ChipRow>
          {tag && <Chip label={`#${tag}`} icon="close" selected onPress={() => setTag(undefined)} />}
          {/* one account picked (Filters or a Home account tile): tap to clear */}
          {accountId ? (
            <Chip label={data.accs.find((a) => a.id === accountId)?.name ?? 'Account'} icon="close" color={data.accs.find((a) => a.id === accountId)?.color} selected onPress={() => setAccountId(undefined)} />
          ) : null}
          <Chip label={range === 'month' ? 'This period' : 'All time'} icon="calendar-range" selected onPress={() => setRange(range === 'month' ? 'all' : 'month')} />
          {(['all', 'expense', 'income', 'transfer'] as const).map((k) => (
            <Chip
              key={k}
              label={k === 'all' ? 'All' : k[0].toUpperCase() + k.slice(1)}
              selected={type === k}
              color={k === 'income' ? t.income : k === 'expense' ? t.expense : k === 'transfer' ? t.transfer : undefined}
              onPress={() => setType(k)}
            />
          ))}
          <Chip label="From SMS" icon="message-processing-outline" selected={source === 'sms'} onPress={() => setSource(source === 'sms' ? undefined : 'sms')} />
        </ChipRow>
      </View>

      <SectionList
        sections={sections}
        keyExtractor={(x) => x.id}
        style={{ flex: 1 }}
        contentContainerStyle={[contentColumn, { paddingHorizontal: 16, paddingBottom: TAB_BAR_SPACE }]}
        stickySectionHeadersEnabled={false}
        refreshControl={pull.control}
        onScrollBeginDrag={closeOpenRow}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={11}
        removeClippedSubviews
        renderSectionHeader={({ section }) => (
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingTop: 14, paddingBottom: 4 }}>
            <T v="small" style={{ fontWeight: '700' }}>
              {section.title}
            </T>
            <T v="small" color={section.net >= 0 ? t.income : t.expense}>
              {fmt(section.net, { sign: true })}
            </T>
          </View>
        )}
        ListHeaderComponent={
          !swipeTipSeen && data.rows.length ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 10 }}>
              <Icon name="gesture-swipe-left" size={16} color={t.textMuted} />
              <T v="tiny" style={{ flex: 1 }}>
                Tip: swipe a transaction left to edit or delete it
              </T>
            </View>
          ) : undefined
        }
        renderItem={({ item }) => <TxnItem item={item} t={t} onEdit={onEditRow} onDelete={onDeleteRow} onLong={onLongRow} onOpen={onOpenRow} onTag={onTag} />}
        ListEmptyComponent={
          <EmptyState icon="text-search" title="Nothing here" subtitle={search ? 'No match for your search.' : 'No transactions in this period.'} action="Add transaction" onAction={() => router.push('/transaction/new')} />
        }
      />

      <Sheet visible={filtersOpen} onClose={closeFilters} title="Filters">
        <Input icon="magnify" placeholder="Search tags, categories or accounts" value={filterQuery} onChangeText={value => { setFilterQuery(value); setTagLimit(12); }} returnKeyType="search" />
        {tags.length || tag ? <>
          <T v="label">Tags</T>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {tag && <Chip label={`#${tag}`} icon="close" selected onPress={() => setTag(undefined)} />}
            {shownTags.slice(0, tagLimit).filter(value => value.toLowerCase() !== tag?.toLowerCase()).map(value =>
              <Chip key={value} label={`#${value}`} onPress={() => setTag(value)} />)}
            {shownTags.length > tagLimit && <Chip label="More" onPress={() => setTagLimit(n => n + 12)} />}
          </View>
        </> : null}
        <T v="label">Category</T>
        {filtersOpen && <CategoryGrid key={q} categories={data.cats} value={categoryId ?? null}
          search={q} onChange={setCategoryId} onClear={() => setCategoryId(undefined)} />}
        <T v="label">Account</T>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <Chip label="Any" selected={!accountId} onPress={() => setAccountId(undefined)} />
          {q && !shownAccs.length ? <T v="small">{`No account matches "${filterQuery.trim()}"`}</T> : null}
          {shownAccs.map((a) => (
            <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={accountId === a.id} onPress={() => setAccountId(a.id)} />
          ))}
        </View>
        {data.groups.length ? <>
          <T v="label">Account group</T>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <Chip label="Any" selected={!groupId} onPress={() => setGroupId(undefined)} />
            {data.groups.map((g) => (
              <Chip key={g.id} label={g.name} color={g.color} selected={groupId === g.id} onPress={() => setGroupId(g.id)} />
            ))}
          </View>
        </> : null}
        <T v="label">Source</T>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {([undefined, 'manual', 'sms', 'recurring'] as const).map((s) => (
            <Chip key={s ?? 'any'} label={s ? s[0].toUpperCase() + s.slice(1) : 'Any'} selected={source === s} onPress={() => setSource(s)} />
          ))}
        </View>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button
            title="Clear"
            variant="secondary"
            style={{ flex: 1 }}
            onPress={() => {
              setFilterQuery('');
              setCategoryId(undefined);
              setAccountId(undefined);
              setGroupId(undefined);
              setTag(undefined);
              setSource(undefined);
              setType('all');
            }}
          />
          <Button title="Apply" style={{ flex: 1 }} onPress={closeFilters} />
        </View>
      </Sheet>
      {pull.bubble}
    </View>
  );
}

type ItemProps = {
  item: TxnView;
  t: Theme;
  onEdit: (x: TxnView) => void;
  onDelete: (x: TxnView) => void;
  onLong: (x: TxnView) => void;
  onOpen: () => void;
  onTag: (tag: string) => void;
};

/** One swipeable transaction; memo'd so only changed rows re-render. */
const TxnItem = memo(function TxnItem({ item, t, onEdit, onDelete, onLong, onOpen, onTag }: ItemProps) {
  const managed = managedTxnRoute(item);
  return (
    <SwipeRow
      style={{ marginBottom: 8 }}
      onOpen={onOpen}
      actions={managed ? [{ key: 'open', label: 'Open', icon: 'open-in-new', color: t.primary, onPress: () => onEdit(item) }] : [
        { key: 'edit', label: 'Edit', icon: 'pencil-outline', color: t.primary, onPress: () => onEdit(item) },
        { key: 'delete', label: 'Delete', icon: 'trash-can-outline', color: t.expense, onPress: () => onDelete(item) },
      ]}
    >
      {(guard) => (
        <View style={{ backgroundColor: t.card, borderRadius: 18, paddingHorizontal: 12, borderWidth: StyleSheet.hairlineWidth * 2, borderColor: t.glassBorder }}>
          <TxnRow t={item} onPress={guard(() => onEdit(item))} onLongPress={guard(() => onLong(item))} onTag={value => guard(() => onTag(value))()} />
        </View>
      )}
    </SwipeRow>
  );
});
