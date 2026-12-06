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
