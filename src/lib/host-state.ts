// Shape of the host's playback as sent to clients (API and Realtime rows).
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
  };
}
