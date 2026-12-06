import { securityEvent } from "@/lib/security-log";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAccessTokenForUser, readPlayer, readQueue, SpotifyNotConnectedError, type HostPlayback } from "@/lib/spotify-server";
import { hostChanged, type PlayerState } from "@/lib/sync/math";
import { rowToDTO, type HostStateDTO, type HostStateRow, type UpNextItem } from "@/lib/host-state";
import { sameTrack } from "@/lib/rotation";
import { commitNextSong, isCommittedDone, loadActiveSongs, markPlayed, markSeenInQueue, type ActiveSong } from "@/lib/rotation-server";

// Serve a fresh row without asking Spotify again. The client-side leader polls
// at ~1.5 s, so this also caps Spotify calls per lobby no matter how many
// members (or misbehaving clients) ask.
const CACHE_MS = 1_200;
const LIVE_EXTENSION_MS = 30 * 60 * 1000;
// "Playing next" is re-read on track change, right after a song is
// locked in (up_next_fetched_at cleared), and otherwise at most this often.
const UP_NEXT_MAX_AGE_MS = 30_000;
const UP_NEXT_CONFIRM_MS = 5_000; // until a locked-in song shows up in Spotify's queue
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
  let playback: HostPlayback | null = null;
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
      playback = p;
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

  // The rotation must never break sync: on any failure, log it and carry on.
  let songs: ActiveSong[] | null = null;
  let committed: ActiveSong | null = null;
  const rotationStep = async (step: () => Promise<void>) => {
    try {
      await step();
    } catch (e) {
      songs = null; // state unknown: don't add anything this time
      console.error(`rotation: lobby ${id}:`, e instanceof Error ? e.message : e);
    }
  };
  if (next) {
    await rotationStep(async () => {
      songs = await loadActiveSongs(admin, id);
      committed = songs.find((s) => s.status === "committed") ?? null;
      if (committed && isCommittedDone(committed, playback, null, now)) {
        await markPlayed(admin, committed);
        committed = null;
      }
    });
  }

  // "Playing next": refresh only when it can have changed, to spare Spotify's rate limits.
  let upNext: UpNextItem[] = (cached?.up_next as UpNextItem[] | undefined) ?? [];
  let upNextFetchedAt = cached?.up_next_fetched_at ?? null;
  const lockedIn = committed as ActiveSong | null;
  const upNextMaxAge = lockedIn && !lockedIn.seenInQueue ? UP_NEXT_CONFIRM_MS : UP_NEXT_MAX_AGE_MS;
  const upNextStale =
    !upNextFetchedAt || changed || cached?.track_uri !== (next?.trackUri ?? null) || now - new Date(upNextFetchedAt).getTime() > upNextMaxAge;
  if (next && hostToken && upNextStale) {
    const queue = await readQueue(hostToken);
    if (queue) {
      // Credit the locked-in song (its first appearance) to whoever suggested it.
      const index = lockedIn ? queue.findIndex((q) => sameTrack(lockedIn, q)) : -1;
      upNext = queue.slice(0, 10).map((q, i) => ({ ...q, suggestedBy: i === index ? lockedIn!.suggestedByName : null }));
      upNextFetchedAt = new Date(now).toISOString();
      if (lockedIn) {
        await rotationStep(async () => {
          if (index >= 0 && !lockedIn.seenInQueue) await markSeenInQueue(admin, lockedIn);
          if (isCommittedDone(lockedIn, playback, queue, now)) {
            await markPlayed(admin, lockedIn);
            committed = null;
          }
        });
      }
    }
  } else if (!next) {
    upNext = [];
  }

  // Keep exactly one song locked in while the host is playing.
  let feedAfter = cached?.feed_after ?? null;
  if (next?.isPlaying && hostToken && songs && !committed && (!feedAfter || new Date(feedAfter).getTime() <= now)) {
    const token = hostToken;
    const waiting: ActiveSong[] = songs;
    await rotationStep(async () => {
      const result = await commitNextSong(admin, id, waiting, token);
      feedAfter = result.waitMs ? new Date(now + result.waitMs).toISOString() : null;
      if (result.committed) upNextFetchedAt = null; // show it on the next poll
    });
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
    feed_after: feedAfter,
  };
  const { error: upsertError } = await admin.from("host_state").upsert(row);
  if (upsertError) console.error("host-state upsert failed", upsertError.message);

  if (next?.isPlaying) {
    await admin.from("lobbies").update({ live_until: new Date(now + LIVE_EXTENSION_MS).toISOString() }).eq("id", id);
  }

  return json({ live: true, serverNow: now, state: rowToDTO(row) });
}
