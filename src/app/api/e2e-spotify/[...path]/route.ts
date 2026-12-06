import { NextResponse, type NextRequest } from "next/server";
import { e2eAllowed } from "@/lib/e2e";

// TEST-ONLY fake of the Spotify Web API endpoints we use, so Playwright can
// drive "host plays → friend follows" end to end. Disabled unless
// ALLOW_E2E_AUTH=true, and always off on Vercel production. Each e2e user's
// access token ("e2e-token-<name>") is their own fake player.

interface FakeDevice {
  id: string;
  name: string;
  type: string;
}

interface FakePlayer {
  deviceActive: boolean;
  activeDeviceId: string | null; // which device is playing (null = own phone)
  extraDevices: FakeDevice[]; // e.g. the host's laptop visible over Spotify Connect on the same Wi-Fi
  queue: string[]; // track URIs added with "add to queue"
  trackUri: string | null;
  positionMs: number; // position at `setAt`
  setAt: number;
  isPlaying: boolean;
  calls: { getPlayer: number; commands: string[] };
}

const g = globalThis as unknown as { __fakeSpotify?: Map<string, FakePlayer> };
const players = (g.__fakeSpotify ??= new Map());

const DURATION_MS = 200_000;
const phone = (token: string): FakeDevice => ({ id: `dev-${token}`, name: "Test Phone", type: "Smartphone" });
const devicesOf = (token: string, p: FakePlayer) => [phone(token), ...p.extraDevices];
function activeDevice(token: string, p: FakePlayer) {
  const d = devicesOf(token, p).find((x) => x.id === (p.activeDeviceId ?? phone(token).id)) ?? phone(token);
  return { ...d, is_active: true, is_restricted: false };
}

function player(token: string): FakePlayer {
  let p = players.get(token);
  if (!p) {
    p = { deviceActive: true, activeDeviceId: null, extraDevices: [], queue: [], trackUri: null, positionMs: 0, setAt: Date.now(), isPlaying: false, calls: { getPlayer: 0, commands: [] } };
    players.set(token, p);
  }
  return p;
}

const pos = (p: FakePlayer) => Math.min(DURATION_MS, p.isPlaying ? p.positionMs + (Date.now() - p.setAt) : p.positionMs);
function set(p: FakePlayer, patch: Partial<FakePlayer>) {
  const current = pos(p);
  Object.assign(p, { positionMs: current, setAt: Date.now() }, patch);
}

const enabled = e2eAllowed;

function tokenOf(req: NextRequest): string | null {
  const t = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  return t.startsWith("e2e-") ? t : null;
}

type Ctx = RouteContext<"/api/e2e-spotify/[...path]">;

export async function GET(req: NextRequest, ctx: Ctx) {
  if (!enabled()) return new NextResponse("Not found", { status: 404 });
  const path = (await ctx.params).path.join("/");
  const token = tokenOf(req);
  if (!token) return NextResponse.json({ error: { status: 401 } }, { status: 401 });
  const p = player(token);

  if (path === "v1/me/player") {
    p.calls.getPlayer++;
    if (!p.deviceActive || !p.trackUri) return new NextResponse(null, { status: 204 });
    return NextResponse.json({
      is_playing: p.isPlaying,
      progress_ms: Math.round(pos(p)),
      device: activeDevice(token, p),
      item: {
        uri: p.trackUri,
        name: `Track ${p.trackUri.split(":").pop()}`,
        duration_ms: DURATION_MS,
        artists: [{ name: "Test Artist" }],
        album: { images: [] },
      },
    });
  }
  const trackMatch = /^v1\/tracks\/([A-Za-z0-9]+)$/.exec(path);
  if (trackMatch) {
    return NextResponse.json({
      uri: `spotify:track:${trackMatch[1]}`,
      name: `Track ${trackMatch[1]}`,
      duration_ms: DURATION_MS,
      artists: [{ name: "Test Artist" }],
      album: { images: [] },
    });
  }
  if (path === "v1/me/player/queue") {
    const item = (uri: string) => ({
      uri,
      name: `Track ${uri.split(":").pop()}`,
      duration_ms: DURATION_MS,
      artists: [{ name: "Test Artist" }],
      album: { images: [] },
    });
    return NextResponse.json({ currently_playing: p.trackUri ? item(p.trackUri) : null, queue: p.queue.map(item) });
  }
  if (path === "v1/search") {
    // Deterministic fake catalog: "hello" → spotify:track:HELLO, HELLO2, HELLO3.
    const code = (req.nextUrl.searchParams.get("q") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20) || "X";
    const items = ["", "2", "3"].map((n) => ({
      uri: `spotify:track:${code}${n}`,
      name: `Track ${code}${n}`,
      duration_ms: DURATION_MS,
      artists: [{ name: "Test Artist" }],
      album: { images: [] },
    }));
    return NextResponse.json({ tracks: { items } });
  }
  if (path === "v1/me/player/devices") {
    return NextResponse.json({
      devices: devicesOf(token, p).map((d) => ({
        ...d,
        is_active: p.deviceActive && d.id === (p.activeDeviceId ?? phone(token).id),
        is_restricted: false,
      })),
    });
  }
  return NextResponse.json({ error: { status: 404 } }, { status: 404 });
}

