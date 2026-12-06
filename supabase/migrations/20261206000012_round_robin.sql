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
