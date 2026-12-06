import { defineConfig, devices } from "@playwright/test";
import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";

// End-to-end tests run against a LOCAL Supabase in Docker (`supabase start`),
// never production. The app under test runs on :3100 with every production
// value overridden (process env beats .env.local in Next.js).
const PORT = 3100;
const baseURL = `http://127.0.0.1:${PORT}`;

function localSupabase() {
  let status: Record<string, string>;
  try {
    status = JSON.parse(execSync("supabase status -o json", { stdio: ["ignore", "pipe", "ignore"] }).toString());
  } catch {
    throw new Error("Local Supabase isn't running. Start it with: supabase start (Docker must be running).");
  }
  const url = new URL(status.API_URL);
  if (!["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error(`Refusing to run e2e against non-local Supabase: ${url.host}`);
  return { url: status.API_URL, publishableKey: status.PUBLISHABLE_KEY, secretKey: status.SECRET_KEY };
}

const supabase = localSupabase();

// Per-run ID baked into test user names, so cleanup only deletes this run's
// users. Workers inherit process.env.
process.env.E2E_RUN_ID ??= Math.random().toString(36).slice(2, 6);
const testEnv: Record<string, string> = {
  NEXT_PUBLIC_SITE_URL: baseURL,
  NEXT_PUBLIC_SUPABASE_URL: supabase.url,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: supabase.publishableKey,
  SUPABASE_SECRET_KEY: supabase.secretKey,
  TOKEN_ENC_KEY: process.env.E2E_TOKEN_ENC_KEY ?? randomBytes(32).toString("base64"),
  SPOTIFY_CLIENT_ID: "e2e-unused",
  SPOTIFY_CLIENT_SECRET: "e2e-unused",
  ALLOW_E2E_AUTH: "true",
  NEXT_DIST_DIR: ".next-e2e", // separate build dir so it can run next to the normal dev server
};
process.env.E2E_TOKEN_ENC_KEY = testEnv.TOKEN_ENC_KEY;
Object.assign(process.env, testEnv); // tests (RLS checks, teardown) talk to the same local Supabase

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: process.env.CI ? 2 : 0,
  // One shared database: run serially to avoid cross-test interference.
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  globalTeardown: "./tests/e2e/global-teardown.ts",
  use: { baseURL, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile-safari", use: { ...devices["iPhone 14"] } },
  ],
  webServer: {
    command: process.env.CI
      ? `npx next build && npx next start --hostname 127.0.0.1 --port ${PORT}`
      : `npx next dev --hostname 127.0.0.1 --port ${PORT}`,
    url: baseURL,
    env: testEnv,
    reuseExistingServer: false,
    timeout: 240_000,
  },
});
