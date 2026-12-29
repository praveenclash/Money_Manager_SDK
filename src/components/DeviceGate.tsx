import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Linking, Modal, ScrollView, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import * as Network from 'expo-network';
import * as Location from 'expo-location';
import { deviceSession, type Device } from '@/lib/deviceAccess';
import { googleSignOut, type GoogleUser } from '@/lib/google';
import { useSettings } from '@/store/settings';
import { useTheme } from '@/theme';
import { Button, Card, T } from './ui';

type Access = { device: Device; session: ReturnType<typeof deviceSession>; refresh: (city?: string) => void };
const Context = createContext<Access | null>(null);
export const useAccess = () => useContext(Context);
const Verified = createContext(false);
export function WhenVerified({ children }: { children: React.ReactNode }) {
  return useContext(Verified) ? children : null;
}
const contact = 'praveenclash004@gmail.com';

export function CitySharing() {
  const access = useAccess();
  const [busy, setBusy] = useState(false);
  if (!access || access.device.admin) return null;
  const share = async () => {
    setBusy(true);
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (!permission.granted) return Alert.alert('City not shared', 'Sharing is optional. You can enable location in phone settings.');
      const { coords } = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Low });
      const [address] = await Location.reverseGeocodeAsync(coords);
      const city = address?.city || address?.subregion;
      if (!city) throw new Error();
      const name = [city, address.region, address.country].filter(Boolean).join(', ');
      Alert.alert('Share with admins?', name, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Share city', onPress: () => access.refresh(name) },
      ]);
    } catch {
      Alert.alert('City unavailable', 'Check location services and try again.');
    } finally { setBusy(false); }
  };
  return <Card style={{ gap: 8 }}>
    <T v="label">Optional city sharing</T>
    <T v="small">{access.device.city ? 'Last shared: ' + access.device.city : 'Share your city once to help admins identify this device. No coordinates or live tracking.'}</T>
    <Button small variant="secondary" icon="map-marker-outline" title={access.device.city ? 'Update city' : 'Share city'} loading={busy} onPress={share} />
    {access.device.city && <Button small variant="ghost" title="Remove shared city" onPress={() => access.refresh('')} />}
  </Card>;
}

export function DeviceGate({ user, children, onBlocked }: {
  user: GoogleUser; children: React.ReactNode; onBlocked: () => void;
}) {
  const db = useSQLiteContext();
  const t = useTheme();
  const [access, setAccess] = useState<Access | null>(null);
  const [checking, setChecking] = useState(true);
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    let session: Access['session'] | undefined;
    let active = AppState.currentState !== 'background';
    let stopped = false;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout>;
    let deadline: ReturnType<typeof setTimeout>;
    function invalidate() {
      revision++;
      clearTimeout(timer);
      clearTimeout(deadline);
    }
    function deny() {
      invalidate();
      session?.close();
      session = undefined;
      setAccess(null);
      setChecking(false);
      onBlocked();
      if (active) timer = setTimeout(() => check(), 15000);
    }
    function check(city?: string, cover = false) {
      if (stopped || !active) return;
      invalidate();
      const current = revision;
      if (cover) setChecking(true);
      deadline = setTimeout(deny, 12000);
      try {
        const api = session ??= deviceSession(db, user);
        api.check((status) => {
          if (stopped || !active || api !== session) return;
          if (status !== 'approved') {
            setChecking(true);
            onBlocked();
          }
          check();
        }, city).then((device) => {
          if (revision !== current) return;
          clearTimeout(deadline);
          setAccess({ device, session: api, refresh: (value) => check(value) });
          setChecking(false);
          if (device.status !== 'approved') onBlocked();
          timer = setTimeout(() => check(), 25000);
        }).catch(() => { if (revision === current) deny(); });
      } catch { deny(); }
    }
    retry.current = () => check(undefined, true);
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        active = false;
        invalidate();
        session?.pause();
        setChecking(true);
      } else if (state === 'active' && !active) {
        active = true;
        check(undefined, true);
      }
    });
    let offline = false;
    const network = Network.addNetworkStateListener((state) => {
      if (!active || stopped) return;
      if (state.isConnected === false || state.isInternetReachable === false) {
        offline = true;
        deny();
      } else if (offline) {
        offline = false;
        check(undefined, true);
      }
    });
    check();
    return () => {
      stopped = true;
      invalidate();
      session?.close();
      app.remove();
      network.remove();
    };
  }, [db, user, onBlocked]);

  const device = access?.device;
  const spinner = <View style={{ flex: 1, backgroundColor: t.bg, alignItems: 'center', justifyContent: 'center', gap: 12 }}>
    <ActivityIndicator color={t.primary} /><T>Verifying device…</T>
  </View>;
  if (device?.status === 'approved') return <Context.Provider value={access}>
    <Verified.Provider value={!checking}>{children}</Verified.Provider>
    {checking && <Modal visible animationType="none" onRequestClose={() => {}}>{spinner}</Modal>}
  </Context.Provider>;
  if (checking) return spinner;
  const email = () => Linking.openURL('mailto:' + contact + '?subject=' +
    encodeURIComponent('Money Manager access ' + (device?.id ?? ''))).catch(() => Alert.alert('Contact Admin', contact));
  return <Context.Provider value={access}>
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 28, paddingVertical: 60, gap: 14 }}>
      <T v="title">{!device ? 'Unable to verify access' : device.status === 'locked' ? 'App locked' : 'Waiting for approval'}</T>
      <T>{user.email}</T>
      <T v="muted">{device ? 'Contact Admin to enable this installation. Share the device code below.' : 'Check your internet connection and try again. If this continues, sign in again or contact the admin.'}</T>
      {device && <T v="label">Device code · {device.id.slice(0, 8)}</T>}
      <Button title="Retry" onPress={() => retry.current()} />
      <Button variant="secondary" title="Contact Admin" icon="email-outline" onPress={email} />
      <CitySharing />
      <Button variant="ghost" title="Sign out" onPress={async () => {
        await googleSignOut();
        await useSettings.getState().set(db, 'authUser', null);
      }} />
    </ScrollView>
  </Context.Provider>;
}