export async function PUT(req: NextRequest, ctx: Ctx) {
  if (!enabled()) return new NextResponse("Not found", { status: 404 });
  const path = (await ctx.params).path.join("/");
  const token = tokenOf(req);
  if (!token) return NextResponse.json({ error: { status: 401 } }, { status: 401 });
  const p = player(token);
  const body = await req.json().catch(() => null);

  if (path === "v1/me/player/play") {
    p.deviceActive = true;
    const deviceId = req.nextUrl.searchParams.get("device_id");
    if (deviceId) p.activeDeviceId = deviceId;
    if (body?.uris?.[0]?.includes("BLOCKED")) {
      // Simulates a song that isn't licensed in this listener's country.
      p.calls.commands.push(`play-rejected:${body.uris[0]}`);
      return NextResponse.json({ error: { status: 403, message: "Player command failed: Restriction violated" } }, { status: 403 });
    }
    if (body?.uris?.[0]) {
      p.calls.commands.push(`play:${body.uris[0]}${deviceId ? `@${deviceId}` : ""}`);
      p.trackUri = body.uris[0];
      p.positionMs = body.position_ms ?? 0;
      p.setAt = Date.now();
      p.isPlaying = true;
    } else {
      p.calls.commands.push("resume");
      if (!p.trackUri) return NextResponse.json({ error: { status: 404 } }, { status: 404 });
      set(p, { isPlaying: true });
    }
    return new NextResponse(null, { status: 204 });
  }
  if (path === "v1/me/player/pause") {
    p.calls.commands.push("pause");
    set(p, { isPlaying: false });
    return new NextResponse(null, { status: 204 });
  }
  if (path === "v1/me/player/seek") {
    const to = Number(req.nextUrl.searchParams.get("position_ms") ?? "0");
    p.calls.commands.push(`seek:${to}`);
    Object.assign(p, { positionMs: to, setAt: Date.now() });
    return new NextResponse(null, { status: 204 });
  }
  return NextResponse.json({ error: { status: 404 } }, { status: 404 });
}

// Test control: { token, action: "set", state: {...} } or { token, action: "get" } or { action: "reset" }.
export async function POST(req: NextRequest, ctx: Ctx) {
  if (!enabled()) return new NextResponse("Not found", { status: 404 });
  const path = (await ctx.params).path.join("/");
  if (path === "v1/me/player/queue") {
    const token = tokenOf(req);
    if (!token) return NextResponse.json({ error: { status: 401 } }, { status: 401 });
    const p = player(token);
    if (!p.deviceActive) return NextResponse.json({ error: { status: 404, reason: "NO_ACTIVE_DEVICE" } }, { status: 404 });
    if (req.nextUrl.searchParams.get("uri")?.includes("REFUSED")) return NextResponse.json({ error: { status: 403 } }, { status: 403 });
    p.calls.commands.push(`queue:${req.nextUrl.searchParams.get("uri")}`);
    p.queue.push(String(req.nextUrl.searchParams.get("uri")));
    return new NextResponse(null, { status: 204 });
  }
  if (path !== "control") return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json();
  if (body.action === "reset") {
    players.clear();
    return NextResponse.json({ ok: true });
  }
  const p = player(String(body.token));
  if (body.action === "set") {
    const s = body.state ?? {};
    if ("deviceActive" in s) p.deviceActive = Boolean(s.deviceActive);
    if ("extraDevices" in s) p.extraDevices = s.extraDevices;
    if ("activeDeviceId" in s) p.activeDeviceId = s.activeDeviceId;
    if ("trackUri" in s) {
      p.trackUri = s.trackUri;
      // Playing a queued song uses up the queue to that point, like pressing Next.
      p.queue.splice(0, p.queue.indexOf(s.trackUri) + 1);
    }
    if ("queue" in s) p.queue = s.queue;
    if ("positionMs" in s) {
      p.positionMs = s.positionMs;
      p.setAt = Date.now();
    }
    if ("isPlaying" in s) set(p, { isPlaying: Boolean(s.isPlaying) });
  }
  return NextResponse.json({
    deviceActive: p.deviceActive,
    activeDeviceId: p.activeDeviceId ?? phone(String(body.token)).id,
    trackUri: p.trackUri,
    positionMs: Math.round(pos(p)),
    isPlaying: p.isPlaying,
    queue: p.queue,
    calls: p.calls,
  });
}
