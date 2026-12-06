-- S5a: "Playing next". The next songs in the host's Spotify queue, refreshed by
-- the server (on track change, at most every 30 s, and right after a suggestion
-- is queued). Lives on host_state, so it's only visible while the host is live
-- and reaches members over the same Realtime channel.
alter table public.host_state
  add column up_next jsonb not null default '[]'::jsonb,
  add column up_next_fetched_at timestamptz;
