"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/browser";
import { rowToDTO, type HostStateDTO, type HostStateRow } from "@/lib/host-state";
import { clockOffset } from "@/lib/sync/math";
import { FollowerEngine, type FollowStatus } from "@/lib/sync/follower";
import { BrowserSpotifyClient } from "@/lib/sync/spotify-client";

const LEADER_POLL_MS = 1_500; // fix 5: faster than S0's 3 s
const FALLBACK_POLL_MS = 15_000;
const FOLLOW_TICK_MS = 1_500;
const IDLE_TICK_MS = 5_000;

/** serverNow ≈ Date.now() + offset. Re-estimated every 5 minutes. */
export function useClockOffset() {
  const offset = useRef(0);
  useEffect(() => {
    let cancelled = false;
    const measure = async () => {
      const samples: Array<{ t0: number; server: number; t1: number }> = [];
      for (let i = 0; i < 5 && !cancelled; i++) {
        try {
          const t0 = Date.now();
          const res = await fetch("/api/time", { cache: "no-store" });
          const { now } = await res.json();
          samples.push({ t0, server: now, t1: Date.now() });
        } catch {
          // ignore a failed sample
        }
      }
      if (!cancelled && samples.length) offset.current = clockOffset(samples);
    };
    measure();
    const id = setInterval(measure, 5 * 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);
  return offset;
}

export interface HostView {
  live: boolean;
  state: HostStateDTO | null;
  endedReason?: string;
  /** Date.now() of the last successful update (API or Realtime); 0 = never */
  updatedAt: number;
}

/**
 * The host's playback. Only the elected leader polls the API quickly (which in
 * turn asks Spotify at most once per ~1.2 s per lobby); everyone gets updates
 * pushed from the host_state table over Realtime.
 */
export function useHostState(lobbyId: string, initialLive: boolean, isLeader: boolean): HostView {
  const [view, setView] = useState<HostView>({ live: initialLive, state: null, updatedAt: 0 });
  const [prevInitialLive, setPrevInitialLive] = useState(initialLive);
  if (prevInitialLive !== initialLive) {
    // Host toggled live (page refreshed with a new prop): reset during render.
    setPrevInitialLive(initialLive);
    setView({ live: initialLive, state: null, updatedAt: 0 });
  }

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(`/api/lobby/${lobbyId}/host-state`, { cache: "no-store" });
        if (!res.ok) return;
        const body = await res.json();
        if (!cancelled) setView({ live: Boolean(body.live), state: body.state ?? null, endedReason: body.endedReason, updatedAt: Date.now() });
      } catch {
        // transient network error; next poll retries
      }
    };
    load();
    const id = setInterval(load, isLeader && initialLive ? LEADER_POLL_MS : FALLBACK_POLL_MS);
    // Phones suspend background tabs: catch up immediately when you come back or reconnect.
    const onWake = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("online", onWake);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("online", onWake);
    };
  }, [lobbyId, isLeader, initialLive]);

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    (async () => {
      await supabase.realtime.setAuth();
      if (cancelled) return;
      channel = supabase
        .channel(`host_state:${lobbyId}`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "host_state", filter: `lobby_id=eq.${lobbyId}` },
          (payload) => {
            if (payload.eventType === "DELETE") setView((v) => ({ ...v, state: null, updatedAt: Date.now() }));
            else setView({ live: true, state: rowToDTO(payload.new as HostStateRow), updatedAt: Date.now() });
          },
        )
        .subscribe();
    })();
    return () => {
      cancelled = true;
      if (channel) supabase.removeChannel(channel);
    };
  }, [lobbyId]);

  return view;
}

/** Runs the follower engine against MY Spotify, on the device I chose, while `enabled`. */
export function useFollower(enabled: boolean, host: HostView, offset: React.RefObject<number>, deviceId: string | null) {
  const [status, setStatus] = useState<FollowStatus | null>(null);
  const engineRef = useRef<FollowerEngine | null>(null);
  const hostRef = useRef(host);
  useEffect(() => {
    hostRef.current = host;
  }, [host]);

  useEffect(() => {
    if (!enabled || !deviceId) return;
    const engine = new FollowerEngine(new BrowserSpotifyClient());
    engine.setDevice(deviceId);
    engineRef.current = engine;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;

    const loop = async () => {
      if (stopped) return;
      const h = hostRef.current;
      const s = h.live && h.state?.trackUri ? h.state : null;
      const hostPlayback = s
        ? {
            trackUri: s.trackUri!,
            progressMs: s.progressMs,
            observedAt: s.observedAt - offset.current, // server clock → my clock
            isPlaying: s.isPlaying,
            durationMs: s.durationMs,
          }
        : null;
      const next = await engine.tick(hostPlayback);
      if (stopped) return;
      setStatus({ ...next });
      timer = setTimeout(loop, hostPlayback?.isPlaying ? FOLLOW_TICK_MS : IDLE_TICK_MS);
    };
    loop();
    return () => {
      stopped = true;
      clearTimeout(timer);
      engineRef.current = null;
    };
  }, [enabled, offset, deviceId]);

  return {
    status: enabled ? status : null,
    rejoin: () => engineRef.current?.rejoin(),
  };
}
