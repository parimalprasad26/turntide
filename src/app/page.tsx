import Link from "next/link";
import { Suspense } from "react";
import { getCurrentUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { errorMessage } from "@/lib/errors";
import { Alert, Card, SpotifyLoginButton } from "./ui";
import { CreateLobbyForm, DeleteAccountForm, JoinByCodeForm } from "./forms";

const NOTICES: Record<string, string> = {
  left: "You left the lobby.",
  removed: "The host removed you from that lobby.",
  deleted: "That lobby was deleted by the host.",
  account_deleted: "Your account and all your data were deleted.",
};

export default function HomePage({ searchParams }: PageProps<"/">) {
  return (
    <Suspense fallback={<p className="pt-10 text-muted">Loading…</p>}>
      <Home searchParams={searchParams} />
    </Suspense>
  );
}

async function Home({ searchParams }: { searchParams: PageProps<"/">["searchParams"] }) {
  const params = await searchParams;
  const error = errorMessage(typeof params.error === "string" ? params.error : null);
  const notice = typeof params.notice === "string" ? NOTICES[params.notice] : undefined;
  const user = await getCurrentUser();

  if (!user) {
    return (
      <div className="flex flex-col items-start gap-6 pt-16">
        <h1 className="text-4xl font-bold tracking-tight">Listen together, in sync.</h1>
        <p className="max-w-md text-muted">
          A private lobby for you and your friends. When the host plays music on Spotify, everyone in the lobby hears
          the same song at the same second, on their own Spotify.
        </p>
        {error && <Alert>{error}</Alert>}
        {notice && <Alert tone="info">{notice}</Alert>}
        <SpotifyLoginButton />
        <p className="text-xs text-muted">Needs Spotify Premium. The host must add your Spotify email to the app first.</p>
      </div>
    );
  }

  const supabase = await createClient();
  const { data: memberships } = await supabase
    .from("lobby_members")
    .select("role, lobbies(id, name)")
    .eq("user_id", user.id)
    .is("removed_at", null)
    .order("joined_at", { ascending: false });

  return (
    <div className="flex flex-col gap-6 pt-6">
      <h1 className="text-2xl font-bold tracking-tight">Hey {user.displayName} 👋</h1>
      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone="info">{notice}</Alert>}
      {user.product && user.product !== "premium" && (
        <Alert>Your Spotify account isn&apos;t Premium, so you won&apos;t be able to listen along. You can still join lobbies.</Alert>
      )}

      <Card>
        <h2 className="mb-3 font-semibold">Your lobbies</h2>
        {memberships && memberships.length > 0 ? (
          <ul className="flex flex-col divide-y divide-border" data-testid="lobby-list">
            {memberships.map((m) => {
              const lobby = m.lobbies as unknown as { id: string; name: string } | null;
              if (!lobby) return null;
              return (
                <li key={lobby.id}>
                  <Link href={`/lobby/${lobby.id}`} className="flex items-center justify-between py-3 hover:text-accent">
                    <span>{lobby.name}</span>
                    <span className="text-xs text-muted">{m.role === "host" ? "Host" : "Member"}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-muted">No lobbies yet. Create one or join a friend&apos;s.</p>
        )}
      </Card>

      <Card className="flex flex-col gap-6">
        <CreateLobbyForm />
        <JoinByCodeForm />
      </Card>

      <DeleteAccountForm />
    </div>
  );
}
