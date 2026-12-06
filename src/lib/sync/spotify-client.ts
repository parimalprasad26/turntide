// Browser-side Spotify Web API client for controlling the CURRENT user's own
// Spotify (their phone/laptop app). Uses a short-lived access token from
// /api/spotify/token; the refresh token never reaches the browser.
import { observedAt, type PlayerState } from "./math";

export interface TokenInfo {
  accessToken: string;
  expiresAt: number;
  apiBase: string;
}

export class SpotifyApiError extends Error {
  constructor(
    public status: number,
    public reason: string,
  ) {
    super(`Spotify API ${status}${reason ? ` (${reason})` : ""}`);
    this.name = "SpotifyApiError";
  }
}

export interface Device {
  id: string;
  name: string;
  type: string;
  isActive: boolean;
}

export interface TrackResult {
  uri: string;
  name: string;
  artists: string;
  albumArtUrl: string | null;
  durationMs: number | null;
}

export interface FollowerReading {
  state: PlayerState | null; // client clock
  deviceId: string | null;
  deviceName: string | null;
}

export interface PlaybackClient {
  getPlayer(): Promise<FollowerReading>;
  getDevices(): Promise<Device[]>;
  play(args: { uri: string; positionMs: number; deviceId?: string | null }): Promise<void>;
  resume(deviceId?: string | null): Promise<void>;
  pause(): Promise<void>;
  seek(positionMs: number): Promise<void>;
}

export async function fetchToken(): Promise<TokenInfo> {
  const res = await fetch("/api/spotify/token", { cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new SpotifyApiError(res.status, body.error ?? "token");
  return body as TokenInfo;
}

export class BrowserSpotifyClient implements PlaybackClient {
  private token: TokenInfo | null = null;

  constructor(private readonly loadToken: () => Promise<TokenInfo> = fetchToken) {}

  private async auth(force = false): Promise<TokenInfo> {
    if (force || !this.token || this.token.expiresAt - Date.now() < 60_000) this.token = await this.loadToken();
    return this.token;
  }

  private async call(
    method: string,
    path: string,
    body?: unknown,
    retried = false,
  ): Promise<{ status: number; data: Record<string, unknown> | null; t0: number; t1: number }> {
    const tok = await this.auth(retried);
    const t0 = Date.now();
    const res = await fetch(`${tok.apiBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${tok.accessToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t1 = Date.now();
    if (res.status === 401 && !retried) return this.call(method, path, body, true);
    const text = await res.text();
    let data: Record<string, unknown> | null = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.status >= 400) {
      const err = (data?.error ?? {}) as { reason?: string; message?: string };
      throw new SpotifyApiError(res.status, err.reason ?? err.message ?? "");
    }
    return { status: res.status, data, t0, t1 };
  }

  async getPlayer(): Promise<FollowerReading> {
    const r = await this.call("GET", "/v1/me/player?additional_types=episode");
    const d = r.data as {
      is_playing?: boolean;
      progress_ms?: number;
      device?: { id: string; name: string };
      item?: { uri: string; duration_ms?: number };
    } | null;
    if (r.status === 204 || !d?.item) return { state: null, deviceId: d?.device?.id ?? null, deviceName: d?.device?.name ?? null };
    return {
      state: {
        trackUri: d.item.uri,
        progressMs: d.progress_ms ?? 0,
        observedAt: observedAt(r.t0, r.t1),
        isPlaying: Boolean(d.is_playing),
        durationMs: d.item.duration_ms ?? null,
      },
      deviceId: d.device?.id ?? null,
      deviceName: d.device?.name ?? null,
    };
  }

  async searchTracks(query: string): Promise<TrackResult[]> {
    const q = query.trim().slice(0, 100);
    if (!q) return [];
    const r = await this.call("GET", `/v1/search?type=track&limit=8&q=${encodeURIComponent(q)}`);
    const items = ((r.data?.tracks as { items?: Array<Record<string, unknown>> } | undefined)?.items ?? []) as Array<{
      uri: string;
      name: string;
      duration_ms?: number;
      artists?: Array<{ name: string }>;
      album?: { images?: Array<{ url: string }> };
    }>;
    return items.map((t) => ({
      uri: t.uri,
      name: t.name,
      artists: (t.artists ?? []).map((a) => a.name).join(", "),
      albumArtUrl: t.album?.images?.at(-1)?.url ?? t.album?.images?.[0]?.url ?? null,
      durationMs: t.duration_ms ?? null,
    }));
  }

  async getDevices(): Promise<Device[]> {
    const r = await this.call("GET", "/v1/me/player/devices");
    const list = ((r.data?.devices as Array<Record<string, unknown>>) ?? []).filter((d) => !d.is_restricted && d.id);
    return list.map((d) => ({ id: String(d.id), name: String(d.name), type: String(d.type), isActive: Boolean(d.is_active) }));
  }

  async play({ uri, positionMs, deviceId }: { uri: string; positionMs: number; deviceId?: string | null }) {
    const q = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : "";
    await this.call("PUT", `/v1/me/player/play${q}`, { uris: [uri], position_ms: positionMs });
  }

  async resume(deviceId?: string | null) {
    const q = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : "";
    await this.call("PUT", `/v1/me/player/play${q}`);
  }

  async pause() {
    await this.call("PUT", "/v1/me/player/pause");
  }

  async seek(positionMs: number) {
    await this.call("PUT", `/v1/me/player/seek?position_ms=${Math.round(positionMs)}`);
  }
}
