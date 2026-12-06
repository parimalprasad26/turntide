import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { publicEnv } from "@/lib/env";
import { safeNextPath } from "@/lib/safe-redirect";
import { SPOTIFY_SCOPES } from "@/lib/spotify";

// GET /auth/login?next=/join/abc → Spotify consent screen (via Supabase, PKCE).
export async function GET(request: NextRequest) {
  const siteUrl = publicEnv.siteUrl();
  const next = safeNextPath(request.nextUrl.searchParams.get("next"));

  // The PKCE verifier cookie is set on this host, so the callback must land on
  // the same host. Normalise localhost → 127.0.0.1 (Spotify requires the latter).
  // Use the real Host header: in dev, request.nextUrl.host reports "localhost"
  // even for 127.0.0.1, which made this redirect loop forever.
  const requestHost = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (requestHost && requestHost !== new URL(siteUrl).host) {
    return NextResponse.redirect(new URL(`/auth/login?next=${encodeURIComponent(next)}`, siteUrl));
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "spotify",
    options: {
      redirectTo: `${siteUrl}/auth/callback?next=${encodeURIComponent(next)}`,
      scopes: SPOTIFY_SCOPES,
    },
  });
  if (error || !data.url) {
    return NextResponse.redirect(new URL("/?error=login_failed", siteUrl));
  }
  return NextResponse.redirect(data.url);
}
