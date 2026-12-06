import { NextResponse, connection } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";

// Daily Vercel cron (vercel.json) + uptime check. Touching the database keeps
// the free Supabase project from pausing after a week of inactivity, so the
// "permanent" lobby stays reachable. Also deletes chat messages older than 7
// days (harmless to repeat, so the route can stay public). Returns no data.
export async function GET() {
  await connection();
  const admin = createAdminClient();
  const { error } = await admin.from("lobbies").select("id", { head: true, count: "exact" }).limit(1);
  if (error) {
    console.error("health: database check failed", error.message);
    return NextResponse.json({ ok: false }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  // Expired messages are already unreadable (RLS), so a failure here isn't an outage.
  const { error: purgeError } = await admin.rpc("purge_old_chat");
  if (purgeError) console.error("health: chat purge failed", purgeError.message);
  return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
