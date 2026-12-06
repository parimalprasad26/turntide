// The follower engine: each tick, read MY Spotify, compare with the host,
// and send at most one corrective command. Pure apart from the injected
// client and clock, so it's unit-testable with a fake player.
import { decideAction, SETTLE_MS, updateLead, type PlayerState } from "./math";
import { SpotifyApiError, type PlaybackClient } from "./spotify-client";

export type FollowPhase =
  | "starting"
  | "waiting-for-host"
  | "syncing"
  | "in-sync"
  | "left-sync"
  | "no-device"
  | "unavailable" // this song can't play on the friend's Spotify (e.g. region); rejoin on the next song
  | "error";

const MAX_PLAY_ATTEMPTS = 2;

export interface FollowStatus {
  phase: FollowPhase;
  driftMs: number | null;
  leadMs: number;
  deviceName: string | null;
  selfPauses: number;
  lastAction: string | null;
  error: string | null;
}

export class FollowerEngine {
  private leadMs = 400;
  private settleUntil = 0;
  private recentSwitch = false;
  private expectedTrackUri: string | null = null;
  private pendingLeadCheck: string | null = null; // track uri after a seek
  private leftSync = false;
  private backoffUntil = 0;
  private wasPlayingInSync = false;
  private deviceId: string | null = null;
  // Songs that won't play for this friend (e.g. not licensed in their country):
  // Spotify either rejects play (403) or silently keeps the old track.
  private unavailableTrack: string | null = null;
  private attemptTrack: string | null = null;
  private playAttempts = 0;
  private playFromTrack: string | null = null; // what the follower was on when we sent play
  status: FollowStatus = {
    phase: "starting",
    driftMs: null,
    leadMs: 400,
    deviceName: null,
    selfPauses: 0,
    lastAction: null,
    error: null,
  };

