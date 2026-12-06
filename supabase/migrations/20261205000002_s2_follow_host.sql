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
