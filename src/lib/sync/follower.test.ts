import { describe, expect, it } from "vitest";
import { FollowerEngine } from "./follower";
import type { PlayerState } from "./math";
import { SpotifyApiError, type Device, type FollowerReading, type PlaybackClient } from "./spotify-client";

// A simulated phone on a controllable clock.
class FakePhone implements PlaybackClient {
  now = 0;
  active = true;
  trackUri: string | null = null;
  pos = 0;
  setAt = 0;
  playing = false;
  activeDevice = "phone"; // which of this account's devices is playing
  log: string[] = [];
  devicesUsed: string[] = [];
  rejectPlay = new Set<string>(); // Spotify answers 403 (e.g. not available in this country)
  ignorePlay = new Set<string>(); // Spotify accepts but keeps playing the old track

  position() {
    return this.playing ? this.pos + (this.now - this.setAt) : this.pos;
  }
  private freeze() {
    this.pos = this.position();
    this.setAt = this.now;
  }
  async getPlayer(): Promise<FollowerReading> {
    if (!this.active || !this.trackUri) return { state: null, deviceId: null, deviceName: null };
    return {
      state: { trackUri: this.trackUri, progressMs: this.position(), observedAt: this.now, isPlaying: this.playing, durationMs: 200_000 },
      deviceId: this.activeDevice,
      deviceName: this.activeDevice === "phone" ? "Phone" : "Host's MacBook",
    };
  }
  async getDevices(): Promise<Device[]> {
    return [{ id: "phone", name: "Phone", type: "Smartphone", isActive: this.active }];
  }
  async play({ uri, positionMs, deviceId }: { uri: string; positionMs: number; deviceId?: string | null }) {
    this.log.push(`play:${uri}@${positionMs}`);
    if (this.rejectPlay.has(uri)) throw new SpotifyApiError(403, "Restriction violated");
    if (this.ignorePlay.has(uri)) return;
    if (deviceId) this.activeDevice = deviceId;
    this.devicesUsed.push(deviceId ?? "none");
    this.active = true;
    this.trackUri = uri;
    this.pos = positionMs;
    this.setAt = this.now;
    this.playing = true;
  }
  async resume() {
    this.log.push("resume");
    this.freeze();
    this.playing = true;
  }
  async pause() {
    this.log.push("pause");
    this.freeze();
    this.playing = false;
  }
  async seek(positionMs: number) {
    this.log.push(`seek:${positionMs}`);
    this.pos = positionMs;
    this.setAt = this.now;
  }
}

const hostAt = (now: number, o: Partial<PlayerState> = {}): PlayerState => ({
  trackUri: "spotify:track:A",
  progressMs: 30_000,
  observedAt: now,
  isPlaying: true,
  durationMs: 200_000,
  ...o,
});

function setup({ chosenDevice = "phone" as string | null } = {}) {
  const phone = new FakePhone();
  const engine = new FollowerEngine(phone, () => phone.now);
  engine.setDevice(chosenDevice);
  const advance = (ms: number) => {
    phone.now += ms;
  };
  return { phone, engine, advance };
}

