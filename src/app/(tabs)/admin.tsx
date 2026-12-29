import React, { useCallback, useRef, useState } from 'react';
import { Alert, AppState, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import dayjs from 'dayjs';
import { Button, Card, GradientHeader, Screen, T } from '@/components/ui';
import { useAccess } from '@/components/DeviceGate';
import type { Entry } from '@/lib/deviceAccess';
import { useTheme } from '@/theme';

export default function Admin() {
  const access = useAccess();
  const t = useTheme();
  const session = access?.device.admin ? access.session : undefined;
  const [rows, setRows] = useState<Entry[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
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
  const live = !error && !loading && rows.length > 0 && rows.every(row => typeof row.online === 'boolean');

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
  return <Screen padded={false} scrim refreshable={false}>
    <GradientHeader title="Admin" subtitle="Device approvals and activity" />
    <View style={{ padding: 16, gap: 14 }}>
      <T v="h2">{rows.length} user {rows.length === 1 ? 'installation' : 'installations'}{live ? ' · ' + rows.filter(r => r.online).length + ' online' : ''}</T>
      <T v="muted">{rows.filter(r => r.status === 'pending').length} pending · {rows.filter(r => r.status === 'approved').length} approved · {rows.filter(r => r.status === 'locked').length} locked</T>
      {live && <T v="small">Online means the app recently checked in. Refreshes every 10 seconds.</T>}
      <Button title="Refresh devices" variant="secondary" icon="refresh" loading={busy} onPress={() => refresh.current()} />
      {error ? <T>{error}</T> : !busy && !rows.length ? <T>No device requests yet.</T> : null}
      {rows.map(row => <Card key={row.id} style={{ gap: 10 }}>
        <T v="label">{row.email}</T>
        <T v="label" color={live && row.online ? t.income : t.textMuted}>{live ? row.online ? '● Online' : '○ Offline' : loading ? 'Checking status…' : 'Status unavailable'}</T>
        <T>{row.platform} · {row.id.slice(0, 8)} · {row.status.toUpperCase()}</T>
        <T v="small">First login · {row.first_login_at ? dayjs(row.first_login_at).format('D MMM YYYY, h:mm A') : 'Unavailable'}</T>
        <T v="small">Last check-in · {dayjs(row.last_seen).format('D MMM YYYY, h:mm A')}</T>
        <T v="small">{row.city ? 'Shared city · ' + row.city + ' · ' + dayjs(row.city_at).format('D MMM YYYY, h:mm A') : 'City not shared'}</T>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          {row.status !== 'approved' && <Button small disabled={busy || !!error} title={row.status === 'locked' ? 'Unlock' : 'Approve'} icon="check" onPress={() => decide(row, false)} />}
          {row.status !== 'locked' && <Button small disabled={busy || !!error} title="Lock" variant="danger" icon="lock" onPress={() => decide(row, true)} />}
        </View>
      </Card>)}
    </View>
  </Screen>;
}
