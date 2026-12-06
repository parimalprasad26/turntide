-- Turntide database setup: GENERATED from supabase/migrations by
-- scripts/build-setup-sql.mjs. Don't edit by hand.
--
-- Run ONCE on a fresh Supabase project: Dashboard → SQL Editor → paste → Run.
-- (Or, with the Supabase CLI: supabase link && supabase db push.)
--
-- Afterwards, in the Supabase dashboard:
--   1. Authentication → Sign In / Providers → Spotify: enable (Client ID + Secret)
--   2. Authentication → Sign In / Providers → Email: turn OFF
--   3. Authentication → Hooks → Before User Created → Postgres function
--      → public.hook_before_user_created
-- Then open /setup on your deployment to check everything.

-- ===== 20261205000001_s1_foundation.sql =====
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

-- ===== 20261205000002_s2_follow_host.sql =====
-- Jam Lobby S2: "follow the host".
--
-- host_state holds the host's latest observed Spotify playback for a live
-- lobby. Only the server (service role) writes it, after reading the host's
-- Spotify; members read it and get changes pushed over Realtime. Clients can
-- never forge what "the host is playing".

create table public.host_state (
  lobby_id uuid primary key references public.lobbies on delete cascade,
  track_uri text,
  track_name text,
  artists text,
  album_art_url text,
  duration_ms integer,
  progress_ms integer not null default 0,
  is_playing boolean not null default false,
  observed_at timestamptz not null default now(), -- server time when progress_ms was true
  fetched_at timestamptz not null default now(),  -- when the server last asked Spotify (cache key)
  version integer not null default 0,             -- bumps on track change / play-pause / seek
  status text not null default 'ok'               -- ok | host_idle | host_not_connected | rate_limited
);

alter table public.host_state enable row level security;

create policy "members read host state"
  on public.host_state for select to authenticated
  using (public.is_active_member(lobby_id));

-- No write policies: service role only.
revoke insert, update, delete on public.host_state from anon, authenticated;

-- Push row changes to subscribed members (RLS applies to postgres_changes).
alter publication supabase_realtime add table public.host_state;

