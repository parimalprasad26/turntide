import { NextResponse } from "next/server";
import { getUserId } from "@/lib/route-auth";
import { getAccessTokenForUser, spotifyApiBase, SpotifyNotConnectedError } from "@/lib/spotify-server";

// Gives a signed-in user THEIR OWN short-lived Spotify access token, so their
// browser can control their own Spotify app directly (lowest latency).
// The long-lived refresh token never leaves the server.
export async function GET() {
  const userId = await getUserId();
  if (!userId) return NextResponse.json({ error: "not_authenticated" }, { status: 401 });
  try {
    const { accessToken, expiresAt } = await getAccessTokenForUser(userId);
    return NextResponse.json(
      { accessToken, expiresAt, apiBase: spotifyApiBase(accessToken) },
      { headers: { "Cache-Control": "no-store, private" } },
    );
  } catch (e) {
    if (e instanceof SpotifyNotConnectedError) return NextResponse.json({ error: "spotify_not_connected" }, { status: 409 });
    console.error("token route failed", e);
    return NextResponse.json({ error: "unknown" }, { status: 500 });
  }
}
