-- Jam Lobby S1: profiles, encrypted Spotify tokens, permanent lobbies, membership.
--
-- Security model:
--   * Clients never write tables directly. Every mutation goes through a
--     SECURITY DEFINER function below that checks auth.uid() and the caller's role.
--   * Clients can only READ rows for lobbies they are an active member of.
--   * spotify_tokens and join_attempts have RLS on and NO policies: only the
--     service role (server-side code) can touch them.

-- ---------------------------------------------------------------------------
-- Profiles
-- ---------------------------------------------------------------------------
create table public.profiles (
  id uuid primary key references auth.users on delete cascade,
  spotify_id text unique,
  display_name text not null default 'Listener',
  avatar_url text,
  product text, -- 'premium' | 'free' | 'open' | null (unknown)
  updated_at timestamptz not null default now()
);

-- Every new auth user gets a profile. The Spotify provider fills
-- raw_user_meta_data with name/avatar; the login callback then refreshes it
-- with live data from Spotify /me (including `product`).
create function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, display_name, avatar_url)
  values (
    new.id,
    left(coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', split_part(new.email, '@', 1), 'Listener'), 60),
    new.raw_user_meta_data->>'avatar_url'
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- ---------------------------------------------------------------------------
-- Spotify tokens (server-only, AES-256-GCM encrypted by the app before insert)
-- ---------------------------------------------------------------------------
create table public.spotify_tokens (
  user_id uuid primary key references auth.users on delete cascade,
  refresh_token_enc text not null,
  access_token_enc text,
  expires_at timestamptz,
  scopes text,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Lobbies and membership
-- ---------------------------------------------------------------------------

-- 12 chars from a 31-char alphabet with no look-alikes (0/o, 1/l/i) ≈ 59 bits.
create function public.generate_invite_code()
returns text
language plpgsql
volatile
set search_path = public, extensions
as $$
declare
  alphabet constant text := '23456789abcdefghjkmnpqrstuvwxyz';
  bytes bytea := extensions.gen_random_bytes(12);
  code text := '';
begin
  for i in 0..11 loop
    code := code || substr(alphabet, (get_byte(bytes, i) % 31) + 1, 1);
  end loop;
  return code;
end;
$$;

create table public.lobbies (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 60),
  host_id uuid not null references auth.users on delete cascade,
  invite_code text not null unique default public.generate_invite_code(),
  is_live boolean not null default false,   -- used from S2
  live_until timestamptz,                    -- used from S2
  created_at timestamptz not null default now()
);

create table public.lobby_members (
  lobby_id uuid not null references public.lobbies on delete cascade,
  -- References profiles (which cascades from auth.users) so PostgREST can embed profile info.
  user_id uuid not null references public.profiles on delete cascade,
  role text not null default 'member' check (role in ('host', 'member')),
  joined_at timestamptz not null default now(),
  removed_at timestamptz, -- set by the host; a removed user cannot rejoin with the same lobby
  primary key (lobby_id, user_id)
);

create index lobby_members_user_id_idx on public.lobby_members (user_id);
create index lobbies_host_id_idx on public.lobbies (host_id);

-- Failed join attempts, for rate limiting code guessing.
create table public.join_attempts (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users on delete cascade,
  attempted_at timestamptz not null default now()
);
create index join_attempts_user_time_idx on public.join_attempts (user_id, attempted_at);

-- ---------------------------------------------------------------------------
-- Membership helpers (SECURITY DEFINER so RLS policies can call them without
-- recursing into their own policy; same lesson as Redline migration 0002).
-- ---------------------------------------------------------------------------
create function public.is_active_member(target_lobby_id uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1 from public.lobby_members
    where lobby_id = target_lobby_id and user_id = auth.uid() and removed_at is null
  );
$$;

create function public.is_lobby_host(target_lobby_id uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1 from public.lobbies where id = target_lobby_id and host_id = auth.uid()
  );
$$;

create function public.shares_lobby_with(target_user_id uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1
    from public.lobby_members mine
    join public.lobby_members theirs on theirs.lobby_id = mine.lobby_id
    where mine.user_id = auth.uid() and mine.removed_at is null
      and theirs.user_id = target_user_id
  );
$$;

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.spotify_tokens enable row level security;
alter table public.lobbies enable row level security;
alter table public.lobby_members enable row level security;
alter table public.join_attempts enable row level security;

-- Belt and braces: the API roles get no table privileges at all on server-only tables.
revoke all on public.spotify_tokens from anon, authenticated;
revoke all on public.join_attempts from anon, authenticated;

create policy "read own profile or lobby-mates"
  on public.profiles for select to authenticated
  using (id = auth.uid() or public.shares_lobby_with(id));

create policy "members read their lobbies"
  on public.lobbies for select to authenticated
  using (public.is_active_member(id));

create policy "members read lobby membership"
  on public.lobby_members for select to authenticated
  using (public.is_active_member(lobby_id));

-- No insert/update/delete policies: all writes go through the functions below.

-- ---------------------------------------------------------------------------
-- RPCs. Each returns jsonb: { ok: true, ... } or { error: '<code>' }.
-- Errors are returned rather than raised so that the join-attempt log
-- survives (a raised exception would roll it back).
-- ---------------------------------------------------------------------------
create function public.create_lobby(lobby_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  new_id uuid;
begin
  if uid is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if lobby_name is null or char_length(btrim(lobby_name)) not between 1 and 60 then
    return jsonb_build_object('error', 'invalid_name');
  end if;
  if (select count(*) from lobbies where host_id = uid) >= 3 then
    return jsonb_build_object('error', 'too_many_lobbies');
  end if;

  insert into lobbies (name, host_id) values (btrim(lobby_name), uid) returning id into new_id;
  insert into lobby_members (lobby_id, user_id, role) values (new_id, uid, 'host');
  return jsonb_build_object('ok', true, 'lobby_id', new_id);
end;
$$;

create function public.join_lobby(code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  target public.lobbies%rowtype;
  existing public.lobby_members%rowtype;
begin
  if uid is null then return jsonb_build_object('error', 'not_authenticated'); end if;

  -- At most 10 failed attempts per 15 minutes per user.
  if (select count(*) from join_attempts
      where user_id = uid and attempted_at > now() - interval '15 minutes') >= 10 then
    return jsonb_build_object('error', 'rate_limited');
  end if;

  select * into target from lobbies where invite_code = lower(btrim(coalesce(code, '')));
  if not found then
    insert into join_attempts (user_id) values (uid);
    return jsonb_build_object('error', 'not_found');
  end if;

  select * into existing from lobby_members where lobby_id = target.id and user_id = uid;
  if found then
    if existing.removed_at is not null then
      return jsonb_build_object('error', 'removed');
    end if;
    return jsonb_build_object('ok', true, 'lobby_id', target.id, 'already_member', true);
  end if;

  if (select count(*) from lobby_members where lobby_id = target.id and removed_at is null) >= 10 then
    return jsonb_build_object('error', 'lobby_full');
  end if;

  insert into lobby_members (lobby_id, user_id, role) values (target.id, uid, 'member');
  return jsonb_build_object('ok', true, 'lobby_id', target.id);
end;
$$;

create function public.leave_lobby(target_lobby_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if public.is_lobby_host(target_lobby_id) then
    -- Host handoff arrives in S3; until then the host deletes the lobby instead.
    return jsonb_build_object('error', 'host_cannot_leave');
  end if;
  delete from lobby_members where lobby_id = target_lobby_id and user_id = uid and removed_at is null;
  return jsonb_build_object('ok', true);
end;
$$;

create function public.remove_member(target_lobby_id uuid, target_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if not public.is_lobby_host(target_lobby_id) then return jsonb_build_object('error', 'forbidden'); end if;
  if target_user_id = auth.uid() then return jsonb_build_object('error', 'cannot_remove_self'); end if;

  update lobby_members set removed_at = now()
  where lobby_id = target_lobby_id and user_id = target_user_id and removed_at is null;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

create function public.reset_invite_code(target_lobby_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  new_code text;
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if not public.is_lobby_host(target_lobby_id) then return jsonb_build_object('error', 'forbidden'); end if;
  update lobbies set invite_code = public.generate_invite_code()
  where id = target_lobby_id returning invite_code into new_code;
  return jsonb_build_object('ok', true, 'invite_code', new_code);
end;
$$;

create function public.delete_lobby(target_lobby_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if not public.is_lobby_host(target_lobby_id) then return jsonb_build_object('error', 'forbidden'); end if;
  delete from lobbies where id = target_lobby_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Functions are callable by signed-in users only (not anon). Helpers used by
-- policies stay executable by authenticated too.
revoke execute on all functions in schema public from public, anon;
grant execute on function
  public.create_lobby(text),
  public.join_lobby(text),
  public.leave_lobby(uuid),
  public.remove_member(uuid, uuid),
  public.reset_invite_code(uuid),
  public.delete_lobby(uuid),
  public.is_active_member(uuid),
  public.is_lobby_host(uuid),
  public.shares_lobby_with(uuid)
to authenticated;
-- generate_invite_code is used as a column default; insert runs as the
-- definer inside the RPCs, so authenticated does not need it.
-- handle_new_user runs from the auth trigger as its owner.

-- ---------------------------------------------------------------------------
-- Realtime: private channel "lobby:<uuid>" for presence and broadcast,
-- usable only by active members of that lobby.
-- ---------------------------------------------------------------------------
create function public.can_use_lobby_topic(topic text)
returns boolean
language plpgsql
security definer
set search_path = public
stable
as $$
begin
  if topic !~ '^lobby:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  return public.is_active_member(substr(topic, 7)::uuid);
end;
$$;
grant execute on function public.can_use_lobby_topic(text) to authenticated;

create policy "lobby members receive presence and broadcast"
  on realtime.messages for select to authenticated
  using (
    realtime.messages.extension in ('presence', 'broadcast')
    and public.can_use_lobby_topic(realtime.topic())
  );

create policy "lobby members send presence and broadcast"
  on realtime.messages for insert to authenticated
  with check (
    realtime.messages.extension in ('presence', 'broadcast')
    and public.can_use_lobby_topic(realtime.topic())
  );
