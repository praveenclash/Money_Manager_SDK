import 'react-native-url-polyfill/auto';
import { createClient } from '@supabase/supabase-js';
import { Platform } from 'react-native';
import { randomUUID } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import type { SQLiteDatabase } from 'expo-sqlite';
import { googleIdentityToken, type GoogleUser } from './google';
import { clearOfflineApproval, readApproval, rememberApproval } from './offlineApproval';

export type Status = 'pending' | 'approved' | 'locked';
export type Device = { id: string; status: Status; admin: boolean; city: string | null; first_login_at?: string };
export type Entry = Omit<Device, 'admin'> & {
  email: string; platform: string; last_seen: string; city_at: string | null;
  first_login_at?: string; online?: boolean;
};

// A fresh database gets a fresh key name even if iOS retained an old Keychain item.
// Neither the key name nor its credential is part of a financial export.
async function credential(db: SQLiteDatabase) {
  await db.execAsync('CREATE TABLE IF NOT EXISTS access_key (slot INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  await db.runAsync('INSERT OR IGNORE INTO access_key VALUES (1,?)', 'install-' + randomUUID());
  const row = await db.getFirstAsync<{ name: string }>('SELECT name FROM access_key WHERE slot=1');
  if (!row) throw new Error('Installation unavailable');
  const saved = await SecureStore.getItemAsync(row.name);
  if (saved) return saved;
  const value = randomUUID();
  await SecureStore.setItemAsync(row.name, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
  return value;
}

export function deviceSession(db: SQLiteDatabase, user: GoogleUser) {
  const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
  const key = process.env.EXPO_PUBLIC_SUPABASE_KEY;
  if (!url || !key) throw new Error('Missing Supabase configuration');
  const client = createClient(url, key, {
    auth: { persistSession: false, detectSessionInUrl: false, autoRefreshToken: false },
  });
  let installation = '';
  let installing: Promise<string> | undefined;
  async function identify() {
    if (!installation) installation = await (installing ??= credential(db));
  }
  let expires = 0;
  let watching = '';
  let disposed = false;
  let heartbeat: string | undefined;
  let generation = 0;
  async function leave(id?: string) {
    if (!id) return;
    try {
      await client.rpc('leave_device', { installation, heartbeat: id });
    } catch {
      // If the phone is offline or suspended, the server expires the last check-in.
    }
  }
  function pause() {
    generation++;
    void leave(heartbeat);
    heartbeat = undefined;
  }
  return {
    pause,
    async offline(): Promise<Device | null> {
      await identify();
      const id = await readApproval(user, installation);
      return id && !disposed ? { id, status: 'approved', admin: false, city: null } : null;
    },
    async check(onStatus: (status: string) => void, sharedCity?: string) {
      const current = generation;
      await identify();
      if (Date.now() >= expires) {
        const token = await googleIdentityToken(user.id);
        const { data, error } = await client.auth.signInWithIdToken({ provider: 'google', token });
        if (error || !data.session || data.user?.email?.toLowerCase() !== user.email.toLowerCase()) {
          if (current === generation && (!error || [400, 401, 403].includes(error.status ?? 0))) {
            await clearOfflineApproval().catch(() => {});
          }
          throw new Error('Google verification failed');
        }
        expires = (data.session.expires_at ?? 0) * 1000 - 60000;
      }
      if (disposed || current !== generation) throw new Error('Closed');
      const { data, error, status } = await client.rpc('check_device', {
        installation, os_name: Platform.OS, shared_city: sharedCity ?? null,
      });
      if (current !== generation) {
        void leave(data?.presence_id);
        throw new Error('Check cancelled');
      }
      if (status === 401 || status === 403 || error?.code === 'P0001') {
        await clearOfflineApproval().catch(() => {});
        throw new Error('Approval denied');
      }
      if (error || !data?.id || !['approved', 'pending', 'locked'].includes(data.status) ||
          typeof data.admin !== 'boolean') throw new Error('Approval unavailable');
      heartbeat = data.presence_id;
      if (data.status === 'approved') {
        await rememberApproval(user, installation, data.id).catch(() => {});
      } else {
        await clearOfflineApproval().catch(() => {});
      }
      if (current !== generation) throw new Error('Check cancelled');
      if (watching !== data.id) {
        watching = data.id;
        client.channel('approval-' + watching).on('postgres_changes', {
          event: 'UPDATE', schema: 'public', table: 'app_devices', filter: 'id=eq.' + watching,
        }, (event) => {
          if (disposed) return;
          if (event.new.status !== 'approved') void clearOfflineApproval().catch(() => {});
          onStatus(event.new.status);
        }).subscribe();
      }
      return data as Device;
    },
    async list(signal: AbortSignal): Promise<Entry[]> {
      const { data, error } = await client.rpc('list_devices', { installation }).abortSignal(signal);
      if (error || !Array.isArray(data)) throw new Error('Cannot load devices');
      return data;
    },
    async decide(row: Entry, decision: 'approved' | 'locked') {
      const { error } = await client.rpc('manage_device', { installation, target: row.id, decision, expected: row.status });
      if (error) throw new Error('Update failed');
    },
    close() {
      disposed = true;
      pause();
      void client.removeAllChannels();
      client.realtime.disconnect();
    },
  };
}
