// Exercise the app's auth and access gate with simulated native modules. No live accounts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileFunction } from 'node:vm';
import ts from 'typescript';
import React from 'react';

const flush = () => new Promise(resolve => setImmediate(resolve));
const user = { id: 'google-user', email: 'demo@example.org' };

function phone(storage = new Map([['install', 'phone-one']])) {
  const s = { status: 'approved', online: true, checks: 0, scopes: [], storage };
  const db = { execAsync: async () => {}, runAsync: async () => {}, getFirstAsync: async () => ({ name: 'install' }) };
  const identity = () => ({ user, scopes: s.scopes, idToken: 'test-id' });
  const success = () => ({ type: 'success', data: identity() });
  const google = {
    configure: config => { s.requested = config.scopes; },
    hasPlayServices: async () => true, hasPreviousSignIn: () => true,
    signIn: success, signInSilently: success, getCurrentUser: identity,
    signOut: async () => {}, getTokens: () => ({ accessToken: 'test-drive' }),
    addScopes: ({ scopes }) => { s.scopes = scopes; return success(); },
  };
  const client = {
    auth: { signInWithIdToken: () => ({ data: { session: { expires_at: Date.now() / 1000 + 3600 }, user } }) },
    rpc: async method => {
      if (method === 'leave_device') return {};
      assert.equal(method, 'check_device');
      s.checks++;
      if (s.error) return { error: s.error, status: s.error.status };
      return { data: { id: 'registered', status: s.status, admin: true, presence_id: 'beat' } };
    },
    channel: () => ({ on: (_, __, fn) => { s.realtime = fn; return { subscribe() {} }; } }),
    removeAllChannels() {}, realtime: { disconnect() {} },
  };
  const modules = {
    react: { ...React, useRef: current => ({ current }), useEffect: fn => { s.unmount = fn(); },
      useState: value => [value, next => { if (value === null) s.access = next; }] },
    'react-native': { Platform: { OS: 'android' }, TurboModuleRegistry: { get: () => true },
      AppState: { currentState: 'active', addEventListener: (_, fn) => { s.app = fn; return { remove() {} }; } } },
    'expo-network': {
      getNetworkStateAsync: async () => ({ isConnected: s.online }),
      addNetworkStateListener: fn => {
        s.network = online => { s.online = online; fn({ isConnected: online, isInternetReachable: online }); };
        return { remove() {} };
      },
    },
    'expo-crypto': { randomUUID: () => 'uuid' },
    'expo-secure-store': {
      getItemAsync: async key => storage.get(key), setItemAsync: async (key, value) => storage.set(key, value),
      deleteItemAsync: async key => storage.delete(key),
    },
    'expo-sqlite': { useSQLiteContext: () => db },
    '@/db/localOwner': { bindApprovedOwner: async (_db, id) => { s.bound = id; } },
    '@/store/settings': { useSettings: { getState: () => ({ userName: 'Demo' }) } },
    '@react-native-google-signin/google-signin': { GoogleSignin: google, isSuccessResponse: r => r.type === 'success' },
    '@supabase/supabase-js': { createClient: () => client },
    '@/theme': { useTheme: () => ({}) },
  };
  const load = fileName => {
    const code = ts.transpileModule(readFileSync(fileName, 'utf8'), { fileName, compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true,
    } }).outputText;
    const result = {};
    const env = { EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'test', EXPO_PUBLIC_SUPABASE_URL: 'https://example.invalid', EXPO_PUBLIC_SUPABASE_KEY: 'test' };
    compileFunction(code, ['require', 'exports', 'process'])(key => modules[key] ?? {}, result, { env });
    return result;
  };
  modules['./offlineApproval'] = load('src/lib/offlineApproval.ts');
  s.google = modules['./google'] = modules['@/lib/google'] = load('src/lib/google.ts');
  modules['@/lib/deviceAccess'] = load('src/lib/deviceAccess.ts');
  const { DeviceGate } = load('src/components/DeviceGate.tsx');
  s.start = async (online, account = user) => {
    s.online = online;
    DeviceGate({ user: account, onBlocked() {} });
    await flush();
  };
  return s;
}

test('Basic Google login requests no Drive scope and backup requires explicit consent', async () => {
  const s = phone();
  await s.google.googleSignIn();
  assert.deepEqual(s.requested, []);
  assert.equal(await s.google.googleIdentityToken(user.id), 'test-id');
  await assert.rejects(s.google.googleAccessToken(user.id), /Connect Google Drive/);
  await s.google.connectDrive(user.id);
  assert.deepEqual(s.scopes, [s.google.DRIVE_SCOPE]);
  assert.equal(await s.google.googleAccessToken(user.id), 'test-drive');
  await assert.rejects(s.google.googleAccessToken('other'));
});

test('Approved phone goes offline, survives restart and loses local access when locked on reconnect', async t => {
  const a = phone();
  t.after(() => a.unmount());
  await a.start(true);
  assert.equal(a.bound, user.id);
  assert.equal(a.access.device.admin, true);
  a.network(false);
  await flush();
  assert.equal(a.access.offline, true);
  assert.equal(a.access.device.admin, false);
  assert.equal(a.checks, 1);
  a.unmount();
  const b = phone(a.storage);
  t.after(() => b.unmount());
  await b.start(false);
  assert.equal(b.access.device.status, 'approved');
  b.app('background');
  b.app('active');
  await flush();
  assert.equal(b.checks, 0);
  b.status = 'locked';
  b.network(true);
  await flush();
  assert.equal(b.access.device.status, 'locked');
  b.network(false);
  await flush();
  assert.equal(b.access, null);
});

test('No cached access on first use, pending approval, different accounts, other installs or sign-out', async t => {
  const s = phone();
  t.after(() => s.unmount());
  await s.start(false);
  assert.equal(s.access, null);
  s.status = 'pending';
  s.network(true);
  await flush();
  assert.equal(s.access.device.status, 'pending');
  s.network(false);
  await flush();
  assert.equal(s.access, null);
  s.status = 'approved';
  s.network(true);
  await flush();
  for (const [id, installation] of [['other', 'phone-one'], [user.id, 'phone-two']]) {
    const other = phone(new Map(s.storage).set('install', installation));
    t.after(() => other.unmount());
    await other.start(false, { ...user, id });
    assert.equal(other.access, null);
  }
  await s.google.googleSignOut();
  s.network(false);
  await flush();
  assert.equal(s.access, null);
});

test('Online failures cannot fall back to cached access after an explicit lock event', async t => {
  const s = phone();
  t.after(() => s.unmount());
  await s.start(true);
  s.error = { message: 'denied' };
  s.realtime({ new: { status: 'locked' } });
  await flush();
  assert.equal(s.access, null);
  s.network(false);
  await flush();
  assert.equal(s.access, null);
});

test('A rejected online session cannot reopen by toggling airplane mode', async t => {
  const s = phone();
  t.after(() => s.unmount());
  await s.start(true);
  s.network(false);
  await flush();
  assert.ok(s.access.offline);
  s.error = { status: 403 };
  s.network(true);
  await flush();
  assert.equal(s.access, null);
  s.network(false);
  await flush();
  assert.equal(s.access, null);
});