  constructor(
    private readonly client: PlaybackClient,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  setDevice(deviceId: string | null) {
    this.deviceId = deviceId;
  }

  rejoin() {
    this.leftSync = false;
    this.expectedTrackUri = null;
    this.settleUntil = 0;
    this.update({ phase: "syncing", error: null });
  }

  private update(patch: Partial<FollowStatus>) {
    this.status = { ...this.status, ...patch, leadMs: this.leadMs };
  }

  /** host: host playback in THIS client's clock (caller applies the server offset). */
  async tick(host: PlayerState | null): Promise<FollowStatus> {
    if (this.leftSync) return this.status;
    const now0 = this.clock();
    if (now0 < this.backoffUntil) return this.status;

    try {
      const reading = await this.client.getPlayer();
      // Only the device the friend chose counts. If their account is playing
      // somewhere else (e.g. the HOST's laptop, visible over Spotify Connect on
      // the same Wi-Fi), treat it as "not on my device" and play on the chosen one.
      const onChosenDevice = !this.deviceId || reading.deviceId === this.deviceId;
      const follower = onChosenDevice ? reading.state : null;
      const now = this.clock();
      const settling = now < this.settleUntil;

      if (host && this.unavailableTrack) {
        if (host.trackUri === this.unavailableTrack) {
          this.update({ phase: "unavailable", driftMs: null, error: null });
          return this.status;
        }
        this.unavailableTrack = null; // host moved on: try again
      }

      let action = decideAction({
        host,
        follower,
        now,
        leadMs: this.leadMs,
        settling,
        recentSwitch: this.recentSwitch,
        expectedTrackUri: this.expectedTrackUri,
      });

      // "Left sync" vs "our play didn't take": if the follower is still on the
      // track it was on when we sent play, Spotify ignored the command.
      if (action.type === "left-sync" && host && follower && this.playFromTrack !== null && follower.trackUri === this.playFromTrack) {
        if (this.attemptTrack === host.trackUri && this.playAttempts >= MAX_PLAY_ATTEMPTS) {
          this.unavailableTrack = host.trackUri;
          this.update({ phase: "unavailable", driftMs: null, error: null, lastAction: "unavailable" });
          return this.status;
        }
        action = { type: "play", reason: "track-changed", positionMs: Math.round(host.progressMs + (now - host.observedAt) + this.leadMs) };
      }

      const driftMs = "driftMs" in action && typeof action.driftMs === "number" ? action.driftMs : null;
      if (driftMs !== null && this.pendingLeadCheck && reading.state?.trackUri === this.pendingLeadCheck) {
        this.leadMs = updateLead(this.leadMs, driftMs);
        this.pendingLeadCheck = null;
      }

      switch (action.type) {
        case "none": {
          if (action.reason === "in-sync") {
            this.recentSwitch = false;
            this.playFromTrack = null;
            this.wasPlayingInSync = true;
            this.update({ phase: "in-sync", driftMs, deviceName: reading.deviceName, error: null });
          } else if (action.reason === "host-idle") {
            this.wasPlayingInSync = false;
            this.update({ phase: "waiting-for-host", driftMs: null, deviceName: reading.deviceName, error: null });
          }
          break;
        }
        case "pause":
          await this.client.pause();
          this.wasPlayingInSync = false;
          this.settle(now, "pause");
          this.update({ phase: "waiting-for-host", driftMs: null });
          break;
        case "play": {
          // NEVER guess a device (first real test: guessing picked the host's
          // laptop on the same Wi-Fi, so the friend's music came out of it).
          const deviceId = this.deviceId ?? (follower ? reading.deviceId : null);
          if (!deviceId) {
            this.update({ phase: "no-device", driftMs: null, error: null });
            return this.status;
          }
          if (this.attemptTrack !== host!.trackUri) {
            this.attemptTrack = host!.trackUri;
            this.playAttempts = 0;
          }
          this.playAttempts += 1;
          this.playFromTrack = follower?.trackUri ?? null;
          try {
            await this.client.play({ uri: host!.trackUri, positionMs: action.positionMs, deviceId });
          } catch (e) {
            if (e instanceof SpotifyApiError && e.status === 403) {
              // Premium is checked before listening starts, so a 403 on play
              // means this track can't be played on this account.
              this.unavailableTrack = host!.trackUri;
              this.update({ phase: "unavailable", driftMs: null, error: null, lastAction: "unavailable" });
              return this.status;
            }
            throw e;
          }
          this.expectedTrackUri = host!.trackUri;
          this.recentSwitch = true;
          this.pendingLeadCheck = null; // wakes/switches don't tune the lead (fix 3)
          this.settle(now, `play (${action.reason})`);
          this.update({ phase: "syncing", driftMs: null });
          break;
        }
        case "resume":
          // Paused on the right track while the host plays. If it was playing in
          // sync just before, the phone paused itself (S0 saw this once).
          if (this.wasPlayingInSync) this.status.selfPauses += 1;
          this.wasPlayingInSync = false;
          await this.client.resume(this.deviceId ?? reading.deviceId);
          await this.client.seek(action.positionMs);
          this.expectedTrackUri = host!.trackUri;
          this.settle(now, "resume+seek");
          this.update({ phase: "syncing", driftMs: null });
          break;
        case "seek":
          await this.client.seek(action.positionMs);
          this.pendingLeadCheck = reading.state?.trackUri ?? null;
          this.settle(now, "seek");
          this.update({ phase: "syncing", driftMs });
          break;
        case "left-sync":
          this.leftSync = true;
          this.update({ phase: "left-sync", driftMs: null, lastAction: "left-sync" });
          break;
      }
    } catch (e) {
      if (e instanceof SpotifyApiError) {
        if (e.status === 429) {
          this.backoffUntil = this.clock() + 5_000;
          this.update({ error: "rate_limited" });
        } else if (e.status === 409 || e.status === 401) {
          // Token route says Spotify isn't connected (refresh token revoked/expired).
          this.backoffUntil = this.clock() + 30_000;
          this.update({ phase: "error", error: "spotify_not_connected" });
        } else if (e.status === 404) {
          this.update({ phase: "no-device", error: null });
        } else if (e.status === 403) {
          this.update({ phase: "error", error: "premium_required" });
        } else {
          this.update({ phase: "error", error: e.message });
        }
      } else {
        this.update({ phase: "error", error: e instanceof Error ? e.message : String(e) });
      }
    }
    return this.status;
  }

  private settle(now: number, label: string) {
    this.settleUntil = now + SETTLE_MS;
    this.update({ lastAction: label });
  }
}
