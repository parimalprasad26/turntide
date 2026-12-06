import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { publicEnv } from "@/lib/env";
import { e2eAllowed } from "@/lib/e2e";

// Live checks for a self-hosted deployment, shown on /setup. Reports ONLY
// whether things are set and working, never the values themselves.

export interface Check {
  id: string;
  label: string;
  status: "ok" | "fail" | "warn" | "manual";
  detail?: string;
  fix?: string;
}

const REQUIRED_ENV = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SECRET_KEY",
  "SPOTIFY_CLIENT_ID",
  "SPOTIFY_CLIENT_SECRET",
  "TOKEN_ENC_KEY",
] as const;

// NEXT_PUBLIC_* must be read literally to be available in every runtime.
function envValue(name: (typeof REQUIRED_ENV)[number]): string | undefined {
  switch (name) {
    case "NEXT_PUBLIC_SUPABASE_URL":
      return process.env.NEXT_PUBLIC_SUPABASE_URL;
    case "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY":
      return process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    default:
      return process.env[name];
  }
}

export interface SetupReport {
  checks: Check[];
  complete: boolean;
  siteUrl: string | null;
  supabaseUrl: string | null;
}

export async function runSetupChecks(): Promise<SetupReport> {
  const checks: Check[] = [];
  const missing = REQUIRED_ENV.filter((n) => !envValue(n));
  checks.push(
    missing.length === 0
      ? { id: "env", label: "Environment variables are set", status: "ok" }
      : {
          id: "env",
          label: "Environment variables are set",
          status: "fail",
          detail: `Missing: ${missing.join(", ")}`,
          fix: "Add them in Vercel → Project → Settings → Environment Variables (see .env.example), then redeploy.",
        },
  );

  const encKey = process.env.TOKEN_ENC_KEY;
  if (encKey) {
    const ok = Buffer.from(encKey, "base64").length === 32;
    checks.push({
      id: "enc-key",
      label: "Token encryption key is valid",
      status: ok ? "ok" : "fail",
      fix: ok ? undefined : "TOKEN_ENC_KEY must be 32 random bytes, base64. Generate one with: openssl rand -base64 32",
    });
  }

  let siteUrl: string | null = null;
  try {
    siteUrl = publicEnv.siteUrl();
  } catch {
    siteUrl = null;
  }
  checks.push({
    id: "https",
    label: "Site is served over HTTPS",
    status: siteUrl?.startsWith("https://") ? "ok" : "warn",
    detail: siteUrl ? undefined : "Site URL unknown",
    fix: siteUrl?.startsWith("https://") ? undefined : "Fine for local development. Real deployments (e.g. Vercel) are HTTPS automatically.",
  });

  const supabaseUrl = envValue("NEXT_PUBLIC_SUPABASE_URL") ?? null;
  const publishable = envValue("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");

  // Supabase Auth settings (public endpoint): reachable, Spotify on, email off.
  if (supabaseUrl && publishable) {
    try {
      const res = await fetch(`${supabaseUrl}/auth/v1/settings`, { headers: { apikey: publishable }, cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const s = (await res.json()) as { external?: Record<string, boolean> };
      checks.push({ id: "supabase", label: "Supabase is reachable with the publishable key", status: "ok" });
      checks.push({
        id: "spotify-provider",
        label: "Spotify login is enabled in Supabase",
        status: s.external?.spotify ? "ok" : "fail",
        fix: s.external?.spotify
          ? undefined
          : "Supabase → Authentication → Sign In / Providers → Spotify: enable it and paste your Spotify Client ID and Secret.",
      });
      checks.push({
        id: "email-off",
        label: "Email/password sign-up is disabled (Spotify only)",
        status: s.external?.email ? "fail" : "ok",
        fix: s.external?.email
          ? "Supabase → Authentication → Sign In / Providers → Email: turn it off. Otherwise anyone can sign up without Spotify."
          : undefined,
      });
    } catch {
      checks.push({
        id: "supabase",
        label: "Supabase is reachable with the publishable key",
        status: "fail",
        fix: "Check NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY.",
      });
    }
  }

  // Secret key + database schema (migrations / setup.sql applied).
  if (supabaseUrl && process.env.SUPABASE_SECRET_KEY) {
    try {
      const admin = createAdminClient();
      const { error: tableError } = await admin.from("song_suggestions").select("id", { head: true, count: "exact" }).limit(1);
      if (tableError) throw tableError;
      // Newest piece of the schema: the song rotation.
      const { error: newestError } = await admin.from("song_suggestions").select("boosted_at").limit(1);
      const { data: fnData, error: fnError } = await admin.rpc("suggest_song_for", {
        p_user: null,
        target_lobby_id: null,
        uri: null,
        name: null,
        artist_names: null,
        art_url: null,
        duration: null,
      });
      const schemaOk = !newestError && !fnError && (fnData as { error?: string } | null)?.error === "not_authenticated";
      checks.push({ id: "secret-key", label: "Server secret key works", status: "ok" });
      checks.push({
        id: "schema",
        label: "Database is set up (all migrations applied)",
        status: schemaOk ? "ok" : "fail",
        fix: schemaOk ? undefined : "Run supabase/setup.sql in Supabase → SQL Editor (or `supabase db push`).",
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e);
      const missingTable = /does not exist|schema cache|relation/i.test(msg);
      checks.push(
        missingTable
          ? { id: "secret-key", label: "Server secret key works", status: "ok" }
          : { id: "secret-key", label: "Server secret key works", status: "fail", fix: "Check SUPABASE_SECRET_KEY (Project Settings → API Keys → Secret keys)." },
      );
      if (missingTable) {
        checks.push({
          id: "schema",
          label: "Database is set up (all migrations applied)",
          status: "fail",
          fix: "Run supabase/setup.sql in Supabase → SQL Editor (or `supabase db push`).",
        });
      }
    }
  }

  // Spotify app credentials (client-credentials token). Skipped in automated tests.
  if (process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET) {
    if (e2eAllowed()) {
      checks.push({ id: "spotify-app", label: "Spotify app credentials work", status: "warn", detail: "Skipped in test mode" });
    } else {
      try {
        const res = await fetch("https://accounts.spotify.com/api/token", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: "Basic " + Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString("base64"),
          },
          body: "grant_type=client_credentials",
          cache: "no-store",
        });
        checks.push({
          id: "spotify-app",
          label: "Spotify app credentials work",
          status: res.ok ? "ok" : "fail",
          fix: res.ok ? undefined : "Check SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET (Spotify Developer Dashboard → your app → Settings).",
        });
      } catch {
        checks.push({ id: "spotify-app", label: "Spotify app credentials work", status: "warn", detail: "Couldn't reach Spotify" });
      }
    }
  }

  checks.push({
    id: "hook",
    label: "Spotify-only sign-up hook is enabled",
    status: "manual",
    fix: "Supabase → Authentication → Hooks → Before User Created → Postgres function → public.hook_before_user_created. (Can't be checked from here.)",
  });

  const complete = checks.every((c) => c.status === "ok" || c.status === "manual" || (c.status === "warn" && c.id === "https"));
  return { checks, complete, siteUrl, supabaseUrl };
}
