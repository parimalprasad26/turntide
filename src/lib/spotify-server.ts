import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { decrypt, encrypt } from "@/lib/crypto";
import { publicEnv } from "@/lib/env";
import { observedAt } from "@/lib/sync/math";
import { e2eAllowed } from "@/lib/e2e";

export class SpotifyNotConnectedError extends Error {
  constructor() {
    super("Spotify isn't connected for this user (log in again).");
    this.name = "SpotifyNotConnectedError";
  }
}

const E2E_TOKEN_PREFIX = "e2e-";


// Test users get tokens like "e2e-…" and talk to the in-app fake Spotify.
export function spotifyApiBase(accessToken: string): string {
  if (accessToken.startsWith(E2E_TOKEN_PREFIX) && e2eAllowed()) return `${publicEnv.siteUrl()}/api/e2e-spotify`;
  return "https://api.spotify.com";
}

export interface AccessToken {
  accessToken: string;
  expiresAt: number;
}

// One refresh per user at a time within this server instance.
const inflight = new Map<string, Promise<AccessToken>>();

export function getAccessTokenForUser(userId: string): Promise<AccessToken> {
  const existing = inflight.get(userId);
  if (existing) return existing;
  const p = loadOrRefresh(userId).finally(() => inflight.delete(userId));
  inflight.set(userId, p);
  return p;
}

