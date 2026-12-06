import "server-only";

// Permissions requested at login. Playback control is needed from S2 on;
// asking now avoids making everyone log in again later.
export const SPOTIFY_SCOPES = [
  "user-read-email",
  "user-read-private",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
].join(" ");

export interface SpotifyProfile {
  id: string;
  displayName: string;
  avatarUrl: string | null;
  product: string | null;
}

export class SpotifyNotAllowlistedError extends Error {
  constructor() {
    super("This Spotify account isn't on the app's allowlist (Spotify dashboard → User Management).");
    this.name = "SpotifyNotAllowlistedError";
  }
}

export async function fetchSpotifyProfile(accessToken: string): Promise<SpotifyProfile> {
  const res = await fetch("https://api.spotify.com/v1/me", {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  // Development Mode apps return 403 for accounts not added under User Management.
  if (res.status === 403) throw new SpotifyNotAllowlistedError();
  if (!res.ok) throw new Error(`Spotify /me failed (${res.status})`);
  const me = await res.json();
  return {
    id: me.id,
    displayName: (me.display_name || me.id || "Listener").slice(0, 60),
    avatarUrl: me.images?.[0]?.url ?? null,
    product: me.product ?? null,
  };
}
