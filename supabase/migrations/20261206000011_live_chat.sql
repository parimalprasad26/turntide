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
