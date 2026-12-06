import "server-only";
import { cookies } from "next/headers";
import { io } from "next/cache";
import { createServerClient } from "@supabase/ssr";
import { publicEnv } from "@/lib/env";

// Per-request client acting as the signed-in user (RLS applies).
export async function createClient() {
  const cookieStore = await cookies();
  // Supabase checks token expiry with Date.now(). Tell Next that request-time
  // IO follows, so it isn't captured while prerendering (no-op during requests).
  await io();
  return createServerClient(publicEnv.supabaseUrl(), publicEnv.supabaseKey(), {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          for (const { name, value, options } of cookiesToSet) cookieStore.set(name, value, options);
        } catch {
          // Called from a Server Component, where cookies are read-only.
          // The proxy refreshes the session, so this is safe to ignore.
        }
      },
    },
  });
}
