import React, { useCallback, useRef, useState } from 'react';
import { Alert, AppState, Pressable, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import dayjs from 'dayjs';
import { Button, Card, Chip, ChipRow, EmptyState, GradientHeader, Icon, Input, Screen, T } from '@/components/ui';
import { useAccess } from '@/components/DeviceGate';
import type { Entry } from '@/lib/deviceAccess';
import { useTheme, withAlpha } from '@/theme';

type Filter = 'all' | 'pending' | 'approved' | 'locked' | 'online';
// clock for "last seen 5 min ago" (read when the list renders, not inside a pure calculation)
const clock = () => Date.now();
const ORDER: Record<string, number> = { pending: 0, approved: 1, locked: 2 };

/** "just now", "5 min ago", "3 h ago", "2 days ago", else the date. */
function ago(iso: string | null | undefined, now: number) {
  if (!iso) return 'never';
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return 'unknown';
  if (ms < 60_000) return 'just now';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h ago`;
  if (ms < 7 * 86_400_000) return `${Math.floor(ms / 86_400_000)} day${ms < 2 * 86_400_000 ? '' : 's'} ago`;
  return dayjs(iso).format('D MMM YYYY');
}
const platformIcon = (p: string) => (/android/i.test(p) ? 'android' : /ios|iphone|ipad/i.test(p) ? 'apple' : /web/i.test(p) ? 'web' : 'cellphone');

/**
 * Admin: every installation that asked for access. Summary tiles (tap to filter), search by email, pending first;
 * each device shows who, which phone, online / last seen, first login and shared city, with Approve / Lock / Unlock.
 */
export default function Admin() {
  const access = useAccess();
  const t = useTheme();
  const session = access?.device.admin ? access.session : undefined;
  const [rows, setRows] = useState<Entry[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const busy = loading || saving;
  const refresh = useRef<() => void>(() => {});
  useFocusEffect(useCallback(() => {
    if (!session) return;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const stop = () => {
      clearTimeout(timer);
      request?.abort();
      request = undefined;
    };
    const load = async (silent = false) => {
      stop();
      if (AppState.currentState === 'background') return;
      const controller = new AbortController();
      request = controller;
      if (!silent) setLoading(true);
      const deadline = setTimeout(() => controller.abort(), 12000);
      try {
        const devices = await session.list(controller.signal);
        if (request !== controller) return;
        setRows(devices);
        setError('');
      } catch {
        if (request === controller) setError('Could not load devices. Retrying automatically.');
      } finally {
        clearTimeout(deadline);
        if (request === controller) {
          request = undefined;
          setLoading(false);
          timer = setTimeout(() => void load(true), 10000);
        }
      }
    };
    refresh.current = () => void load();
    const app = AppState.addEventListener('change', state => {
      if (state === 'background') stop();
      if (state === 'active') refresh.current();
    });
    refresh.current();
    return () => {
      refresh.current = () => {};
      stop();
      app.remove();
    };
  }, [session]));
  if (!session) return null;
  const live = !error && rows.length > 0 && rows.every(row => typeof row.online === 'boolean');
  const now = clock();

  const decide = (row: Entry, lock: boolean) => {
    const action = lock ? 'Lock' : row.status === 'locked' ? 'Unlock' : 'Approve';
    Alert.alert(action + ' app access?', row.email + ' · ' + row.platform + ' · ' + row.id.slice(0, 8), [
      { text: 'Cancel', style: 'cancel' },
      { text: action, style: lock ? 'destructive' : 'default', onPress: async () => {
        setSaving(true);
        try {
          await session.decide(row, lock ? 'locked' : 'approved');
        } catch {
          Alert.alert('Could not confirm change', 'Check the latest device status and try again.');
        } finally { setSaving(false); refresh.current(); }
      } },
    ]);
  };

  const count = (f: Filter) => (f === 'all' ? rows.length : f === 'online' ? rows.filter(r => r.online).length : rows.filter(r => r.status === f).length);
  const statusColor = (s: string) => (s === 'approved' ? t.income : s === 'locked' ? t.danger : t.warning);
  const search = q.trim().toLowerCase();
  const shown = rows
    .filter(r => (filter === 'all' ? true : filter === 'online' ? r.online : r.status === filter))
    .filter(r => !search || r.email.toLowerCase().includes(search) || r.id.toLowerCase().startsWith(search))
    .sort((a, b) => (ORDER[a.status] ?? 3) - (ORDER[b.status] ?? 3) || Number(!!b.online) - Number(!!a.online) || Date.parse(b.last_seen) - Date.parse(a.last_seen));

  const tiles: { key: Filter; label: string; icon: string; color: string }[] = [
    { key: 'all', label: 'Installations', icon: 'cellphone-link', color: t.primary },
    { key: 'online', label: 'Online now', icon: 'access-point', color: t.income },
    { key: 'pending', label: 'Pending', icon: 'timer-sand', color: t.warning },
    { key: 'locked', label: 'Locked', icon: 'lock-outline', color: t.danger },
  ];

  return <Screen padded={false} scrim refreshable={false}>
    <GradientHeader title="Admin" subtitle="Device approvals and activity" />
    <View style={{ padding: 16, gap: 14 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
        {tiles.map(tile => {
          const on = filter === tile.key;
          const value = tile.key === 'online' && !live ? '–' : String(count(tile.key));
          return <Pressable key={tile.key} onPress={() => setFilter(on && tile.key !== 'all' ? 'all' : tile.key)} accessibilityLabel={`${tile.label}: ${value}`}
            style={{ flexBasis: '47%', flexGrow: 1, padding: 14, borderRadius: 20, gap: 6, backgroundColor: on ? withAlpha(tile.color, 0.16) : t.card, borderWidth: 1.5, borderColor: on ? tile.color : t.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View style={{ width: 30, height: 30, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: withAlpha(tile.color, 0.15) }}>
                <Icon name={tile.icon} size={17} color={tile.color} />
              </View>
              <T v="small" style={{ flex: 1 }} numberOfLines={1}>{tile.label}</T>
            </View>
            <T v="h2" color={tile.key === 'all' ? t.text : tile.color}>{value}</T>
          </Pressable>;
        })}
      </View>

      {error ? <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: withAlpha(t.danger, 0.1) }}>
        <Icon name="wifi-alert" size={20} color={t.danger} />
        <T v="small" color={t.danger} style={{ flex: 1 }}>{error}</T>
        <Button small title="Retry" variant="secondary" loading={loading} onPress={() => refresh.current()} />
      </Card> : null}

      <Input icon="magnify" placeholder="Search email or device code" value={q} onChangeText={setQ} autoCapitalize="none" />
      <ChipRow>
        {(['all', 'pending', 'approved', 'locked', 'online'] as Filter[]).map(f =>
          <Chip key={f} label={`${f === 'all' ? 'All' : f[0].toUpperCase() + f.slice(1)} · ${f === 'online' && !live ? '–' : count(f)}`} selected={filter === f} onPress={() => setFilter(f)} />)}
      </ChipRow>

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: live ? t.income : t.textMuted }} />
        <T v="tiny" style={{ flex: 1 }}>{loading && !rows.length ? 'Loading devices…' : live ? 'Live · refreshes every 10 seconds. Online = checked in recently.' : 'Status will update when the server answers.'}</T>
        <Pressable onPress={() => refresh.current()} hitSlop={8} accessibilityLabel="Refresh devices" disabled={busy}>
          <Icon name="refresh" size={18} color={busy ? t.textMuted : t.primary} />
        </Pressable>
      </View>

      {!busy && !error && !rows.length ? <EmptyState icon="cellphone-check" title="No device requests yet" subtitle="New installations appear here to approve." /> : null}
      {rows.length > 0 && !shown.length ? <EmptyState icon="filter-off-outline" title="No devices match" subtitle="Change the filter or search." /> : null}

      {shown.map(row => {
        const color = statusColor(row.status);
        const online = live && row.online;
        return <Card key={row.id} style={{ gap: 12, borderLeftWidth: 4, borderLeftColor: color }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <View style={{ width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: withAlpha(color, 0.15) }}>
              <T v="label" color={color} style={{ fontSize: 18 }}>{(row.email[0] ?? '?').toUpperCase()}</T>
              {live ? <View style={{ position: 'absolute', right: 0, bottom: 0, width: 13, height: 13, borderRadius: 7, borderWidth: 2, borderColor: t.card, backgroundColor: online ? t.income : t.textMuted }} /> : null}
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <T v="label" numberOfLines={1}>{row.email}</T>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                <Icon name={platformIcon(row.platform)} size={13} color={t.textMuted} />
                <T v="tiny" numberOfLines={1}>{row.platform} · code {row.id.slice(0, 8)}</T>
              </View>
            </View>
            <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: withAlpha(color, 0.15) }}>
              <T v="tiny" color={color} style={{ fontWeight: '800', letterSpacing: 0.5 }}>{row.status.toUpperCase()}</T>
            </View>
          </View>

          <View style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: 8, padding: 10, borderRadius: 14, backgroundColor: withAlpha(t.text, 0.04) }}>
            {[
              { icon: online ? 'circle' : 'circle-outline', color: online ? t.income : t.textMuted, label: live ? (online ? 'Online now' : 'Offline') : loading ? 'Checking…' : 'Status unavailable', sub: `Last seen ${ago(row.last_seen, now)}` },
              { icon: 'login', color: t.primary, label: 'First login', sub: row.first_login_at ? dayjs(row.first_login_at).format('D MMM YYYY, h:mm A') : 'Unavailable' },
              { icon: 'map-marker-outline', color: row.city ? t.primary : t.textMuted, label: row.city ?? 'City not shared', sub: row.city && row.city_at ? `Shared ${ago(row.city_at, now)}` : 'Optional, shared by the user' },
            ].map(item => <View key={item.label + item.sub} style={{ width: '50%', flexDirection: 'row', gap: 6, paddingRight: 6 }}>
              <View style={{ marginTop: 2 }}><Icon name={item.icon} size={14} color={item.color} /></View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <T v="small" numberOfLines={1}>{item.label}</T>
                <T v="tiny" numberOfLines={1}>{item.sub}</T>
              </View>
            </View>)}
          </View>

          <View style={{ flexDirection: 'row', gap: 10 }}>
            {row.status !== 'approved' && <Button small style={{ flex: 1 }} disabled={busy || !!error} title={row.status === 'locked' ? 'Unlock' : 'Approve'} icon={row.status === 'locked' ? 'lock-open-variant-outline' : 'check'} onPress={() => decide(row, false)} />}
            {row.status !== 'locked' && <Button small style={{ flex: 1 }} disabled={busy || !!error} title="Lock" variant="danger" icon="lock" onPress={() => decide(row, true)} />}
          </View>
        </Card>;
      })}
    </View>
  </Screen>;
}