-- Host toggles "Go Live". Auto-off after 30 minutes without playback is
-- enforced by the host-state API, which extends live_until while music plays.
create function public.set_lobby_live(target_lobby_id uuid, live boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if not public.is_lobby_host(target_lobby_id) then return jsonb_build_object('error', 'forbidden'); end if;

  update lobbies
  set is_live = live,
      live_until = case when live then now() + interval '30 minutes' else null end
  where id = target_lobby_id;

  if not live then
    -- Followers see "host ended the jam" and stop. Keep no listening history.
    delete from host_state where lobby_id = target_lobby_id;
  end if;
  return jsonb_build_object('ok', true, 'is_live', live);
end;
$$;

revoke execute on function public.set_lobby_live(uuid, boolean) from public, anon;
grant execute on function public.set_lobby_live(uuid, boolean) to authenticated;

-- ===== 20261206000003_s3_lyrics_suggestions.sql =====
-- Jam Lobby S3: shared lyrics + song suggestions.

-- ---------------------------------------------------------------------------
-- Lyrics cache: one fetch (and at most one mood analysis) per track, shared by
-- every lobby. Server-only: clients get lyrics through /api/lobby/:id/lyrics,
-- which only serves the track the host is actually playing.
-- ---------------------------------------------------------------------------
create table public.lyrics_cache (
  track_uri text primary key,
  synced boolean not null default false,
  lines jsonb not null default '[]'::jsonb,    -- [{ time: seconds|null, text }]
  analysis jsonb,                              -- [{ mood, emoji }] per line, or null
  source text not null default 'lrclib',       -- lrclib | none | e2e
  fetched_at timestamptz not null default now()
);
alter table public.lyrics_cache enable row level security;
revoke all on public.lyrics_cache from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Song suggestions: members suggest, the host approves (→ host's Spotify
-- queue) or dismisses.
-- ---------------------------------------------------------------------------
create table public.song_suggestions (
  id uuid primary key default gen_random_uuid(),
  lobby_id uuid not null references public.lobbies on delete cascade,
  suggested_by uuid not null references public.profiles on delete cascade,
  track_uri text not null check (track_uri ~ '^spotify:(track|episode):[A-Za-z0-9]{1,64}$'),
  track_name text not null check (char_length(track_name) between 1 and 300),
  artists text check (char_length(artists) <= 300),
  album_art_url text check (album_art_url is null or album_art_url ~ '^https://'),
  duration_ms integer,
  status text not null default 'pending' check (status in ('pending', 'queued', 'dismissed')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index song_suggestions_lobby_idx on public.song_suggestions (lobby_id, created_at);

alter table public.song_suggestions enable row level security;
create policy "members read suggestions"
  on public.song_suggestions for select to authenticated
  using (public.is_active_member(lobby_id));
revoke insert, update, delete on public.song_suggestions from anon, authenticated;

alter publication supabase_realtime add table public.song_suggestions;

create function public.suggest_song(
  target_lobby_id uuid,
  uri text,
  name text,
  artist_names text,
  art_url text,
  duration integer
)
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
  if not public.is_active_member(target_lobby_id) then return jsonb_build_object('error', 'forbidden'); end if;
  if (select count(*) from song_suggestions
      where lobby_id = target_lobby_id and suggested_by = uid and status = 'pending') >= 5 then
    return jsonb_build_object('error', 'too_many_suggestions');
  end if;
  if exists (select 1 from song_suggestions
             where lobby_id = target_lobby_id and track_uri = uri and status = 'pending') then
    return jsonb_build_object('error', 'already_suggested');
  end if;

  insert into song_suggestions (lobby_id, suggested_by, track_uri, track_name, artists, album_art_url, duration_ms)
  values (target_lobby_id, uid, uri, left(name, 300), left(artist_names, 300),
          case when art_url ~ '^https://' then art_url else null end, duration)
  returning id into new_id;
  return jsonb_build_object('ok', true, 'id', new_id);
exception
  when check_violation then return jsonb_build_object('error', 'invalid_track');
end;
$$;

-- Host-only. Called by the server AFTER it has added the song to the host's
-- Spotify queue (status 'queued'), or directly to dismiss.
create function public.decide_suggestion(suggestion_id uuid, decision text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.song_suggestions%rowtype;
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if decision not in ('queued', 'dismissed') then return jsonb_build_object('error', 'invalid'); end if;
  select * into s from song_suggestions where id = suggestion_id;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  if not public.is_lobby_host(s.lobby_id) then return jsonb_build_object('error', 'forbidden'); end if;
  if s.status <> 'pending' then return jsonb_build_object('error', 'already_decided'); end if;
  update song_suggestions set status = decision, decided_at = now() where id = suggestion_id;
  return jsonb_build_object('ok', true, 'lobby_id', s.lobby_id, 'track_uri', s.track_uri);
end;
$$;

-- Members can withdraw their own pending suggestion.
create function public.withdraw_suggestion(suggestion_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  delete from song_suggestions where id = suggestion_id and suggested_by = auth.uid() and status = 'pending';
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

revoke execute on function public.suggest_song(uuid, text, text, text, text, integer) from public, anon;
revoke execute on function public.decide_suggestion(uuid, text) from public, anon;
revoke execute on function public.withdraw_suggestion(uuid) from public, anon;
grant execute on function public.suggest_song(uuid, text, text, text, text, integer) to authenticated;
grant execute on function public.decide_suggestion(uuid, text) to authenticated;
grant execute on function public.withdraw_suggestion(uuid) to authenticated;

-- ===== 20261206000004_drop_lyrics_cache.sql =====
-- Lyrics were dropped from the plan (2026-12-06). Remove the unused, empty
-- cache table created by 20261206000003. Song suggestions stay.
drop table if exists public.lyrics_cache;

-- ===== 20261206000005_withdraw_as_status.sql =====
-- Withdraw = status change, not delete: Realtime doesn't deliver DELETE events
-- on filtered subscriptions, so other members never saw withdrawals.
alter table public.song_suggestions drop constraint song_suggestions_status_check;
alter table public.song_suggestions
  add constraint song_suggestions_status_check check (status in ('pending', 'queued', 'dismissed', 'withdrawn'));

create or replace function public.withdraw_suggestion(suggestion_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  update song_suggestions set status = 'withdrawn', decided_at = now()
  where id = suggestion_id and suggested_by = auth.uid() and status = 'pending';
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- ===== 20261206000006_suggestion_art_spotify_only.sql =====
-- S4c #3: album art may only come from Spotify's image CDN (no tracking
-- pixels / IP leaks via attacker-chosen image URLs). The app also looks the
-- metadata up server-side; this is the database-level backstop.
alter table public.song_suggestions drop constraint if exists song_suggestions_album_art_url_check;
alter table public.song_suggestions add constraint song_suggestions_album_art_url_check
  check (album_art_url is null or album_art_url ~ '^https://(i\.scdn\.co|[a-z0-9-]+\.spotifycdn\.com)/');

create or replace function public.suggest_song(
  target_lobby_id uuid,
  uri text,
  name text,
  artist_names text,
  art_url text,
  duration integer
)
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
  if not public.is_active_member(target_lobby_id) then return jsonb_build_object('error', 'forbidden'); end if;
  -- Burst limit (abuse / denial of wallet): at most 10 suggestions per minute per user.
  if (select count(*) from song_suggestions
      where suggested_by = uid and created_at > now() - interval '1 minute') >= 10 then
    return jsonb_build_object('error', 'slow_down');
  end if;
  if (select count(*) from song_suggestions
      where lobby_id = target_lobby_id and suggested_by = uid and status = 'pending') >= 5 then
    return jsonb_build_object('error', 'too_many_suggestions');
  end if;
  if exists (select 1 from song_suggestions
             where lobby_id = target_lobby_id and track_uri = uri and status = 'pending') then
    return jsonb_build_object('error', 'already_suggested');
  end if;

  insert into song_suggestions (lobby_id, suggested_by, track_uri, track_name, artists, album_art_url, duration_ms)
  values (target_lobby_id, uid, uri, left(name, 300), left(artist_names, 300),
          case when art_url ~ '^https://(i\.scdn\.co|[a-z0-9-]+\.spotifycdn\.com)/' then art_url else null end, duration)
  returning id into new_id;
  return jsonb_build_object('ok', true, 'id', new_id);
exception
  when check_violation then return jsonb_build_object('error', 'invalid_track');
end;
$$;

-- ===== 20261206000007_suggest_server_only.sql =====
-- S4c #3 (cont.): suggestions may only be created by the SERVER, after it has
-- looked the track up on Spotify. Previously any signed-in user could call
-- suggest_song directly through the Data API with a made-up name/artist.

revoke execute on function public.suggest_song(uuid, text, text, text, text, integer) from authenticated;
drop function public.suggest_song(uuid, text, text, text, text, integer);

create function public.suggest_song_for(
  p_user uuid,
  target_lobby_id uuid,
  uri text,
  name text,
  artist_names text,
  art_url text,
  duration integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  new_id uuid;
begin
  if p_user is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if not exists (select 1 from lobby_members
                 where lobby_id = target_lobby_id and user_id = p_user and removed_at is null) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if (select count(*) from song_suggestions
      where suggested_by = p_user and created_at > now() - interval '1 minute') >= 10 then
    return jsonb_build_object('error', 'slow_down');
  end if;
  if (select count(*) from song_suggestions
      where lobby_id = target_lobby_id and suggested_by = p_user and status = 'pending') >= 5 then
    return jsonb_build_object('error', 'too_many_suggestions');
  end if;
  if exists (select 1 from song_suggestions
             where lobby_id = target_lobby_id and track_uri = uri and status = 'pending') then
    return jsonb_build_object('error', 'already_suggested');
  end if;

  insert into song_suggestions (lobby_id, suggested_by, track_uri, track_name, artists, album_art_url, duration_ms)
  values (target_lobby_id, p_user, uri, left(name, 300), left(artist_names, 300),
          case when art_url ~ '^https://(i\.scdn\.co|[a-z0-9-]+\.spotifycdn\.com)/' then art_url else null end, duration)
  returning id into new_id;
  return jsonb_build_object('ok', true, 'id', new_id);
exception
  when check_violation then return jsonb_build_object('error', 'invalid_track');
end;
$$;

-- Server only. Neither anon nor signed-in users can call it.
revoke execute on function public.suggest_song_for(uuid, uuid, text, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.suggest_song_for(uuid, uuid, text, text, text, text, integer) to service_role;

-- ===== 20261206000008_least_privilege_grants.sql =====
-- S4c: explicit least-privilege table grants (defence in depth under RLS).
--
-- Found when running the migrations on a fresh local database: our tables had
-- relied on Supabase's implicit default grants, which give anon/authenticated
-- ALL privileges on every new public table. RLS blocked the writes, but one bad
-- policy would have exposed them. Now:
--   service_role  → full access (server-side code only)
--   authenticated → SELECT only on what members may read (RLS still filters rows);
--                   every write goes through SECURITY DEFINER functions
--   anon          → nothing
-- and future tables start with NO access for anon/authenticated.

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

grant select on public.profiles, public.lobbies, public.lobby_members, public.host_state, public.song_suggestions to authenticated;

grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;

-- ===== 20261206000009_spotify_only_signup_hook.sql =====
-- S4c #1 (critical): only Spotify logins may create accounts.
--
-- Supabase Auth "Before User Created" hook. Enable it in PRODUCTION only:
--   Dashboard → Authentication → Hooks → Before User Created
--   → Postgres function → public.hook_before_user_created
-- (Not enabled locally: automated tests create email users in the local DB.)
--
-- Together with turning the Email provider off in production, this closes the
-- path where anyone with the public key could sign up with email/password,
-- bypassing the Spotify allowlist, and pre-register a friend's email address
-- to try to take over their account via identity linking.

create or replace function public.hook_before_user_created(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  provider text := coalesce(event -> 'user' -> 'app_metadata' ->> 'provider', '');
begin
  if provider = 'spotify' then
    return '{}'::jsonb; -- allow
  end if;
  return jsonb_build_object(
    'error', jsonb_build_object('http_code', 403, 'message', 'Sign-up is only available with Spotify.')
  );
end;
$$;

-- Only the Auth server may run it.
revoke execute on function public.hook_before_user_created(jsonb) from public, anon, authenticated;
grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin;

-- ===== 20261206000010_up_next.sql =====
-- S5a: "Playing next". The next songs in the host's Spotify queue, refreshed by
-- the server (on track change, at most every 30 s, and right after a suggestion
-- is queued). Lives on host_state, so it's only visible while the host is live
-- and reaches members over the same Realtime channel.
alter table public.host_state
  add column up_next jsonb not null default '[]'::jsonb,
  add column up_next_fetched_at timestamptz;

-- ===== 20261206000011_live_chat.sql =====
-- S5b: live chat. Plain text only, members only, kept for 7 days.
--
--   * Members read their lobby's last 7 days (enforced by RLS, so expired
--     messages are unreadable even before the daily purge removes them).
--   * All writes go through the functions below.
--   * Deleting wipes the text. The empty row stays (until the purge) because
--     Realtime doesn't deliver DELETE events on filtered subscriptions.

create table public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  lobby_id uuid not null references public.lobbies on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  body text not null,
  created_at timestamptz not null default now(),
  hidden_at timestamptz,
  constraint chat_messages_body_check check (
    (hidden_at is null and char_length(body) between 1 and 500)
    or (hidden_at is not null and body = '')
  )
);
create index chat_messages_lobby_time_idx on public.chat_messages (lobby_id, created_at desc);
create index chat_messages_user_time_idx on public.chat_messages (user_id, created_at);
create index chat_messages_time_idx on public.chat_messages (created_at);

alter table public.chat_messages enable row level security;
create policy "members read recent chat"
  on public.chat_messages for select to authenticated
  using (created_at > now() - interval '7 days' and public.is_active_member(lobby_id));

revoke all on public.chat_messages from anon, authenticated;
grant select on public.chat_messages to authenticated;
grant all on public.chat_messages to service_role;

alter publication supabase_realtime add table public.chat_messages;

create function public.send_chat_message(target_lobby_id uuid, message text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  clean text;
  new_row public.chat_messages%rowtype;
begin
  if uid is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if not coalesce(public.is_active_member(target_lobby_id), false) then
    return jsonb_build_object('error', 'not_a_member');
  end if;
  if message is null or char_length(message) > 2000 then
    return jsonb_build_object('error', 'invalid_message');
  end if;

  -- One line of text: control characters become spaces, and text-direction
  -- overrides (used to disguise text) are dropped.
  clean := regexp_replace(message, '[\u0001-\u001f\u007f-\u009f  ]+', ' ', 'g');
  clean := btrim(regexp_replace(clean, '[‪-‮⁦-⁩]', '', 'g'));
  -- Must contain something visible, not just spaces and zero-width characters.
  if clean !~ '[^\s ​-‏⁠﻿]' or char_length(clean) > 500 then
    return jsonb_build_object('error', 'invalid_message');
  end if;

  -- One send at a time per user, so parallel requests can't beat the limits.
  perform pg_advisory_xact_lock(hashtextextended('chat:' || uid::text, 0));
  if (select count(*) from chat_messages
      where user_id = uid and created_at > clock_timestamp() - interval '10 seconds') >= 10 then
    return jsonb_build_object('error', 'chat_slow_down');
  end if;
  if (select count(*) from chat_messages
      where user_id = uid and created_at > clock_timestamp() - interval '1 day') >= 300 then
    return jsonb_build_object('error', 'chat_daily_limit');
  end if;

  insert into chat_messages (lobby_id, user_id, body, created_at)
  values (target_lobby_id, uid, clean, clock_timestamp())
  returning * into new_row;
  return jsonb_build_object('ok', true, 'message', to_jsonb(new_row));
end;
$$;

-- The author or the lobby's host can delete a message.
create function public.delete_chat_message(message_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  m public.chat_messages%rowtype;
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  select * into m from chat_messages where id = message_id;
  -- Same answer for "doesn't exist" and "not your lobby".
  if not found or not public.is_active_member(m.lobby_id) then
    return jsonb_build_object('error', 'message_not_found');
  end if;
  if m.user_id <> auth.uid() and not public.is_lobby_host(m.lobby_id) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  update chat_messages set body = '', hidden_at = now() where id = message_id and hidden_at is null;
  return jsonb_build_object('ok', true);
end;
$$;

-- Server only: called by the daily /api/health cron.
create function public.purge_old_chat()
returns void
language sql
security definer
set search_path = public
as $$
  delete from chat_messages where created_at <= now() - interval '7 days';
$$;

revoke execute on function public.send_chat_message(uuid, text) from public, anon;
revoke execute on function public.delete_chat_message(uuid) from public, anon;
revoke execute on function public.purge_old_chat() from public, anon, authenticated;
grant execute on function public.send_chat_message(uuid, text) to authenticated;
grant execute on function public.delete_chat_message(uuid) to authenticated;
grant execute on function public.purge_old_chat() to service_role;

-- ===== 20261206000012_round_robin.sql =====
-- S5c: suggestions go straight into a fair rotation. The server adds exactly
-- one song at a time to the host's Spotify queue ("committed" = locked in,
-- because Spotify can't remove songs from its queue).
--
-- pending → committed → played, or pending → dismissed (host) / withdrawn (author).
-- 'queued' is the old approval flow's final state.

alter table public.song_suggestions drop constraint song_suggestions_status_check;
alter table public.song_suggestions
  add constraint song_suggestions_status_check
    check (status in ('pending', 'committed', 'played', 'queued', 'dismissed', 'withdrawn')),
  add column committed_at timestamptz,     -- when it was locked in; counts as that person's turn
  add column seen_in_queue_at timestamptz, -- first seen in the host's Spotify queue
  add column boosted_at timestamptz,       -- host pressed "Play next"
  add column retry_after timestamptz;      -- Spotify refused this song; skip it until then

-- The database itself guarantees one locked-in song per lobby.
create unique index song_suggestions_one_committed_idx
  on public.song_suggestions (lobby_id) where status = 'committed';
create index song_suggestions_turns_idx
  on public.song_suggestions (lobby_id, committed_at) where committed_at is not null;

-- Pause adding songs until then (Spotify rate limit or no active device).
alter table public.host_state add column feed_after timestamptz;

-- Host only: move a waiting song to the front.
create function public.play_suggestion_next(suggestion_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  target_lobby_id uuid;
begin
  if auth.uid() is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  select lobby_id into target_lobby_id from song_suggestions where id = suggestion_id;
  if not found or not public.is_lobby_host(target_lobby_id) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  update song_suggestions set boosted_at = clock_timestamp() where id = suggestion_id and status = 'pending';
  if not found then return jsonb_build_object('error', 'already_decided'); end if;
  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.play_suggestion_next(uuid) from public, anon;
grant execute on function public.play_suggestion_next(uuid) to authenticated;

-- When someone leaves or is removed, their waiting songs leave the rotation.
create function public.withdraw_songs_of_former_member()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' or (new.removed_at is not null and old.removed_at is null) then
    update song_suggestions set status = 'withdrawn', decided_at = now()
    where lobby_id = old.lobby_id and suggested_by = old.user_id and status = 'pending';
  end if;
  return null;
end;
$$;
revoke execute on function public.withdraw_songs_of_former_member() from public, anon, authenticated;
create trigger on_member_gone
  after delete or update of removed_at on public.lobby_members
  for each row execute procedure public.withdraw_songs_of_former_member();

-- Same as before, except a locked-in song also counts as "already suggested".
create or replace function public.suggest_song_for(
  p_user uuid,
  target_lobby_id uuid,
  uri text,
  name text,
  artist_names text,
  art_url text,
  duration integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  new_id uuid;
begin
  if p_user is null then return jsonb_build_object('error', 'not_authenticated'); end if;
  if not exists (select 1 from lobby_members
                 where lobby_id = target_lobby_id and user_id = p_user and removed_at is null) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  -- One at a time per lobby, so parallel requests can't beat the limits below.
  perform pg_advisory_xact_lock(hashtextextended('suggest:' || target_lobby_id::text, 0));
  if (select count(*) from song_suggestions
      where suggested_by = p_user and created_at > now() - interval '1 minute') >= 10 then
    return jsonb_build_object('error', 'slow_down');
  end if;
  if (select count(*) from song_suggestions
      where lobby_id = target_lobby_id and suggested_by = p_user and status = 'pending') >= 5 then
    return jsonb_build_object('error', 'too_many_suggestions');
  end if;
  if exists (select 1 from song_suggestions
             where lobby_id = target_lobby_id and track_uri = uri and status in ('pending', 'committed')) then
    return jsonb_build_object('error', 'already_suggested');
  end if;

  insert into song_suggestions (lobby_id, suggested_by, track_uri, track_name, artists, album_art_url, duration_ms)
  values (target_lobby_id, p_user, uri, left(name, 300), left(artist_names, 300),
          case when art_url ~ '^https://(i\.scdn\.co|[a-z0-9-]+\.spotifycdn\.com)/' then art_url else null end, duration)
  returning id into new_id;
  return jsonb_build_object('ok', true, 'id', new_id);
exception
  when check_violation then return jsonb_build_object('error', 'invalid_track');
end;
$$;
