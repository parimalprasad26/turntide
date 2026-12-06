import { securityEvent } from "@/lib/security-log";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAccessTokenForUser, readPlayer, readQueue, SpotifyNotConnectedError } from "@/lib/spotify-server";
import { hostChanged, type PlayerState } from "@/lib/sync/math";
import { rowToDTO, type HostStateDTO, type HostStateRow, type UpNextItem } from "@/lib/host-state";

// Serve a fresh row without asking Spotify again. The client-side leader polls
// at ~1.5 s, so this also caps Spotify calls per lobby no matter how many
// members (or misbehaving clients) ask.
const CACHE_MS = 1_200;
const LIVE_EXTENSION_MS = 30 * 60 * 1000;
// "Playing next" is re-read on track change, right after a suggestion is
// queued (up_next_fetched_at cleared), and otherwise at most this often.
const UP_NEXT_MAX_AGE_MS = 30_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store, private" } });

export async function GET(_request: NextRequest, ctx: RouteContext<"/api/lobby/[id]/host-state">) {
  const { id } = await ctx.params;
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  if (!claims?.claims?.sub) return json({ error: "not_authenticated" }, 401);
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);

  // Membership check via RLS: non-members get no row.
  const { data: lobby } = await supabase
    .from("lobbies")
    .select("id, host_id, is_live, live_until")
    .eq("id", id)
    .maybeSingle();
  if (!lobby) {
    securityEvent("not_member", { route: "host-state" });
    return json({ error: "not_found" }, 404);
  }

  const now = Date.now();
  const admin = createAdminClient();

  if (!lobby.is_live) return json({ live: false, serverNow: now });
  if (lobby.live_until && new Date(lobby.live_until).getTime() < now) {
    // Auto-off: 30 minutes without the host playing anything.
    await admin.from("lobbies").update({ is_live: false, live_until: null }).eq("id", id);
    await admin.from("host_state").delete().eq("lobby_id", id);
    return json({ live: false, serverNow: now, endedReason: "idle" });
  }

  const { data: cached } = await admin.from("host_state").select("*").eq("lobby_id", id).maybeSingle<HostStateRow>();
  if (cached && now - new Date(cached.fetched_at).getTime() < CACHE_MS) {
    return json({ live: true, serverNow: now, state: rowToDTO(cached) });
  }

  let status: HostStateDTO["status"] = "ok";
  let next: PlayerState | null = null;
  let meta = { trackName: null as string | null, artists: null as string | null, albumArtUrl: null as string | null };

  let hostToken: string | null = null;
  try {
    const { accessToken } = await getAccessTokenForUser(lobby.host_id);
    hostToken = accessToken;
    const result = await readPlayer(accessToken);
    if (result.status === "rate_limited") {
      // Keep serving the last known state; bump fetched_at so we back off.
      if (cached) {
        await admin.from("host_state").update({ fetched_at: new Date(now + result.retryAfterMs).toISOString(), status: "rate_limited" }).eq("lobby_id", id);
        return json({ live: true, serverNow: now, state: { ...rowToDTO(cached), status: "rate_limited" } });
      }
      status = "rate_limited";
    } else if (result.status === "error") {
      console.error(`host-state: Spotify returned ${result.httpStatus} for lobby ${id}`);
      if (cached) return json({ live: true, serverNow: now, state: rowToDTO(cached) });
      status = "host_idle";
    } else if (!result.playback) {
      status = "host_idle";
    } else {
      const p = result.playback;
      next = { trackUri: p.trackUri, progressMs: p.progressMs, observedAt: p.observedAt, isPlaying: p.isPlaying, durationMs: p.durationMs };
      meta = { trackName: p.trackName, artists: p.artists, albumArtUrl: p.albumArtUrl };
    }
  } catch (e) {
    if (!(e instanceof SpotifyNotConnectedError)) throw e;
    status = "host_not_connected";
  }

  const prev: PlayerState | null =
    cached?.track_uri != null
      ? {
          trackUri: cached.track_uri,
          progressMs: cached.progress_ms,
          observedAt: new Date(cached.observed_at).getTime(),
          isPlaying: cached.is_playing,
          durationMs: cached.duration_ms,
        }
      : null;
  const changed = hostChanged(prev, next, now);
  const version = (cached?.version ?? 0) + (changed ? 1 : 0);

  // "Playing next": refresh only when it can have changed, to spare Spotify's rate limits.
  let upNext: UpNextItem[] = (cached?.up_next as UpNextItem[] | undefined) ?? [];
  let upNextFetchedAt = cached?.up_next_fetched_at ?? null;
  const upNextStale =
    !upNextFetchedAt || changed || cached?.track_uri !== (next?.trackUri ?? null) || now - new Date(upNextFetchedAt).getTime() > UP_NEXT_MAX_AGE_MS;
  if (next && hostToken && upNextStale) {
    const queue = await readQueue(hostToken, 10);
    if (queue) {
      // Label songs that came from friends' suggestions in this lobby.
      const { data: suggested } = await admin
        .from("song_suggestions")
        .select("track_uri, profiles(display_name)")
        .eq("lobby_id", id)
        .eq("status", "queued")
        .in("track_uri", queue.map((q) => q.uri));
      const byUri = new Map(
        (suggested ?? []).map((r) => [r.track_uri, (r.profiles as unknown as { display_name: string } | null)?.display_name ?? null]),
      );
      upNext = queue.map((q) => ({ ...q, suggestedBy: byUri.get(q.uri) ?? null }));
      upNextFetchedAt = new Date(now).toISOString();
    }
  } else if (!next) {
    upNext = [];
  }

  const row: Omit<HostStateRow, "lobby_id"> & { lobby_id: string } = {
    lobby_id: id,
    track_uri: next?.trackUri ?? null,
    track_name: meta.trackName,
    artists: meta.artists,
    album_art_url: meta.albumArtUrl,
    duration_ms: next?.durationMs ?? null,
    progress_ms: next?.progressMs ?? 0,
    is_playing: next?.isPlaying ?? false,
    observed_at: new Date(next?.observedAt ?? now).toISOString(),
    fetched_at: new Date(now).toISOString(),
    version,
    status,
    up_next: upNext,
    up_next_fetched_at: upNextFetchedAt,
  };
  const { error: upsertError } = await admin.from("host_state").upsert(row);
  if (upsertError) console.error("host-state upsert failed", upsertError.message);

  if (next?.isPlaying) {
    await admin.from("lobbies").update({ live_until: new Date(now + LIVE_EXTENSION_MS).toISOString() }).eq("id", id);
  }

  return json({ live: true, serverNow: now, state: rowToDTO(row) });
}
