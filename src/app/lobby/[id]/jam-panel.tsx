"use client";

import { useActionState, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BrowserSpotifyClient, SpotifyApiError, type Device } from "@/lib/sync/spotify-client";
import { useRouter } from "next/navigation";
import { setLiveAction, type ActionState } from "../../actions";
import { Alert, buttonClass, Card, secondaryButtonClass } from "../../ui";
import { positionAt } from "@/lib/sync/math";
import type { FollowStatus } from "@/lib/sync/follower";
import { useClockOffset, useFollower, useHostState, type HostView } from "./use-jam";
import type { UpNextItem } from "@/lib/host-state";

interface Props {
  lobbyId: string;
  isHost: boolean;
  hostName: string;
  isLive: boolean;
  isLeader: boolean;
  myProduct: string | null;
  onLiveChanged: () => void;
}

export function JamPanel({ lobbyId, isHost, hostName, isLive, isLeader, myProduct, onLiveChanged }: Props) {
  const offset = useClockOffset();
  const host = useHostState(lobbyId, isLive, isLeader);
  const [listening, setListening] = useState(false);
  const [picking, setPicking] = useState(false);
  const [device, setDevice] = useState<Device | null>(null);
  const follower = useFollower(!isHost && listening, host, offset, device?.id ?? null);
  const live = host.live;
  const online = useOnline();

  return (
    <Card className="flex flex-col gap-4" >
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Now playing</h2>
        <span
          data-testid="live-badge"
          className={`rounded-full px-2 py-0.5 text-xs ${live ? "bg-red-500/20 text-red-300" : "bg-border text-muted"}`}
        >
          {live ? "● LIVE" : "Offline"}
        </span>
      </div>

      {!online && (
        <Alert>You&apos;re offline. Music keeps playing on your Spotify; syncing resumes when you&apos;re back online.</Alert>
      )}

      {live ? (
        <NowPlaying host={host} offset={offset} isHost={isHost} hostName={hostName} />
      ) : (
        <p className="text-sm text-muted" data-testid="not-live">
          {host.endedReason === "idle"
            ? "The jam ended after 30 minutes without music."
            : isHost
              ? "Play something on your Spotify (phone or laptop), then press Go Live. Everyone who taps “Listen along” will hear it in sync on their own Spotify."
              : `Waiting for ${hostName} to go live.`}
        </p>
      )}

      {live && host.state?.trackUri && <UpNext items={host.state.upNext ?? []} isHost={isHost} />}

      {isHost ? (
        <LiveToggle lobbyId={lobbyId} live={live} onChanged={onLiveChanged} />
      ) : (
        live && (
          <ListenControls
            premium={myProduct === "premium"}
            listening={listening}
            picking={picking}
            device={device}
            status={follower.status}
            onStart={() => setPicking(true)}
            onPick={(d) => {
              rememberDevice(d.id);
              setDevice(d);
              setPicking(false);
              setListening(true);
            }}
            onCancelPick={() => setPicking(false)}
            onChangeDevice={() => {
              forgetDevice();
              setListening(false);
              setPicking(true);
            }}
            onStop={() => setListening(false)}
            onRejoin={follower.rejoin}
          />
        )
      )}
    </Card>
  );
}

