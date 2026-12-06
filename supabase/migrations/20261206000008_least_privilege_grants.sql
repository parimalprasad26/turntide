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
