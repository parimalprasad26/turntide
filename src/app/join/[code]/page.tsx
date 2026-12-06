import { Suspense } from "react";
import { getCurrentUser } from "@/lib/auth";
import { Card, SpotifyLoginButton } from "../../ui";
import { JoinByCodeForm } from "../../forms";

export default function JoinPage({ params }: PageProps<"/join/[code]">) {
  return (
    <Suspense fallback={<p className="pt-10 text-muted">Loading…</p>}>
      <Join params={params} />
    </Suspense>
  );
}

async function Join({ params }: { params: PageProps<"/join/[code]">["params"] }) {
  const { code: rawCode } = await params;
  const code = decodeURIComponent(rawCode).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 32);
  const user = await getCurrentUser();

  return (
    <div className="flex flex-col gap-6 pt-12">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">You&apos;re invited 🎧</h1>
        <p className="mt-2 text-muted">Someone invited you to their Turntide.</p>
      </div>
      <Card className="flex flex-col gap-4">
        {user ? (
          // Joining is a POST (server action), never a side effect of opening the link.
          <JoinByCodeForm defaultCode={code} />
        ) : (
          <>
            <p className="text-sm text-muted">Log in with Spotify to join. You&apos;ll come straight back here.</p>
            <div>
              <SpotifyLoginButton next={`/join/${code}`} />
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
