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
