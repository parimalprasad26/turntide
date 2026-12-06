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
