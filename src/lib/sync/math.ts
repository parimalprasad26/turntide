// Pure sync logic shared by the server (host-state) and the follower engine.
// Started life in spike/sync-math.mjs; this version carries the six fixes
// from spike/RESULTS.md. All times here are in ONE clock (the caller converts).

export interface PlayerState {
  trackUri: string;
  progressMs: number;
  observedAt: number; // ms timestamp when progressMs was true
  isPlaying: boolean;
  durationMs: number | null;
}

export const STEADY_THRESHOLD_MS = 1500;
export const SWITCH_THRESHOLD_MS = 500; // fix 4: tighter first correction after a track switch
export const MAX_LEAD_MS = 2000; // fix 3: clamp
export const SETTLE_MS = 2500; // fix 2: ignore readings right after a command
export const SEEK_DETECT_MS = 2000; // host-side: jump bigger than this = a seek

export function observedAt(t0: number, t1: number): number {
  return (t0 + t1) / 2;
}

export function positionAt(state: PlayerState, now: number): number {
  if (!state.isPlaying) return state.progressMs;
  const pos = state.progressMs + (now - state.observedAt);
  return state.durationMs == null ? pos : Math.min(pos, state.durationMs);
}

export function targetPosition(host: PlayerState, now: number, leadMs: number): number {
  const pos = positionAt(host, now) + leadMs;
  const max = host.durationMs == null ? Infinity : host.durationMs - 1000;
  return Math.max(0, Math.min(Math.round(pos), max));
}

export type FollowAction =
  | { type: "none"; reason: "host-idle" | "in-sync" | "settling"; driftMs?: number }
  | { type: "pause"; reason: "host-paused" }
  | { type: "play"; reason: "no-active-device" | "track-changed"; positionMs: number }
  | { type: "resume"; reason: "follower-paused"; positionMs: number } // fix 1: plain resume + seek, no reload
  | { type: "seek"; reason: "drift"; positionMs: number; driftMs: number }
  | { type: "left-sync"; reason: "follower-changed-track" }; // never fight the friend

export interface DecideInput {
  host: PlayerState | null;
  follower: PlayerState | null;
  now: number;
  leadMs: number;
  /** true until SETTLE_MS after our last command */
  settling: boolean;
  /** true for the first correction after we switched tracks */
  recentSwitch: boolean;
  /** the track we last told the follower to play (null before the first command) */
  expectedTrackUri: string | null;
}

export function decideAction(input: DecideInput): FollowAction {
  const { host, follower, now, leadMs, settling, recentSwitch, expectedTrackUri } = input;

  if (!host || !host.isPlaying) {
    // Only pause music WE started. Before our first command (expectedTrackUri
    // null), whatever the friend is playing is theirs: hands off. (Bug seen in
    // the first real test: a friend who pressed play while the host was paused
    // got paused again every tick.)
    if (follower?.isPlaying && expectedTrackUri && follower.trackUri === expectedTrackUri) {
      return { type: "pause", reason: "host-paused" };
    }
    return { type: "none", reason: "host-idle" };
  }

  if (!follower) return { type: "play", reason: "no-active-device", positionMs: targetPosition(host, now, leadMs) };

  if (follower.trackUri !== host.trackUri) {
    // We put expectedTrackUri on the follower. If they're now on something
    // that is neither that nor the host's track, the friend changed it.
    if (expectedTrackUri && follower.trackUri !== expectedTrackUri) {
      return { type: "left-sync", reason: "follower-changed-track" };
    }
    return { type: "play", reason: "track-changed", positionMs: targetPosition(host, now, leadMs) };
  }

  if (!follower.isPlaying) {
    return { type: "resume", reason: "follower-paused", positionMs: targetPosition(host, now, leadMs) };
  }

  if (settling) return { type: "none", reason: "settling" };

  const driftMs = Math.round(positionAt(follower, now) - positionAt(host, now));
  const threshold = recentSwitch ? SWITCH_THRESHOLD_MS : STEADY_THRESHOLD_MS;
  if (Math.abs(driftMs) > threshold) {
    return { type: "seek", reason: "drift", positionMs: targetPosition(host, now, leadMs), driftMs };
  }
  return { type: "none", reason: "in-sync", driftMs };
}

// Fix 3: only tune from the first settled reading after a SEEK on the same
// track (not wakes/switches, whose latency is much larger and erratic).
export function updateLead(leadMs: number, driftAfterSeekMs: number): number {
  return Math.round(Math.max(0, Math.min(MAX_LEAD_MS, leadMs - driftAfterSeekMs * 0.5)));
}

// Host side: did the host's playback change in a way followers must react to?
export function hostChanged(prev: PlayerState | null, next: PlayerState | null, now: number): boolean {
  if (!prev || !next) return prev !== next;
  if (prev.trackUri !== next.trackUri || prev.isPlaying !== next.isPlaying) return true;
  if (!next.isPlaying) return Math.abs(prev.progressMs - next.progressMs) > SEEK_DETECT_MS;
  return Math.abs(positionAt(prev, now) - positionAt(next, now)) > SEEK_DETECT_MS;
}

// NTP-style clock offset from (clientSend, serverTime, clientReceive) samples:
// serverNow ≈ clientNow + offset. Median resists the odd slow request.
export function clockOffset(samples: Array<{ t0: number; server: number; t1: number }>): number {
  if (samples.length === 0) return 0;
  const offsets = samples.map((s) => s.server - (s.t0 + s.t1) / 2).sort((a, b) => a - b);
  const mid = Math.floor(offsets.length / 2);
  return offsets.length % 2 ? offsets[mid] : (offsets[mid - 1] + offsets[mid]) / 2;
}
