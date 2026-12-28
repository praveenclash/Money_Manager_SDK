import React, { useCallback, useState } from 'react';
import { Alert, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import dayjs from 'dayjs';
import { Button, Card, GradientHeader, Screen, T } from '@/components/ui';
import { useAccess } from '@/components/DeviceGate';
import type { Entry } from '@/lib/deviceAccess';

export default function Admin() {
  const access = useAccess();
  const session = access?.device.admin ? access.session : undefined;
  const [rows, setRows] = useState<Entry[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    if (!session) return;
    setBusy(true);
    try {
      setRows(await session.list());
      setError('');
    } catch {
      setError('Could not load devices. Refresh to try again.');
    } finally { setBusy(false); }
  }, [session]);
  useFocusEffect(useCallback(() => { void load(); }, [load]));
  if (!session) return null;

  const decide = (row: Entry, lock: boolean) => {
    const action = lock ? 'Lock' : row.status === 'locked' ? 'Unlock' : 'Approve';
    Alert.alert(action + ' app access?', row.email + ' · ' + row.platform + ' · ' + row.id.slice(0, 8), [
      { text: 'Cancel', style: 'cancel' },
      { text: action, style: lock ? 'destructive' : 'default', onPress: async () => {
        setBusy(true);
        try {
          await session.decide(row, lock ? 'locked' : 'approved');
        } catch {
          Alert.alert('Could not confirm change', 'Check the latest device status and try again.');
        } finally { await load(); }
      } },
    ]);
  };
  return <Screen padded={false} scrim refreshable={false}>
    <GradientHeader title="Admin" subtitle="Device approvals" />
    <View style={{ padding: 16, gap: 14 }}>
      <T v="h2">{rows.length} user installations</T>
      <T v="muted">{rows.filter(r => r.status === 'pending').length} pending · {rows.filter(r => r.status === 'approved').length} approved · {rows.filter(r => r.status === 'locked').length} locked</T>
      <Button title="Refresh devices" variant="secondary" icon="refresh" loading={busy} onPress={load} />
      {error ? <T>{error}</T> : !busy && !rows.length ? <T>No device requests yet.</T> : null}
      {rows.map(row => <Card key={row.id} style={{ gap: 10 }}>
        <T v="label">{row.email}</T>
        <T>{row.platform} · {row.id.slice(0, 8)} · {row.status.toUpperCase()}</T>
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
