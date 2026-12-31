import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Linking, Modal, ScrollView, View } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import * as Network from 'expo-network';
import * as Location from 'expo-location';
import { deviceSession, type Device } from '@/lib/deviceAccess';
import { googleSignOut, type GoogleUser } from '@/lib/google';
import { useSettings } from '@/store/settings';
import { bindApprovedOwner } from '@/db/localOwner';
import { useTheme } from '@/theme';
import { Button, Card, T } from './ui';

type Access = { device: Device; offline: boolean; checkedAt?: number; firstLoginAt?: number; session: ReturnType<typeof deviceSession>; refresh: (city?: string) => void };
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
  if (access.offline) return <T v="small">Offline · Device approval will be checked when you reconnect.</T>;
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
    // The last answer was "approved": later checks run quietly behind the app (no full-screen "Verifying device"),
    // and a slow or failed network does not lock the user out. Only the server saying it is not approved (or
    // refusing the Google login) does.
    let trusted = false;
    const DENIED = /Approval denied|Google verification failed/;
    function invalidate() {
      revision++;
      clearTimeout(timer);
      clearTimeout(deadline);
    }
    function deny() {
      trusted = false;
      invalidate();
      session?.close();
      session = undefined;
      setAccess(null);
      setChecking(false);
      onBlocked();
      if (active) timer = setTimeout(() => check(), 15000);
    }
    let offline = false;
    let checkedAt: number | undefined;
    let firstLoginAt: number | undefined;
    let bound = false;
    const disconnected = (state: Network.NetworkState) => state.isConnected === false || state.isInternetReachable === false;
    /** A passing network problem while approved: keep the app open and ask again soon. */
    function keep(current: number) {
      if (revision !== current) return;
      invalidate();
      if (active) timer = setTimeout(() => check(), 15000);
    }
    async function check(city?: string, cover = false, state?: Network.NetworkState) {
      if (stopped || !active) return;
      invalidate();
      const current = revision;
      if (cover && !trusted) setChecking(true);
      deadline = setTimeout(() => {
        if (revision !== current) return;
        if (trusted) keep(current);
        else deny();
      }, 12000);
      try {
        const networkState = state ?? await Network.getNetworkStateAsync();
        if (revision !== current) return;
        const wasOffline = offline;
        offline = disconnected(networkState);
        if (offline && !wasOffline) {
          session?.close();
          session = undefined;
        }
        const api = session ??= deviceSession(db, user);
        // Only a confirmed network outage may use a previous approval. A server
        // denial, auth error or timeout while connected must never grant access.
        const device = offline ? await api.offline() : await api.check((status) => {
          if (stopped || !active || api !== session) return;
          if (status !== 'approved') {
            trusted = false;
            setChecking(true);
            onBlocked();
          }
          check();
        }, city);
        if (revision !== current) return;
        if (!device) return deny();
        if (device.status === 'approved' && !bound) {
          await bindApprovedOwner(db, user.id);
          if (revision !== current) return;
          bound = true;
          if (!useSettings.getState().userName) {
            await useSettings.getState().set(db, 'userName', user.givenName ?? user.name ?? '');
            if (revision !== current) return;
          }
        }
        clearTimeout(deadline);
        if (!offline) {
          checkedAt = Date.now();
          const first = Date.parse(device.first_login_at ?? '');
          if (Number.isFinite(first)) firstLoginAt = first;
        }
        trusted = device.status === 'approved';
        setAccess({ device, offline, checkedAt, firstLoginAt, session: api, refresh: (value) => check(value) });
        setChecking(false);
        if (device.status !== 'approved') onBlocked();
        timer = setTimeout(() => check(), 25000);
      } catch (e) {
        if (revision !== current) return;
        if (trusted && !DENIED.test(String((e as Error)?.message ?? ''))) keep(current);
        else deny();
      }
    }
    retry.current = () => check(undefined, true);
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        active = false;
        invalidate();
        session?.pause();
      } else if (state === 'active' && !active) {
        active = true;
        check(undefined, true);
      }
    });
    const network = Network.addNetworkStateListener((state) => {
      if (!active || stopped) return;
      if (disconnected(state) !== offline) void check(undefined, true, state);
    });
    // Approved before with this account on this phone: open the app at once; the server check runs behind it and
    // locks the app if the admin has locked it (a lock also clears this saved approval).
    void (async () => {
      try {
        const api = (session ??= deviceSession(db, user));
        const saved = await api.offline();
        if (saved && !stopped && !trusted && revision === 0) {
          trusted = true;
          setAccess({ device: saved, offline: false, checkedAt, firstLoginAt, session: api, refresh: (value) => check(value) });
          setChecking(false);
        }
      } catch {
        // nothing saved: wait for the server as before
      }
      check();
    })();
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
      <T v="muted">{device ? 'Contact Admin to enable this installation. Share the device code below.' : 'Connect to the internet to verify this device. Offline access needs a previous approval for this account.'}</T>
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
