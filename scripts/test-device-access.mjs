// Run with @electric-sql/pglite in an isolated test directory. No live accounts.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const db = new PGlite();
await db.exec(`
  create role anon;
  create role authenticated;
  create publication supabase_realtime;
  create schema auth;
  create table auth.users(id uuid primary key);
  create table auth.identities(user_id uuid,provider text,identity_data jsonb);
  create function auth.uid() returns uuid language sql as $$select current_setting('test.uid')::uuid$$;
  create function auth.jwt() returns jsonb language sql as $$select current_setting('test.claims')::jsonb$$;
`);
const migration = readFileSync('supabase/device-approval.sql', 'utf8');
await db.exec(migration);
await db.exec(migration);
const call = async (sql, ...params) => (await db.query(sql, params)).rows[0]?.result;
async function login(email, verified = true) {
  const id = randomUUID();
  await db.exec('reset role');
  await db.query('insert into auth.users values ($1)', [id]);
  await db.query("insert into auth.identities values ($1,'google',$2)", [id, { email, email_verified: verified }]);
  return async () => {
    await db.query("select set_config('test.uid',$1,false),set_config('test.claims',$2,false)", [
      id, JSON.stringify({ email, amr: [{ method: 'oauth' }] }),
    ]);
    await db.exec('set role authenticated');
  };
}
const phone = randomUUID();
const check = (key = phone, city = null) => call("select check_device($1,'android',$2) result", key, city);
const change = (key, id, next, current) => call('select manage_device($1,$2,$3,$4)', key, id, next, current);
await db.exec('set role anon');
await assert.rejects(check(), /permission denied/);
const user = await login('user@example.com');
await user();
const request = await check();
assert.equal(request.status, 'pending');
assert.equal((await check(phone, 'Chennai')).city, 'Chennai');
assert.equal((await check(phone, '')).city, null);
await assert.rejects(db.exec("update app_devices set status='approved'"), /permission denied/);
await assert.rejects(db.exec('select install_hash from app_devices'), /permission denied/);
await assert.rejects(change(phone, request.id, 'approved', 'pending'), /administrator/);
await assert.rejects(call('select * from list_devices($1)', phone), /administrator/);
const email = 'praveenclash004@gmail.com';
await (await login(email, false))();
await assert.rejects(check(), /Verified Google/);
await (await login(email))();
const admin = randomUUID();
assert.equal((await check(admin)).admin, true);
assert.equal(await call('select count(*)::int result from list_devices($1)', admin), 1);
await assert.rejects(change(phone, request.id, 'approved', 'pending'), /administrator/);
await change(admin, request.id, 'approved', 'pending');
await user();
assert.equal((await check()).status, 'approved');
assert.equal((await check(randomUUID())).status, 'pending');
await (await login('praveenvenkatesh05@gmail.com'))();
assert.equal((await check(admin)).admin, true);
await change(admin, request.id, 'locked', 'approved');
await assert.rejects(change(admin, request.id, 'approved', 'pending'), /status changed/);
await user();
assert.equal((await check()).status, 'locked');
await db.close();
console.log('Device approval SQL checks passed');
