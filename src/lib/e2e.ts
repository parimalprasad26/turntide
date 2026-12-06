import "server-only";

// Test-only routes (/api/e2e-auth, /api/e2e-spotify, generated e2e lyrics…)
// work ONLY when explicitly enabled AND pointed at a local Supabase. Even if
// ALLOW_E2E_AUTH leaked into a real deployment, they stay off.
export function e2eAllowed(): boolean {
  if (process.env.ALLOW_E2E_AUTH !== "true" || process.env.VERCEL_ENV === "production") return false;
  try {
    const host = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").hostname;
    return host === "127.0.0.1" || host === "localhost";
  } catch {
    return false;
  }
}
