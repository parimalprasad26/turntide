import { NextResponse } from "next/server";
import { connection } from "next/server";

// Server clock for NTP-style offset estimation (followers align to host timestamps).
export async function GET() {
  await connection();
  return NextResponse.json({ now: Date.now() }, { headers: { "Cache-Control": "no-store" } });
}
