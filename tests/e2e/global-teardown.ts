import { createClient } from "@supabase/supabase-js";

// Delete this run's e2e users (name contains this run's ID), plus any test
// users older than 2 hours left behind by crashed runs. Never touches another
// run that's in progress. Profiles, memberships and lobbies cascade.
export default async function globalTeardown() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return;
  // Defence in depth: never delete users anywhere but a local test database.
  if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error(`Refusing to clean up non-local Supabase: ${url}`);

  const admin = createClient(url, key, { auth: { persistSession: false } });
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error || data.users.length === 0) break;
    for (const user of data.users) {
      if (!user.email?.endsWith("@turntide.test")) continue;
      const runId = process.env.E2E_RUN_ID;
      const mine = runId && new RegExp(`^e2e-[a-z0-9]+-(cr|ms)-${runId}`).test(user.email);
      const stale = Date.now() - new Date(user.created_at).getTime() > 2 * 3600 * 1000;
      if (mine || stale) await admin.auth.admin.deleteUser(user.id);
    }
    if (data.users.length < 200) break;
  }
}
