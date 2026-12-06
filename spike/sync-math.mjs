// Pure sync logic for the S0 spike. No I/O here, so it's unit-testable and
// can be lifted into the real app's follower engine in S2.

// A Spotify response describes the player at some moment between when we
// sent the request (t0) and when the answer arrived (t1). The midpoint is
// our best guess for "when this position was true".
export function observedAt(t0, t1) {
  return (t0 + t1) / 2;
}

// Where is this player *now*, extrapolated from its last observation?
export function positionAt(state, now) {
  if (!state.isPlaying) return state.progressMs;
  const pos = state.progressMs + (now - state.observedAt);
  return Math.min(pos, state.durationMs ?? Infinity);
}

// Where to send the follower: host's position now, plus a lead that covers
// how long the command takes to land on the follower's device.
export function targetPosition(host, now, leadMs) {
  const pos = positionAt(host, now) + leadMs;
  // Never seek past the end. Leave a second so we don't trigger the next track.
  return Math.max(0, Math.min(Math.round(pos), (host.durationMs ?? Infinity) - 1000));
}

// Decide what to do to the follower this tick.
//   host / follower: normalized player state or null (nothing playing / no device)
// Returns { type: 'none' | 'pause' | 'play' | 'seek', positionMs?, driftMs?, reason }
export function decideAction({ host, follower, now, thresholdMs, leadMs }) {
  if (!host || !host.isPlaying) {
    if (follower?.isPlaying) return { type: "pause", reason: "host-paused" };
    return { type: "none", reason: "host-idle" };
  }
  const positionMs = targetPosition(host, now, leadMs);
  if (!follower) return { type: "play", positionMs, reason: "no-active-device" };
  if (follower.trackUri !== host.trackUri) return { type: "play", positionMs, reason: "track-changed" };
  if (!follower.isPlaying) return { type: "play", positionMs, reason: "follower-paused" };

  const driftMs = Math.round(positionAt(follower, now) - positionAt(host, now));
  if (Math.abs(driftMs) > thresholdMs) return { type: "seek", positionMs, driftMs, reason: "drift" };
  return { type: "none", driftMs, reason: "in-sync" };
}

// After a play/seek command, the next measured drift tells us whether our
// lead was too big (follower ahead, drift > 0) or too small (drift < 0).
// Nudge halfway toward the correction, clamped to a sane range.
export function updateLead(leadMs, driftAfterCommandMs) {
  return Math.round(Math.max(0, Math.min(3000, leadMs - driftAfterCommandMs * 0.5)));
}

export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

// Summarize drift samples into the S0 go/no-go numbers.
export function summarize(samples, thresholdMs) {
  const drifts = samples.filter((s) => typeof s.driftMs === "number").map((s) => Math.abs(s.driftMs));
  const within = drifts.filter((d) => d <= thresholdMs).length;
  const commands = {};
  const errors = {};
  for (const s of samples) {
    if (s.action && s.action !== "none") commands[s.action] = (commands[s.action] ?? 0) + 1;
    if (s.error) errors[s.error] = (errors[s.error] ?? 0) + 1;
  }
  const pctWithin = drifts.length ? (within / drifts.length) * 100 : null;
  return {
    ticks: samples.length,
    driftSamples: drifts.length,
    medianDriftMs: percentile(drifts, 50),
    p90DriftMs: percentile(drifts, 90),
    pctWithinThreshold: pctWithin === null ? null : Math.round(pctWithin * 10) / 10,
    commands,
    errors,
    go: pctWithin !== null && pctWithin >= 90,
  };
}
