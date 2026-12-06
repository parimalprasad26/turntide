"use client";

import { useEffect, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/browser";
import { BrowserSpotifyClient, type TrackResult } from "@/lib/sync/spotify-client";
import {
  dismissSuggestionAction,
  playNextAction,
  suggestSongAction,
  withdrawSuggestionAction,
  type ActionState,
} from "../../actions";
import { Alert, buttonClass, Card, inputClass, secondaryButtonClass } from "../../ui";

export interface Suggestion {
  id: string;
  trackName: string;
  artists: string | null;
  albumArtUrl: string | null;
  suggestedBy: string;
  suggestedByName: string;
  refused: boolean; // Spotify wouldn't queue it; will be retried
}

interface Props {
  lobbyId: string;
  isHost: boolean;
  meId: string;
  rotation: Suggestion[]; // waiting songs, in play order
  lockedIn: Suggestion | null; // already in the host's Spotify queue
}

function Art({ url }: { url: string | null }) {
  return url ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={url} alt="" className="h-10 w-10 shrink-0 rounded object-cover" />
  ) : (
    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-border">♪</div>
  );
}

export function SuggestionsPanel({ lobbyId, isHost, meId, rotation, lockedIn }: Props) {
  const router = useRouter();

  // Live updates: any suggestion change in this lobby refreshes the list.
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    (async () => {
      await supabase.realtime.setAuth();
      if (cancelled) return;
      channel = supabase
        .channel(`suggestions:${lobbyId}`)
        .on("postgres_changes", { event: "*", schema: "public", table: "song_suggestions", filter: `lobby_id=eq.${lobbyId}` }, () =>
          router.refresh(),
        )
        .subscribe();
    })();
    return () => {
      cancelled = true;
      if (channel) supabase.removeChannel(channel);
    };
  }, [lobbyId, router]);

  return (
    <Card className="flex flex-col gap-4">
      <div>
        <h2 className="font-semibold">
          Song rotation {rotation.length > 0 && <span className="text-muted">({rotation.length})</span>}
        </h2>
        <p className="text-xs text-muted">Everyone takes turns, one song each per round.</p>
      </div>

      <SuggestSearch lobbyId={lobbyId} onSuggested={() => router.refresh()} />

      {lockedIn && (
        <div className="flex items-center gap-3 rounded-lg border border-accent/40 bg-accent/10 px-3 py-2" data-testid="locked-in">
          <Art url={lockedIn.albumArtUrl} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{lockedIn.trackName}</p>
            <p className="truncate text-xs text-muted">
              {lockedIn.artists} · added by {lockedIn.suggestedBy === meId ? "you" : lockedIn.suggestedByName}
            </p>
          </div>
          <span className="shrink-0 text-xs text-accent" title="Already in the host's Spotify queue, so it can't be moved or removed here">
            🔒 Locked in
          </span>
        </div>
      )}

      {rotation.length === 0 ? (
        <p className="text-sm text-muted" data-testid="no-suggestions">
          {lockedIn ? "Nothing else waiting." : "No songs waiting. Add one!"}
        </p>
      ) : (
        <ol className="flex flex-col divide-y divide-border" data-testid="suggestion-list">
          {rotation.map((s, i) => (
            <SuggestionRow key={s.id} s={s} isFirst={i === 0} isHost={isHost} isMine={s.suggestedBy === meId} onDone={() => router.refresh()} />
          ))}
        </ol>
      )}
    </Card>
  );
}

function SuggestionRow({ s, isFirst, isHost, isMine, onDone }: { s: Suggestion; isFirst: boolean; isHost: boolean; isMine: boolean; onDone: () => void }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<ActionState>) =>
    startTransition(async () => {
      setError(null);
      const result = await fn();
      if (result.error) setError(result.error);
      else onDone();
    });

  return (
    <li className="flex flex-col gap-2 py-3" data-testid="suggestion">
      <div className="flex flex-wrap items-center gap-3">
        <Art url={s.albumArtUrl} />
        <div className="min-w-0 flex-1 basis-40">
          <p className="truncate text-sm font-medium">{s.trackName}</p>
          <p className="truncate text-xs text-muted">
            {s.artists} · added by {isMine ? "you" : s.suggestedByName}
          </p>
          {s.refused && <p className="text-xs text-yellow-300">Spotify wouldn&apos;t queue this one. Trying again later.</p>}
        </div>
        {isHost && (
          <div className="flex w-full gap-2 sm:w-auto [&>button]:flex-1 sm:[&>button]:flex-none">
            {!isFirst && (
              <button className={secondaryButtonClass} disabled={pending} onClick={() => run(() => playNextAction(s.id))}>
                Play next
              </button>
            )}
            <button className={secondaryButtonClass} disabled={pending} onClick={() => run(() => dismissSuggestionAction(s.id))}>
              Remove
            </button>
          </div>
        )}
        {!isHost && isMine && (
          <button className={secondaryButtonClass} disabled={pending} onClick={() => run(() => withdrawSuggestionAction(s.id))}>
            Withdraw
          </button>
        )}
      </div>
      {error && <Alert>{error}</Alert>}
    </li>
  );
}

// true only after hydration (false during SSR and the first client render).
const noopSubscribe = () => () => {};
function useHydrated() {
  return useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
}

function SuggestSearch({ lobbyId, onSuggested }: { lobbyId: string; onSuggested: () => void }) {
  // Search runs in the browser (it uses the user's own Spotify token). Before
  // hydration a click would do a plain form submit and reload the page,
  // losing the search (seen as a flaky test on slow mobile loads).
  const hydrated = useHydrated();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TrackResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  async function search(e: React.FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setSearching(true);
    setError(null);
    setNotice(null);
    try {
      setResults(await new BrowserSpotifyClient().searchTracks(query));
    } catch {
      setError("Couldn't search Spotify. Try again.");
    } finally {
      setSearching(false);
    }
  }

  function suggest(t: TrackResult) {
    startTransition(async () => {
      setError(null);
      const result = await suggestSongAction(lobbyId, t.uri); // server looks up the details
      if (result.error) setError(result.error);
      else {
        setNotice(`Added “${t.name}”. It's in the rotation.`);
        setResults(null);
        setQuery("");
        onSuggested();
      }
    });
  }

  return (
    <div className="flex flex-col gap-2">
      <form onSubmit={search} className="flex gap-2">
        <input
          aria-label="Search for a song to add"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search for a song to add"
          maxLength={100}
          className={inputClass}
        />
        <button className={secondaryButtonClass} disabled={searching || !hydrated}>
          {searching ? "…" : "Search"}
        </button>
      </form>
      {results && results.length === 0 && <p className="text-sm text-muted">No songs found.</p>}
      {results && results.length > 0 && (
        <ul className="flex flex-col divide-y divide-border rounded-lg border border-border" data-testid="search-results">
          {results.map((t) => (
            <li key={t.uri} className="flex items-center gap-3 px-3 py-2">
              <Art url={t.albumArtUrl} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm">{t.name}</p>
                <p className="truncate text-xs text-muted">{t.artists}</p>
              </div>
              <button className={buttonClass} disabled={pending} onClick={() => suggest(t)} aria-label={`Add ${t.name}`}>
                Add
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone="info">{notice}</Alert>}
    </div>
  );
}
