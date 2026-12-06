// Shape of the host's playback as sent to clients (API and Realtime rows).
export interface UpNextItem {
  uri: string;
  name: string;
  artists: string;
  albumArtUrl: string | null;
  suggestedBy: string | null; // display name of the friend who suggested it, if any
}

export interface HostStateDTO {
  trackUri: string | null;
  trackName: string | null;
  artists: string | null;
  albumArtUrl: string | null;
  durationMs: number | null;
  progressMs: number;
  isPlaying: boolean;
  observedAt: number; // server clock, ms
  version: number;
  status: "ok" | "host_idle" | "host_not_connected" | "rate_limited";
  upNext: UpNextItem[];
}

export interface HostStateRow {
  lobby_id: string;
  track_uri: string | null;
  track_name: string | null;
  artists: string | null;
  album_art_url: string | null;
  duration_ms: number | null;
  progress_ms: number;
  is_playing: boolean;
  observed_at: string;
  fetched_at: string;
  version: number;
  status: HostStateDTO["status"];
  up_next?: UpNextItem[];
  up_next_fetched_at?: string | null;
  feed_after?: string | null; // don't add songs to the host's queue before this
}

export function rowToDTO(row: HostStateRow): HostStateDTO {
  return {
    trackUri: row.track_uri,
    trackName: row.track_name,
    artists: row.artists,
    albumArtUrl: row.album_art_url,
    durationMs: row.duration_ms,
    progressMs: row.progress_ms,
    isPlaying: row.is_playing,
    observedAt: new Date(row.observed_at).getTime(),
    version: row.version,
    status: row.status,
    upNext: Array.isArray(row.up_next) ? row.up_next : [],
  };
}