function NowPlaying({ host, offset, isHost, hostName }: { host: HostView; offset: React.RefObject<number>; isHost: boolean; hostName: string }) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now() + offset.current);
    const id = setInterval(tick, 500);
    const first = setTimeout(tick, 0);
    return () => {
      clearInterval(id);
      clearTimeout(first);
    };
  }, [offset]);

  const s = host.state;
  if (!s || s.status === "host_idle" || !s.trackUri) {
    return (
      <p className="text-sm text-muted" data-testid="host-idle">
        {s?.status === "host_not_connected"
          ? `${isHost ? "Your" : `${hostName}'s`} Spotify needs reconnecting. ${isHost ? "Log out and log in again." : ""}`
          : isHost
            ? "Nothing playing. Start a song on your Spotify."
            : `${hostName} isn't playing anything right now.`}
      </p>
    );
  }

  const pos = now ? positionAt({ ...s, trackUri: s.trackUri }, now) : s.progressMs;
  // Leader polls every 1.5 s and the fallback poll is 15 s, so >20 s without
  // any update means we've lost the connection to the host's playback.
  const stale = host.updatedAt > 0 && now > 0 && now - offset.current - host.updatedAt > 20_000;
  const pct = s.durationMs ? Math.min(100, (pos / s.durationMs) * 100) : 0;
  const fmt = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}`;

  return (
    <div className="flex items-center gap-4" data-testid="now-playing">
      {s.albumArtUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={s.albumArtUrl} alt="" className="h-16 w-16 shrink-0 rounded-md object-cover" />
      ) : (
        <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-md bg-border text-2xl">♪</div>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium" data-testid="track-name">
          {s.trackName}
        </p>
        <p className="truncate text-sm text-muted">{s.artists}</p>
        <div className="mt-2 h-1 w-full overflow-hidden rounded bg-border">
          <div className="h-full bg-accent transition-[width] duration-500 ease-linear" style={{ width: `${pct}%` }} />
        </div>
        {stale && (
          <p className="mt-2 text-xs text-yellow-300" data-testid="host-stale">
            Lost connection to the host&apos;s playback. Retrying…
          </p>
        )}
        <div className="mt-1 flex justify-between text-xs text-muted">
          <span>{fmt(pos)}</span>
          <span data-testid="host-playing">{s.isPlaying ? "Playing" : "Paused"}</span>
          <span>{s.durationMs ? fmt(s.durationMs) : ""}</span>
        </div>
      </div>
    </div>
  );
}

function LiveToggle({ lobbyId, live, onChanged }: { lobbyId: string; live: boolean; onChanged: () => void }) {
  const router = useRouter();
  const [state, action, pending] = useActionState(async (prev: ActionState, fd: FormData) => {
    const result = await setLiveAction(prev, fd);
    if (result.ok) {
      onChanged();
      router.refresh();
    }
    return result;
  }, {} as ActionState);

  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="lobbyId" value={lobbyId} />
      <input type="hidden" name="live" value={live ? "false" : "true"} />
      <div>
        <button className={live ? secondaryButtonClass : buttonClass} disabled={pending}>
          {pending ? "…" : live ? "End jam" : "Go Live"}
        </button>
      </div>
      {state.error && <Alert>{state.error}</Alert>}
    </form>
  );
}

const PHASE_TEXT: Record<FollowStatus["phase"], string> = {
  starting: "Connecting to your Spotify…",
  "waiting-for-host": "Waiting for the host to play…",
  syncing: "Syncing…",
  "in-sync": "In sync",
  "left-sync": "You're playing your own music.",
  "no-device": "Can't reach that device. Open the Spotify app on it and play any song for a second.",
  unavailable: "This song isn't available on your Spotify (often a country restriction). You'll rejoin on the next song.",
  error: "Something went wrong with your Spotify.",
};

const DEVICE_KEY = "turntide:listen-device";
function rememberedDevice(): string | null {
  try {
    return localStorage.getItem(DEVICE_KEY);
  } catch {
    return null;
  }
}
function rememberDevice(id: string) {
  try {
    localStorage.setItem(DEVICE_KEY, id);
  } catch {}
}
function forgetDevice() {
  try {
    localStorage.removeItem(DEVICE_KEY);
  } catch {}
}

const DEVICE_ICON: Record<string, string> = { Smartphone: "📱", Computer: "💻", Speaker: "🔊", TV: "📺", Tablet: "📱" };

// Pick which of MY Spotify devices to play on. Never guess: on the same Wi-Fi,
// Spotify Connect also lists other people's laptops and speakers here.
function DevicePicker({ onPick, onCancel }: { onPick: (d: Device) => void; onCancel: () => void }) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const onPickRef = useRef(onPick);
  useEffect(() => {
    onPickRef.current = onPick;
  }, [onPick]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await new BrowserSpotifyClient().getDevices();
        if (cancelled) return;
        const remembered = list.find((d) => d.id === rememberedDevice());
        const phones = list.filter((d) => d.type === "Smartphone");
        // Auto-start only when there's no ambiguity.
        if (remembered) return onPickRef.current(remembered);
        if (list.length === 1 && phones.length === 1) return onPickRef.current(phones[0]);
        setError(null);
        setDevices(list);
        setSelected(phones.length === 1 ? phones[0].id : null);
      } catch (e) {
        if (cancelled) return;
        setError(
          e instanceof SpotifyApiError && e.status === 403
            ? "Spotify Premium is required to listen along."
            : e instanceof SpotifyApiError && (e.status === 409 || e.status === 401)
              ? "Your Spotify login has expired. Log out and log in again to keep listening."
              : "Couldn't load your Spotify devices. Check your connection and tap Refresh.",
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloads]);

  return (
    <div className="flex flex-col gap-3" data-testid="device-picker">
      <p className="text-sm font-medium">Where do you want to listen?</p>
      {error && <Alert>{error}</Alert>}
      {devices === null && !error && <p className="text-sm text-muted">Finding your Spotify devices…</p>}
      {devices && devices.length === 0 && (
        <p className="text-sm text-muted">No devices found. Open the Spotify app on your phone and play any song for a second, then tap Refresh.</p>
      )}
      {devices && devices.length > 0 && (
        <div className="flex flex-col gap-1" role="radiogroup">
          {devices.map((d) => (
            <label key={d.id} className="flex cursor-pointer items-center gap-3 rounded-lg border border-border px-3 py-2 text-sm has-[:checked]:border-accent">
              <input type="radio" name="device" value={d.id} checked={selected === d.id} onChange={() => setSelected(d.id)} />
              <span>{DEVICE_ICON[d.type] ?? "🎵"}</span>
              <span className="flex-1">{d.name}</span>
              <span className="text-xs text-muted">{d.type}</span>
            </label>
          ))}
          <p className="text-xs text-muted">
            Pick <strong>your own</strong> phone. On shared Wi-Fi, Spotify also shows other people&apos;s laptops and speakers here.
          </p>
        </div>
      )}
      <div className="flex gap-2">
        <button
          className={buttonClass}
          disabled={!selected}
          onClick={() => {
            const d = devices?.find((x) => x.id === selected);
            if (d) onPick(d);
          }}
        >
          Start listening
        </button>
        <button className={secondaryButtonClass} onClick={() => setReloads((n) => n + 1)}>
          Refresh
        </button>
        <button className={secondaryButtonClass} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ListenControls({
  premium,
  listening,
  picking,
  device,
  status,
  onStart,
  onPick,
  onCancelPick,
  onChangeDevice,
  onStop,
  onRejoin,
}: {
  premium: boolean;
  listening: boolean;
  picking: boolean;
  device: Device | null;
  status: FollowStatus | null;
  onStart: () => void;
  onPick: (d: Device) => void;
  onCancelPick: () => void;
  onChangeDevice: () => void;
  onStop: () => void;
  onRejoin: () => void;
}) {
  if (!premium) {
    return <Alert>Listening along needs Spotify Premium.</Alert>;
  }
  if (picking) return <DevicePicker onPick={onPick} onCancel={onCancelPick} />;
  if (!listening) {
    return (
      <div className="flex flex-col gap-2">
        <div>
          <button className={buttonClass} onClick={onStart}>
            🎧 Listen along
          </button>
        </div>
        <p className="text-xs text-muted">Keep the Spotify app open on your phone. We&apos;ll play the same song there, in sync.</p>
      </div>
    );
  }

  const phase = status?.phase ?? "starting";
  const errorText =
    status?.error === "premium_required"
      ? "Spotify says this account can't be controlled (Premium required)."
      : status?.error === "spotify_not_connected"
        ? "Your Spotify login has expired. Log out and log in again to keep listening."
        : status?.error === "rate_limited"
          ? "Spotify is busy. Retrying in a few seconds…"
          : null;
  return (
    <div className="flex flex-col gap-2" data-testid="follow-status" data-phase={phase}>
      <p className="text-sm">
        <span className={phase === "in-sync" ? "text-accent" : ""}>{errorText ?? PHASE_TEXT[phase]}</span>
        {phase === "in-sync" && status?.driftMs != null && (
          <span className="text-muted"> · {(Math.abs(status.driftMs) / 1000).toFixed(1)} s</span>
        )}
        {device && <span className="text-muted"> · on {device.name}</span>}
      </p>
      <div className="flex gap-2">
        {phase === "left-sync" && (
          <button className={buttonClass} onClick={onRejoin}>
            Rejoin
          </button>
        )}
        <button className={secondaryButtonClass} onClick={onChangeDevice}>
          Change device
        </button>
        <button className={secondaryButtonClass} onClick={onStop}>
          Stop listening
        </button>
      </div>
    </div>
  );
}

// navigator.onLine as a React external store (no setState-in-effect).
function subscribeOnline(callback: () => void) {
  window.addEventListener("online", callback);
  window.addEventListener("offline", callback);
  return () => {
    window.removeEventListener("online", callback);
    window.removeEventListener("offline", callback);
  };
}
function useOnline() {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
}

// The next few songs in the host's Spotify queue, with who suggested each.
function UpNext({ items, isHost }: { items: UpNextItem[]; isHost: boolean }) {
  if (items.length === 0) {
    return (
      <p className="text-xs text-muted" data-testid="up-next-empty">
        Nothing queued. {isHost ? "Add friends' suggestions below, or queue songs in Spotify." : "Suggest a song below!"}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2" data-testid="up-next">
      <p className="text-xs font-medium uppercase tracking-wide text-muted">Up next</p>
      <ol className="flex flex-col gap-2">
        {items.slice(0, 5).map((t, i) => (
          <li key={`${t.uri}-${i}`} className="flex items-center gap-3" data-testid="up-next-item">
            {t.albumArtUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={t.albumArtUrl} alt="" className="h-9 w-9 shrink-0 rounded object-cover" />
            ) : (
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-border text-sm">♪</div>
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{t.name}</p>
              <p className="truncate text-xs text-muted">
                {t.artists}
                {t.suggestedBy ? <span className="text-accent"> · suggested by {t.suggestedBy}</span> : null}
              </p>
            </div>
          </li>
        ))}
      </ol>
      {items.length > 5 && <p className="text-xs text-muted">+ {items.length - 5} more</p>}
    </div>
  );
}
