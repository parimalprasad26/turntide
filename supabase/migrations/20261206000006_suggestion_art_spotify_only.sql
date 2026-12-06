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
