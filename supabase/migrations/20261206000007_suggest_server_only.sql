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
