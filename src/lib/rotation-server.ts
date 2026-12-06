import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { orderRotation, sameTrack, TURN_MEMORY_MS, type RotationSong } from "@/lib/rotation";
import { addToQueue, type HostPlayback, type QueueItem } from "@/lib/spotify-server";

export interface ActiveSong extends RotationSong {
  uri: string;
  name: string;
  artists: string;
  albumArtUrl: string | null;
  suggestedByName: string;
  status: "pending" | "committed";
  committedAt: number;
  seenInQueue: boolean;
  retryAfter: number;
}

const ms = (iso: string | null) => (iso ? new Date(iso).getTime() : 0);

// Waiting and locked-in songs. Works with the user's client (RLS) or the admin client.
export async function loadActiveSongs(db: SupabaseClient, lobbyId: string): Promise<ActiveSong[]> {
  const { data, error } = await db
    .from("song_suggestions")
    .select(
      "id, track_uri, track_name, artists, album_art_url, status, suggested_by, created_at, committed_at, seen_in_queue_at, boosted_at, retry_after, profiles(display_name)",
    )
    .eq("lobby_id", lobbyId)
    .in("status", ["pending", "committed"]);
  if (error) throw new Error(`loading the rotation failed: ${error.message}`);
  return data.map((r) => ({
    id: r.id,
    userId: r.suggested_by,
    createdAt: ms(r.created_at),
    boostedAt: r.boosted_at ? ms(r.boosted_at) : null,
    uri: r.track_uri,
    name: r.track_name,
    artists: r.artists ?? "",
    albumArtUrl: r.album_art_url,
    suggestedByName: (r.profiles as unknown as { display_name: string } | null)?.display_name ?? "Someone",
    status: r.status,
    committedAt: ms(r.committed_at),
    seenInQueue: Boolean(r.seen_in_queue_at),
    retryAfter: ms(r.retry_after),
  }));
}

export async function inPlayOrder(db: SupabaseClient, lobbyId: string, songs: ActiveSong[]): Promise<ActiveSong[]> {
  const pending = songs.filter((s) => s.status === "pending");
  if (pending.length === 0) return [];
  const { data, error } = await db
    .from("song_suggestions")
    .select("suggested_by, committed_at")
    .eq("lobby_id", lobbyId)
    .gt("committed_at", new Date(Date.now() - TURN_MEMORY_MS).toISOString())
    .order("committed_at", { ascending: true });
  if (error) throw new Error(`loading turns failed: ${error.message}`);
  // Ascending, so each person's latest turn wins.
  return orderRotation(pending, new Map(data.map((r) => [r.suggested_by, ms(r.committed_at)])));
}

// Clock and polling slack when checking that a song started after it was locked in.
const START_SLACK_MS = 3_000;
// Never showed up in Spotify's queue: stop waiting for it after this long.
const UNSEEN_LIMIT_MS = 10 * 60_000;

// Is the locked-in song finished with (started playing, or gone from the queue)?
export function isCommittedDone(song: ActiveSong, playing: HostPlayback | null, queue: QueueItem[] | null, now: number): boolean {
  if (playing && sameTrack(song, { uri: playing.trackUri, name: playing.trackName, artists: playing.artists })) {
    // Not if this is an earlier play of the same song that was already on.
    if (playing.observedAt - playing.progressMs >= song.committedAt - START_SLACK_MS) return true;
  }
  if (!playing || !queue || queue.some((q) => sameTrack(song, q))) return false;
  return song.seenInQueue || now - song.committedAt > UNSEEN_LIMIT_MS;
}

export async function markPlayed(admin: SupabaseClient, song: ActiveSong) {
  const { error } = await admin
    .from("song_suggestions")
    .update({ status: "played", decided_at: new Date().toISOString() })
    .eq("id", song.id)
    .eq("status", "committed");
  if (error) throw new Error(`marking a song played failed: ${error.message}`);
}

export async function markSeenInQueue(admin: SupabaseClient, song: ActiveSong) {
  await admin.from("song_suggestions").update({ seen_in_queue_at: new Date().toISOString() }).eq("id", song.id);
}

/**
 * Locks in the next song: claims it in the database first (a unique index
 * allows one per lobby, so simultaneous requests can't add two), then adds it
 * to the host's Spotify queue. Returns how long to wait before trying again,
 * or 0 if there's nothing to wait for.
 */
export async function commitNextSong(
  admin: SupabaseClient,
  lobbyId: string,
  songs: ActiveSong[],
  hostToken: string,
): Promise<{ committed: boolean; waitMs: number }> {
  const now = Date.now();
  const song = (await inPlayOrder(admin, lobbyId, songs)).find((s) => s.retryAfter <= now);
  if (!song) return { committed: false, waitMs: 0 };

  const { data: claimed, error } = await admin
    .from("song_suggestions")
    .update({ status: "committed", committed_at: new Date(now).toISOString(), seen_in_queue_at: null })
    .eq("id", song.id)
    .eq("status", "pending")
    .select("id");
  if (error && error.code !== "23505") throw new Error(`claiming a song failed: ${error.message}`);
  if (!claimed?.length) return { committed: false, waitMs: 0 }; // another request won, or it was just removed

  // If this throws or returns "unknown", Spotify may have added the song, so it
  // stays locked in: better to risk losing a song than playing it twice.
  const result = await addToQueue(hostToken, song.uri);
  if (result === "ok" || result === "unknown") return { committed: true, waitMs: 0 };

  // Definitely not added: give the turn back.
  const temporary = result === "no_active_device" || result === "rate_limited";
  const { error: undoError } = await admin
    .from("song_suggestions")
    .update({
      status: "pending",
      committed_at: null,
      // Spotify refused this particular song: let others go first for a while.
      ...(temporary ? {} : { retry_after: new Date(now + 10 * 60_000).toISOString() }),
    })
    .eq("id", song.id)
    .eq("status", "committed");
  if (undoError) throw new Error(`returning a song to the rotation failed: ${undoError.message}`);
  return { committed: false, waitMs: temporary ? 30_000 : 5_000 };
}
