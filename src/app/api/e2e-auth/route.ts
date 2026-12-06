import { securityEvent } from "@/lib/security-log";
import { NextResponse, type NextRequest } from "next/server";
import { randomBytes, createHash } from "node:crypto";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { encrypt } from "@/lib/crypto";
import { e2eAllowed } from "@/lib/e2e";

// TEST-ONLY sign-in for Playwright (real Spotify OAuth can't be automated).
// Disabled unless ALLOW_E2E_AUTH=true, and always disabled on Vercel production.
// Creates/signs in users named e2e-<name>@turntide.test; global teardown deletes them.
export async function POST(request: NextRequest) {
  if (!e2eAllowed()) {
    if (process.env.VERCEL_ENV) securityEvent("e2e_route_blocked", { route: "e2e-auth" });
    return new NextResponse("Not found", { status: 404 });
  }

  const body = await request.json().catch(() => ({}));
  const name = String(body.name ?? "").toLowerCase();
  if (!/^[a-z0-9-]{1,30}$/.test(name)) return NextResponse.json({ error: "bad name" }, { status: 400 });

  const email = `e2e-${name}@turntide.test`;
  // Deterministic per-user password derived from a server secret, so the
  // route can sign the same user in again without storing anything.
  const password = createHash("sha256").update(`${process.env.SUPABASE_SECRET_KEY}:${email}`).digest("base64url");
  const product = body.product === "free" ? "free" : "premium";

  const admin = createAdminClient();
  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: `E2E ${name}` },
  });
  if (createError && !/already|registered|exists/i.test(createError.message)) {
    return NextResponse.json({ error: createError.message }, { status: 500 });
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error || !data.user) return NextResponse.json({ error: error?.message ?? "sign-in failed" }, { status: 500 });

  await admin
    .from("profiles")
    .update({ product, spotify_id: `e2e-${name}-${randomBytes(3).toString("hex")}` })
    .eq("id", data.user.id);

  // Fake Spotify tokens: "e2e-…" tokens are routed to /api/e2e-spotify (also test-only).
  const spotifyToken = `e2e-token-${name}`;
  await admin.from("spotify_tokens").upsert({
    user_id: data.user.id,
    access_token_enc: encrypt(spotifyToken),
    refresh_token_enc: encrypt(`e2e-refresh-${name}`),
    expires_at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
    scopes: "e2e",
  });

  return NextResponse.json({ userId: data.user.id, spotifyToken, created: Boolean(created?.user) });
}