async function loadOrRefresh(userId: string): Promise<AccessToken> {
  const admin = createAdminClient();
  const { data: row, error } = await admin
    .from("spotify_tokens")
    .select("access_token_enc, refresh_token_enc, expires_at, updated_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!row) throw new SpotifyNotConnectedError();

  const expiresAt = row.expires_at ? new Date(row.expires_at).getTime() : 0;
  if (row.access_token_enc && expiresAt - Date.now() > 60_000) {
    return { accessToken: decrypt(row.access_token_enc), expiresAt };
  }

  const refreshToken = decrypt(row.refresh_token_enc);
  if (refreshToken.startsWith(E2E_TOKEN_PREFIX)) throw new SpotifyNotConnectedError();

  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error("SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET not configured");

  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64"),
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    cache: "no-store",
  });
  if (res.status === 400 || res.status === 401) throw new SpotifyNotConnectedError(); // revoked / invalid_grant
  if (!res.ok) throw new Error(`Spotify token refresh failed (${res.status})`);
  const tok = (await res.json()) as { access_token: string; expires_in: number; refresh_token?: string };
  const newExpiresAt = Date.now() + tok.expires_in * 1000;

  // Optimistic write: only if nobody else refreshed since we read the row
  // (e.g. another server instance). If someone did, use their token instead.
  const { data: updated, error: updateError } = await admin
    .from("spotify_tokens")
    .update({
      access_token_enc: encrypt(tok.access_token),
      // Spotify may rotate the refresh token; always keep the newest.
      ...(tok.refresh_token ? { refresh_token_enc: encrypt(tok.refresh_token) } : {}),
      expires_at: new Date(newExpiresAt).toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", userId)
    .eq("updated_at", row.updated_at)
    .select("user_id");
  if (updateError) throw updateError;
  if (!updated || updated.length === 0) {
    const { data: winner } = await admin
      .from("spotify_tokens")
      .select("access_token_enc, expires_at")
      .eq("user_id", userId)
      .single();
    if (winner?.access_token_enc && winner.expires_at) {
      return { accessToken: decrypt(winner.access_token_enc), expiresAt: new Date(winner.expires_at).getTime() };
    }
  }
  return { accessToken: tok.access_token, expiresAt: newExpiresAt };
}

export interface HostPlayback {
  trackUri: string;
  trackName: string;
  artists: string;
  albumArtUrl: string | null;
  durationMs: number | null;
  progressMs: number;
  isPlaying: boolean;
  observedAt: number; // server clock
}

export type ReadPlayerResult =
  | { status: "ok"; playback: HostPlayback | null }
  | { status: "rate_limited"; retryAfterMs: number }
  | { status: "error"; httpStatus: number };

export async function readPlayer(accessToken: string): Promise<ReadPlayerResult> {
  const t0 = Date.now();
  const res = await fetch(`${spotifyApiBase(accessToken)}/v1/me/player?additional_types=episode`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  const t1 = Date.now();
  if (res.status === 204) return { status: "ok", playback: null };
  if (res.status === 429) return { status: "rate_limited", retryAfterMs: Number(res.headers.get("retry-after") ?? "1") * 1000 };
  if (!res.ok) return { status: "error", httpStatus: res.status };
  const d = await res.json();
  if (!d?.item) return { status: "ok", playback: null };
  return {
    status: "ok",
    playback: {
      trackUri: d.item.uri,
      trackName: d.item.name,
      artists: (d.item.artists?.map((a: { name: string }) => a.name).join(", ") || d.item.show?.name || "").slice(0, 200),
      albumArtUrl: d.item.album?.images?.[0]?.url ?? d.item.images?.[0]?.url ?? null,
      durationMs: d.item.duration_ms ?? null,
      progressMs: d.progress_ms ?? 0,
      isPlaying: Boolean(d.is_playing),
      observedAt: observedAt(t0, t1),
    },
  };
}

export type QueueResult = "ok" | "no_active_device" | "rate_limited" | "refused" | "unknown";

export async function addToQueue(accessToken: string, trackUri: string): Promise<QueueResult> {
  const res = await fetch(`${spotifyApiBase(accessToken)}/v1/me/player/queue?uri=${encodeURIComponent(trackUri)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  if (res.ok) return "ok";
  if (res.status === 404) return "no_active_device";
  if (res.status === 429) return "rate_limited";
  console.error(`add to queue failed (${res.status})`);
  return res.status >= 500 ? "unknown" : "refused"; // after a 5xx the song may or may not have been added
}

export interface TrackInfo {
  uri: string;
  name: string;
  artists: string;
  albumArtUrl: string | null;
  durationMs: number | null;
}

const SPOTIFY_IMAGE = /^https:\/\/(i\.scdn\.co|[a-z0-9-]+\.spotifycdn\.com)\//;

// Authoritative track metadata from Spotify (never trust names/art sent by a browser).
export async function lookupTrack(accessToken: string, uri: string): Promise<TrackInfo | null> {
  const m = /^spotify:(track|episode):([A-Za-z0-9]{1,64})$/.exec(uri);
  if (!m) return null;
  const [, kind, id] = m;
  const res = await fetch(`${spotifyApiBase(accessToken)}/v1/${kind}s/${id}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  if (!res.ok) return null;
  const t = await res.json();
  if (t?.uri !== uri || typeof t?.name !== "string") return null;
  const art: string | undefined = t.album?.images?.at(-1)?.url ?? t.images?.at(-1)?.url;
  return {
    uri,
    name: t.name.slice(0, 300),
    artists: ((t.artists ?? []).map((a: { name: string }) => a.name).join(", ") || t.show?.name || "").slice(0, 300),
    albumArtUrl: art && SPOTIFY_IMAGE.test(art) ? art : null,
    durationMs: Number.isFinite(t.duration_ms) ? t.duration_ms : null,
  };
}

export interface QueueItem {
  uri: string;
  name: string;
  artists: string;
  albumArtUrl: string | null;
}

// The next songs in a user's Spotify queue (what will play after the current one).
export async function readQueue(accessToken: string, limit = 20): Promise<QueueItem[] | null> {
  const res = await fetch(`${spotifyApiBase(accessToken)}/v1/me/player/queue`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { queue?: Array<Record<string, unknown>> };
  return (body.queue ?? []).slice(0, limit).map((t) => {
    const item = t as {
      uri: string;
      name: string;
      artists?: Array<{ name: string }>;
      album?: { images?: Array<{ url: string }> };
      images?: Array<{ url: string }>;
      show?: { name: string };
    };
    const art = item.album?.images?.at(-1)?.url ?? item.images?.at(-1)?.url;
    return {
      uri: item.uri,
      name: String(item.name ?? "").slice(0, 300),
      artists: ((item.artists ?? []).map((a) => a.name).join(", ") || item.show?.name || "").slice(0, 300),
      albumArtUrl: art && SPOTIFY_IMAGE.test(art) ? art : null,
    };
  });
}
