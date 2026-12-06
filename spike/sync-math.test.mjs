import { test } from "node:test";
import assert from "node:assert/strict";
import { observedAt, positionAt, targetPosition, decideAction, updateLead, percentile, summarize } from "./sync-math.mjs";

const host = (o = {}) => ({ trackUri: "spotify:track:A", progressMs: 10_000, observedAt: 1_000, isPlaying: true, durationMs: 200_000, ...o });

test("observedAt is the request midpoint", () => {
  assert.equal(observedAt(1000, 1200), 1100);
});

test("positionAt extrapolates while playing, freezes while paused, caps at duration", () => {
  assert.equal(positionAt(host(), 3_000), 12_000);
  assert.equal(positionAt(host({ isPlaying: false }), 3_000), 10_000);
  assert.equal(positionAt(host({ progressMs: 199_500 }), 5_000), 200_000);
});

test("targetPosition adds lead and never seeks into the last second", () => {
  assert.equal(targetPosition(host(), 1_000, 400), 10_400);
  assert.equal(targetPosition(host({ progressMs: 199_800 }), 1_000, 400), 199_000);
});

test("decideAction: host paused → pause a playing follower, ignore an idle one", () => {
  const h = host({ isPlaying: false });
  assert.equal(decideAction({ host: h, follower: host(), now: 1_000, thresholdMs: 1500, leadMs: 0 }).type, "pause");
  assert.equal(decideAction({ host: h, follower: host({ isPlaying: false }), now: 1_000, thresholdMs: 1500, leadMs: 0 }).type, "none");
  assert.equal(decideAction({ host: null, follower: null, now: 1_000, thresholdMs: 1500, leadMs: 0 }).type, "none");
});

test("decideAction: no device, different track, follower paused → play", () => {
  const args = { host: host(), now: 1_000, thresholdMs: 1500, leadMs: 300 };
  assert.deepEqual(decideAction({ ...args, follower: null }), { type: "play", positionMs: 10_300, reason: "no-active-device" });
  assert.equal(decideAction({ ...args, follower: host({ trackUri: "spotify:track:B" }) }).reason, "track-changed");
  assert.equal(decideAction({ ...args, follower: host({ isPlaying: false }) }).reason, "follower-paused");
});

test("decideAction: small drift is left alone, large drift seeks", () => {
  const ok = decideAction({ host: host(), follower: host({ progressMs: 11_000 }), now: 1_000, thresholdMs: 1500, leadMs: 0 });
  assert.deepEqual(ok, { type: "none", driftMs: 1000, reason: "in-sync" });
  const behind = decideAction({ host: host(), follower: host({ progressMs: 7_000 }), now: 1_000, thresholdMs: 1500, leadMs: 0 });
  assert.equal(behind.type, "seek");
  assert.equal(behind.driftMs, -3000);
});

test("updateLead moves toward the correction and stays clamped", () => {
  assert.equal(updateLead(500, -400), 700); // follower landed behind → lead more
  assert.equal(updateLead(500, 400), 300); // follower landed ahead → lead less
  assert.equal(updateLead(100, 1000), 0);
  assert.equal(updateLead(2900, -1000), 3000);
});

test("percentile", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5, 1, 3], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
});

test("summarize computes go/no-go", () => {
  const samples = [
    ...Array.from({ length: 9 }, () => ({ driftMs: 400, action: "none" })),
    { driftMs: -2500, action: "seek" },
    { action: "play", error: "404" },
  ];
  const s = summarize(samples, 1500);
  assert.equal(s.driftSamples, 10);
  assert.equal(s.pctWithinThreshold, 90);
  assert.equal(s.go, true);
  assert.deepEqual(s.commands, { seek: 1, play: 1 });
  assert.deepEqual(s.errors, { 404: 1 });
});
