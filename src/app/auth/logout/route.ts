import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { publicEnv } from "@/lib/env";

// POST only, so a link or image tag on another site can't log you out.
// Logging out also deletes the stored (encrypted) Spotify tokens: nothing of
// yours stays usable on the server after you leave (data minimisation).
export async function POST() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const userId = data?.claims?.sub;
  if (userId) {
    const { error } = await createAdminClient().from("spotify_tokens").delete().eq("user_id", userId);
    if (error) console.error("logout: failed to delete Spotify tokens", error.message);
  }
  await supabase.auth.signOut({ scope: "global" }); // end sessions on every device
  return NextResponse.redirect(new URL("/", publicEnv.siteUrl()), { status: 303 });
}
