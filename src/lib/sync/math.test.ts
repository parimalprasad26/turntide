import { describe, expect, it } from "vitest";
import {
  clockOffset,
  decideAction,
  hostChanged,
  positionAt,
  targetPosition,
  updateLead,
  type DecideInput,
  type PlayerState,
} from "./math";

const state = (o: Partial<PlayerState> = {}): PlayerState => ({
  trackUri: "spotify:track:A",
  progressMs: 10_000,
  observedAt: 1_000,
  isPlaying: true,
  durationMs: 200_000,
  ...o,
});

const input = (o: Partial<DecideInput> = {}): DecideInput => ({
  host: state(),
  follower: state(),
  now: 1_000,
  leadMs: 0,
  settling: false,
  recentSwitch: false,
  expectedTrackUri: "spotify:track:A",
  ...o,
});

describe("positions", () => {
  it("extrapolates, freezes when paused, caps at duration", () => {
    expect(positionAt(state(), 3_000)).toBe(12_000);
    expect(positionAt(state({ isPlaying: false }), 3_000)).toBe(10_000);
    expect(positionAt(state({ progressMs: 199_500 }), 5_000)).toBe(200_000);
  });

  it("target adds lead and never lands in the last second", () => {
    expect(targetPosition(state(), 1_000, 400)).toBe(10_400);
    expect(targetPosition(state({ progressMs: 199_800 }), 1_000, 400)).toBe(199_000);
  });
});

describe("decideAction", () => {
  it("pauses a follower when the host pauses, but not if the friend left for their own music", () => {
    expect(decideAction(input({ host: state({ isPlaying: false }) })).type).toBe("pause");
    expect(decideAction(input({ host: null })).type).toBe("pause");
    expect(
      decideAction(input({ host: state({ isPlaying: false }), follower: state({ trackUri: "spotify:track:MINE" }) })).type,
    ).toBe("none");
  });

  it("regression: while the host is paused, never pauses music the friend started themselves", () => {
    // Friend tapped Listen along while the host was paused, then pressed play
    // in their own Spotify app. We never commanded anything → hands off.
    for (const host of [null, state({ isPlaying: false })]) {
      expect(decideAction(input({ host, follower: state(), expectedTrackUri: null }))).toEqual({ type: "none", reason: "host-idle" });
    }
  });

  it("wakes a device that isn't active", () => {
    expect(decideAction(input({ follower: null, leadMs: 300 }))).toEqual({
      type: "play",
      reason: "no-active-device",
      positionMs: 10_300,
    });
  });

  it("follows a host track change", () => {
    const a = decideAction(input({ host: state({ trackUri: "spotify:track:B" }), expectedTrackUri: "spotify:track:A" }));
    expect(a.type).toBe("play");
  });

  it("detects the friend changing track themselves and stops (never fights them)", () => {
    const a = decideAction(input({ follower: state({ trackUri: "spotify:track:MINE" }), expectedTrackUri: "spotify:track:A" }));
    expect(a).toEqual({ type: "left-sync", reason: "follower-changed-track" });
  });

  it("fix 1: a paused follower on the right track gets a plain resume, not a reload", () => {
    expect(decideAction(input({ follower: state({ isPlaying: false }) })).type).toBe("resume");
  });

  it("fix 2: doesn't judge drift while settling after a command", () => {
    const a = decideAction(input({ follower: state({ progressMs: 30_000 }), settling: true }));
    expect(a).toEqual({ type: "none", reason: "settling" });
  });

  it("leaves small drift alone and seeks on large drift", () => {
    expect(decideAction(input({ follower: state({ progressMs: 11_000 }) }))).toEqual({ type: "none", reason: "in-sync", driftMs: 1000 });
    const behind = decideAction(input({ follower: state({ progressMs: 7_000 }) }));
    expect(behind.type).toBe("seek");
  });

  it("fix 4: right after a track switch, 0.5 s of drift is corrected (S0 left 1.4 s uncorrected)", () => {
    expect(decideAction(input({ follower: state({ progressMs: 8_600 }), recentSwitch: false })).type).toBe("none");
    expect(decideAction(input({ follower: state({ progressMs: 8_600 }), recentSwitch: true })).type).toBe("seek");
  });
});

describe("updateLead (fix 3)", () => {
  it("nudges toward the correction and clamps to 0–2000 ms", () => {
    expect(updateLead(500, -400)).toBe(700);
    expect(updateLead(500, 400)).toBe(300);
    expect(updateLead(100, 1000)).toBe(0);
    expect(updateLead(1900, -1000)).toBe(2000);
  });
});

describe("hostChanged", () => {
  it("flags track, play/pause and seeks, but not normal playback", () => {
    expect(hostChanged(state(), state({ progressMs: 13_000, observedAt: 4_000 }), 4_000)).toBe(false);
    expect(hostChanged(state(), state({ trackUri: "spotify:track:B" }), 1_000)).toBe(true);
    expect(hostChanged(state(), state({ isPlaying: false }), 1_000)).toBe(true);
    expect(hostChanged(state(), state({ progressMs: 60_000, observedAt: 4_000 }), 4_000)).toBe(true);
    expect(hostChanged(null, state(), 1_000)).toBe(true);
  });
});

describe("clockOffset", () => {
  it("uses the median NTP-style estimate", () => {
    // server is 5000 ms ahead; one sample had a slow one-way trip
    const samples = [
      { t0: 0, server: 5_050, t1: 100 },
      { t0: 200, server: 5_250, t1: 300 },
      { t0: 400, server: 5_900, t1: 500 },
    ];
    expect(clockOffset(samples)).toBe(5_000);
    expect(clockOffset([])).toBe(0);
  });
});
