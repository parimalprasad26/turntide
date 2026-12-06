import { Suspense } from "react";
import { redirect } from "next/navigation";
import Link from "next/link";
import { getCurrentUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { Card } from "../../ui";
import { LobbyRoom, type Member } from "./lobby-room";
import type { Suggestion } from "./suggestions-panel";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export default function LobbyPage({ params }: PageProps<"/lobby/[id]">) {
  return (
    <Suspense fallback={<p className="pt-10 text-muted">Loading lobby…</p>}>
      <Lobby params={params} />
    </Suspense>
  );
}

function NoAccess() {
  return (
    <Card className="mt-10 flex flex-col gap-3" >
      <h1 className="text-xl font-semibold" data-testid="no-access">
        You&apos;re not in this lobby
      </h1>
      <p className="text-sm text-muted">It may have been deleted, or the host removed you. Ask the host for a new invite link.</p>
      <Link href="/" className="text-sm text-accent hover:underline">
        ← Back home
      </Link>
    </Card>
  );
}

async function Lobby({ params }: { params: PageProps<"/lobby/[id]">["params"] }) {
  const { id } = await params;
  const user = await getCurrentUser();
  if (!user) redirect(`/auth/login?next=${encodeURIComponent(`/lobby/${id}`)}`);
  if (!UUID_RE.test(id)) return <NoAccess />;

  const supabase = await createClient();
  // RLS only returns these rows to active members, so "no row" means "no access".
  const { data: lobby } = await supabase
    .from("lobbies")
    .select("id, name, host_id, invite_code, is_live")
    .eq("id", id)
    .maybeSingle();
  if (!lobby) return <NoAccess />;

  const { data: rows } = await supabase
    .from("lobby_members")
    .select("user_id, role, joined_at, profiles(display_name, avatar_url, product)")
    .eq("lobby_id", id)
    .is("removed_at", null)
    .order("joined_at", { ascending: true });

  const members: Member[] = (rows ?? []).map((r) => {
    const p = r.profiles as unknown as { display_name: string; avatar_url: string | null; product: string | null } | null;
    return {
      userId: r.user_id,
      role: r.role as Member["role"],
      displayName: p?.display_name ?? "Listener",
      avatarUrl: p?.avatar_url ?? null,
      product: p?.product ?? null,
    };
  });

  // Pending suggestions plus the last few decisions, oldest first.
  const { data: suggestionRows } = await supabase
    .from("song_suggestions")
    .select("id, track_uri, track_name, artists, album_art_url, status, suggested_by, created_at, profiles(display_name)")
    .eq("lobby_id", id)
    .in("status", ["pending", "queued"])
    .order("created_at", { ascending: true })
    .limit(50);
  const suggestions: Suggestion[] = (suggestionRows ?? []).map((r) => ({
    id: r.id,
    trackUri: r.track_uri,
    trackName: r.track_name,
    artists: r.artists,
    albumArtUrl: r.album_art_url,
    status: r.status as Suggestion["status"],
    suggestedBy: r.suggested_by,
    suggestedByName: (r.profiles as unknown as { display_name: string } | null)?.display_name ?? "Someone",
  }));

  return (
    <LobbyRoom
      suggestions={suggestions}
      lobbyId={lobby.id}
      name={lobby.name}
      inviteCode={lobby.invite_code}
      isHost={lobby.host_id === user.id}
      isLive={lobby.is_live}
      me={{ id: user.id, displayName: user.displayName, product: user.product }}
      members={members}
    />
  );
}
