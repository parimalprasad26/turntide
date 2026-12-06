import { NextResponse, connection } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";

// Daily Vercel cron (vercel.json) + uptime check. Touching the database keeps
// the free Supabase project from pausing after a week of inactivity, so the
// "permanent" lobby stays reachable. Returns no data.
export async function GET() {
  await connection();
  const { error } = await createAdminClient().from("lobbies").select("id", { head: true, count: "exact" }).limit(1);
  if (error) {
    console.error("health: database check failed", error.message);
    return NextResponse.json({ ok: false }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