describe("FollowerEngine", () => {
  it("wakes an idle phone onto the host's track at the host's position", async () => {
    const { phone, engine } = setup();
    phone.active = false;
    const s = await engine.tick(hostAt(0));
    expect(phone.log[0]).toBe("play:spotify:track:A@30400"); // + initial 400 ms lead
    expect(s.phase).toBe("syncing");
  });

  it("regression: plays on the CHOSEN phone, never on the host's laptop the account can see on the same Wi-Fi", async () => {
    const { phone, engine } = setup();
    // The friend's account is currently 'playing' on the host's MacBook (Spotify Connect).
    phone.trackUri = "spotify:track:A";
    phone.playing = true;
    phone.activeDevice = "host-laptop";
    await engine.tick(hostAt(0));
    expect(phone.devicesUsed).toEqual(["phone"]);
    expect(phone.activeDevice).toBe("phone");
  });

  it("with no device chosen and nothing active, asks for a device instead of guessing", async () => {
    const { phone, engine } = setup({ chosenDevice: null });
    phone.active = false;
    const s = await engine.tick(hostAt(0));
    expect(s.phase).toBe("no-device");
    expect(phone.log).toHaveLength(0);
  });

  it("reaches in-sync and stays quiet", async () => {
    const { phone, engine, advance } = setup();
    await engine.tick(hostAt(0, { progressMs: 30_000 }));
    advance(3_000); // past the settle window
    const s = await engine.tick(hostAt(3_000, { progressMs: 33_000 }));
    expect(s.phase).toBe("in-sync");
    expect(Math.abs(s.driftMs!)).toBeLessThanOrEqual(500);
    expect(phone.log).toHaveLength(1);
  });

  it("fix 1: resumes a paused phone with resume+seek, not a reload", async () => {
    const { phone, engine, advance } = setup();
    await engine.tick(hostAt(0));
    advance(3_000);
    await engine.tick(hostAt(3_000, { progressMs: 33_000 }));
    await phone.pause(); // the phone paused itself
    advance(3_000);
    const s = await engine.tick(hostAt(6_000, { progressMs: 36_000 }));
    expect(phone.log.slice(-2)).toEqual(["resume", `seek:${36_000 + 400}`]);
    expect(phone.log.filter((l) => l.startsWith("play:"))).toHaveLength(1);
    expect(s.selfPauses).toBe(1);
  });

  it("fix 2: never acts on drift during the settle window", async () => {
    const { phone, engine, advance } = setup();
    await engine.tick(hostAt(0));
    phone.pos += 10_000; // a stale/odd reading right after the command
    advance(1_000);
    await engine.tick(hostAt(1_000, { progressMs: 31_000 }));
    expect(phone.log).toHaveLength(1);
  });

  it("follows host pause and track change", async () => {
    const { phone, engine, advance } = setup();
    await engine.tick(hostAt(0));
    advance(3_000);
    await engine.tick(hostAt(3_000, { isPlaying: false, progressMs: 33_000 }));
    expect(phone.log.at(-1)).toBe("pause");
    advance(3_000);
    await engine.tick(hostAt(6_000, { trackUri: "spotify:track:B", progressMs: 0 }));
    expect(phone.log.at(-1)).toMatch(/^play:spotify:track:B@/);
  });

  it("stops following when the friend picks their own song, until Rejoin", async () => {
    const { phone, engine, advance } = setup();
    await engine.tick(hostAt(0));
    advance(3_000);
    phone.trackUri = "spotify:track:MY_SONG";
    const s = await engine.tick(hostAt(3_000, { progressMs: 33_000 }));
    expect(s.phase).toBe("left-sync");
    advance(3_000);
    await engine.tick(hostAt(6_000, { progressMs: 36_000 }));
    expect(phone.trackUri).toBe("spotify:track:MY_SONG"); // not overridden

    engine.rejoin();
    await engine.tick(hostAt(6_000, { progressMs: 36_000 }));
    expect(phone.trackUri).toBe("spotify:track:A");
  });

  it("fix 3+4: after a switch lands 1.2 s behind, it corrects (0.5 s threshold) and tunes the lead from the seek", async () => {
    const { phone, engine, advance } = setup();
    await engine.tick(hostAt(0));
    phone.pos -= 1_600; // the switch landed 1.2 s behind the host (lead was +0.4 s)
    advance(3_000);
    const s1 = await engine.tick(hostAt(3_000, { progressMs: 33_000 }));
    expect(phone.log.at(-1)).toMatch(/^seek:/);
    expect(s1.driftMs).toBe(-1_200);
    advance(3_000);
    // The seek aimed 400 ms ahead (the lead) but this fake phone applies
    // commands instantly, so it lands +400; shave 200 → it reads +200 ahead.
    phone.pos -= 200;
    const s2 = await engine.tick(hostAt(6_000, { progressMs: 36_000 }));
    expect(s2.phase).toBe("in-sync");
    expect(s2.driftMs).toBe(200);
    expect(s2.leadMs).toBe(300); // lead too big → reduced: 400 − (200 × 0.5)
  });

  it("a song Spotify refuses (403) shows 'unavailable', stops retrying, and rejoins on the next song", async () => {
    const { phone, engine, advance } = setup();
    phone.rejectPlay.add("spotify:track:A");
    const s1 = await engine.tick(hostAt(0));
    expect(s1.phase).toBe("unavailable");
    advance(3_000);
    await engine.tick(hostAt(3_000, { progressMs: 33_000 }));
    expect(phone.log.filter((l) => l.startsWith("play:spotify:track:A"))).toHaveLength(1); // no retry storm
    advance(3_000);
    const s3 = await engine.tick(hostAt(6_000, { trackUri: "spotify:track:B", progressMs: 0 }));
    expect(phone.trackUri).toBe("spotify:track:B");
    expect(s3.phase).toBe("syncing");
  });

  it("a song Spotify silently ignores isn't mistaken for 'left sync'; after 2 tries it's 'unavailable'", async () => {
    const { phone, engine, advance } = setup();
    await engine.tick(hostAt(0)); // now on A
    advance(3_000);
    await engine.tick(hostAt(3_000, { progressMs: 33_000 }));
    phone.ignorePlay.add("spotify:track:B");
    advance(3_000);
    await engine.tick(hostAt(6_000, { trackUri: "spotify:track:B", progressMs: 0 })); // attempt 1
    advance(3_000);
    const s2 = await engine.tick(hostAt(9_000, { trackUri: "spotify:track:B", progressMs: 3_000 })); // attempt 2
    expect(s2.phase).not.toBe("left-sync");
    advance(3_000);
    const s3 = await engine.tick(hostAt(12_000, { trackUri: "spotify:track:B", progressMs: 6_000 }));
    expect(s3.phase).toBe("unavailable");
    expect(phone.log.filter((l) => l.startsWith("play:spotify:track:B"))).toHaveLength(2);
  });

  it("an expired Spotify login asks the friend to log in again and backs off", async () => {
    const phone = new FakePhone();
    phone.getPlayer = async () => {
      throw new SpotifyApiError(409, "spotify_not_connected");
    };
    const engine = new FollowerEngine(phone, () => phone.now);
    engine.setDevice("phone");
    const s = await engine.tick(hostAt(0));
    expect(s).toMatchObject({ phase: "error", error: "spotify_not_connected" });
  });
});
