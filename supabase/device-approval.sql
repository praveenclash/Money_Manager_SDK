-- Run as the project owner in the Supabase SQL editor.
begin;
create schema if not exists device_private;
revoke all on schema device_private from public, anon, authenticated;

create table if not exists public.app_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  install_hash bytea not null,
  platform text not null,
  status text not null default 'pending' check (status in ('pending','approved','locked')),
  city text,
  city_at timestamptz,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  unique (user_id, install_hash)
);
alter table public.app_devices enable row level security;
revoke all on public.app_devices from public, anon, authenticated;
grant select(id,status) on public.app_devices to authenticated;
drop policy if exists own_device_events on public.app_devices;
create policy own_device_events on public.app_devices for select to authenticated
  using (user_id = (select auth.uid()));
do $$ begin
  if not exists (select from pg_publication_tables where pubname='supabase_realtime'
    and schemaname='public' and tablename='app_devices') then
    alter publication supabase_realtime add table public.app_devices;
  end if;
end $$;

-- Ignore client profile edits. Require a verified Google identity and OAuth session.
create or replace function device_private.google_email() returns text
language plpgsql stable set search_path = '' as $$
declare result text;
begin
  select lower(i.identity_data->>'email') into result
    from auth.identities i
    where i.user_id = auth.uid() and i.provider='google'
      and i.identity_data->>'email_verified'='true'
      and lower(i.identity_data->>'email')=lower(auth.jwt()->>'email')
      and exists (select from jsonb_array_elements(auth.jwt()->'amr') a
                  where a->>'method' in ('oauth','id_token'));
  if result is null then raise exception 'Verified Google login required'; end if;
  return result;
end $$;

create or replace function device_private.is_admin(address text) returns boolean
language sql immutable set search_path = '' as $$
  select address in ('praveenclash004@gmail.com','praveenvenkatesh05@gmail.com')
$$;

create or replace function public.check_device(installation uuid, os_name text, shared_city text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  address text := device_private.google_email();
  administrator boolean := device_private.is_admin(address);
  device public.app_devices;
begin
  insert into public.app_devices as d (user_id,email,install_hash,platform,status)
  values (auth.uid(),address,sha256(uuid_send(installation)),left(os_name,24),
          case when administrator then 'approved' else 'pending' end)
  on conflict(user_id,install_hash) do update
    set last_seen=now(), email=excluded.email
    where d.last_seen < now()-interval '5 minutes' or d.email<>excluded.email
  returning * into device;
  if not found then
    select * into strict device from public.app_devices
      where user_id=auth.uid() and install_hash=sha256(uuid_send(installation));
  end if;
  -- null preserves the last voluntary share. An empty string removes it.
  if shared_city is not null then
    update public.app_devices set city=nullif(left(trim(shared_city),120),''),
      city_at=case when trim(shared_city)<>'' then now() end
      where id=device.id returning * into device;
  end if;
  return jsonb_build_object('id',device.id,'status',device.status,'admin',administrator,'city',device.city);
end $$;

create or replace function device_private.require_admin(installation uuid) returns void
language plpgsql set search_path = '' as $$
begin
  if not device_private.is_admin(device_private.google_email()) or not exists (
    select from public.app_devices where user_id=auth.uid()
      and install_hash=sha256(uuid_send(installation)) and status='approved'
  ) then raise exception 'Approved administrator required'; end if;
end $$;

create or replace function public.list_devices(installation uuid)
returns table (id uuid,email text,platform text,status text,city text,city_at timestamptz,last_seen timestamptz)
language plpgsql security definer set search_path = '' as $$
begin
  perform device_private.require_admin(installation);
  return query select d.id,d.email,d.platform,d.status,d.city,d.city_at,d.last_seen
    from public.app_devices d where not device_private.is_admin(d.email)
    order by (d.status='pending') desc,d.last_seen desc;
end $$;

create or replace function public.manage_device(installation uuid, target uuid, decision text, expected text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform device_private.require_admin(installation);
  update public.app_devices set status=decision
    where id=target and not device_private.is_admin(email) and status=expected
    and decision in ('approved','locked');
  if not found then raise exception 'Device unavailable or status changed'; end if;
end $$;

revoke all on function public.check_device(uuid,text,text), public.list_devices(uuid),
  public.manage_device(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.check_device(uuid,text,text), public.list_devices(uuid),
  public.manage_device(uuid,uuid,text,text) to authenticated;
commit;
