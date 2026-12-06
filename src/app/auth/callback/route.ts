import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { publicEnv } from "@/lib/env";
import { safeNextPath } from "@/lib/safe-redirect";
import { encrypt } from "@/lib/crypto";
import { fetchSpotifyProfile, SPOTIFY_SCOPES, SpotifyNotAllowlistedError } from "@/lib/spotify";
import { securityEvent } from "@/lib/security-log";

// Spotify → Supabase → here with ?code=. Exchange it for a session and, while
// we still can, capture the Spotify tokens: Supabase hands out the Spotify
// refresh token ONLY at this moment and never refreshes it for us.
export async function GET(request: NextRequest) {
  const siteUrl = publicEnv.siteUrl();
  const params = request.nextUrl.searchParams;
  const next = safeNextPath(params.get("next"));
  const fail = (code: string) => {
    securityEvent("auth_callback_failed", { code });
    return NextResponse.redirect(new URL(`/?error=${code}`, siteUrl));
  };

  if (params.get("error")) {
    const errorCode = params.get("error_code");
    const description = params.get("error_description") ?? "";
    // Logged so failed logins can be diagnosed from Vercel logs (no secrets here).
    console.warn(`auth callback error: error=${params.get("error")} code=${errorCode} description=${description}`);
    // Spotify doesn't verify emails, so on first login Supabase emails a
    // confirmation link and bounces the login until it's clicked.
    if (errorCode === "provider_email_needs_verification") return fail("verify_email");
    if (errorCode === "over_email_send_rate_limit") return fail("email_rate_limited");
    if (errorCode === "signup_disabled" || /signups? not allowed/i.test(description)) return fail("signup_disabled");
    // Supabase can't read the Spotify profile: in Development Mode Spotify
    // refuses accounts that aren't under User Management.
    if (/user profile from external provider/i.test(description)) return fail("not_allowlisted");
    return fail(params.get("error") === "access_denied" ? "spotify_denied" : "login_failed");
  }
  const code = params.get("code");
  if (!code) return fail("missing_code");

  const supabase = await createClient();
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  if (error || !data.session) return fail("session_failed");

  const { session, user } = data;
  const signOutAndFail = async (code: string) => {
    await supabase.auth.signOut();
    return fail(code);
  };

  if (!session.provider_token || !session.provider_refresh_token) {
    // Without a refresh token we can't control playback later. Don't leave
    // the user half-logged-in; make them try again.
    return signOutAndFail("spotify_tokens_missing");
  }

  try {
    const profile = await fetchSpotifyProfile(session.provider_token);
    const admin = createAdminClient();

    const { error: profileError } = await admin
      .from("profiles")
      .update({
        spotify_id: profile.id,
        display_name: profile.displayName,
        avatar_url: profile.avatarUrl,
        product: profile.product,
        updated_at: new Date().toISOString(),
      })
      .eq("id", user.id);
    if (profileError) throw profileError;

    const { error: tokenError } = await admin.from("spotify_tokens").upsert({
      user_id: user.id,
      refresh_token_enc: encrypt(session.provider_refresh_token),
      access_token_enc: encrypt(session.provider_token),
      // Spotify access tokens last 1 hour; Supabase doesn't tell us the exact
      // expiry, so assume a little less.
      expires_at: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
      scopes: SPOTIFY_SCOPES,
      updated_at: new Date().toISOString(),
    });
    if (tokenError) throw tokenError;
  } catch (e) {
    if (e instanceof SpotifyNotAllowlistedError) return signOutAndFail("not_allowlisted");
    console.error("auth callback: failed to store Spotify tokens", e);
    return signOutAndFail("token_store_failed");
  }

  return NextResponse.redirect(new URL(next, siteUrl));
}
