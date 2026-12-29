import * as SecureStore from 'expo-secure-store';
import type { GoogleUser } from './google';

// Device-only storage, outside SQLite and all exported backups. Never cache admin rights.
const key = 'offline-approval-v1';
let pending = Promise.resolve();
let current: string | null | undefined;

function save(value: string | null) {
  // Serialize a lock or sign-out behind any check-in already being persisted.
  const next = pending.then(async () => {
    if (value !== null && current === value) return;
    if (value === null) await SecureStore.deleteItemAsync(key);
    else await SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
    current = value;
  });
  pending = next.catch(() => { current = null; });
  return next;
}

export function clearOfflineApproval() {
  return save(null);
}

function owner(user: GoogleUser, installation: string) {
  return JSON.stringify([process.env.EXPO_PUBLIC_SUPABASE_URL, installation, user.id, user.email.toLowerCase()]);
}

export function rememberApproval(user: GoogleUser, installation: string, id: string) {
  return save(JSON.stringify({ owner: owner(user, installation), id }));
}

export async function readApproval(user: GoogleUser, installation: string): Promise<string | null> {
  await pending;
  if (current === null) return null;
  const raw = await SecureStore.getItemAsync(key);
  if (!raw) return null;
  const saved = JSON.parse(raw);
  return saved?.owner === owner(user, installation) && typeof saved.id === 'string' && saved.id ? saved.id : null;
}
