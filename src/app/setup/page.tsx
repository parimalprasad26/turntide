import { Suspense } from "react";
import Link from "next/link";
import { runSetupChecks, type Check } from "@/lib/setup-checks";
import { getCurrentUser } from "@/lib/auth";
import { isDeploymentOwner } from "@/lib/owner";
import { Card } from "../ui";

export const metadata = { title: "Setup · Turntide" };

export default function SetupPage() {
  return (
    <Suspense fallback={<p className="pt-10 text-muted">Checking your setup…</p>}>
      <Setup />
    </Suspense>
  );
}

const ICON: Record<Check["status"], string> = { ok: "✅", fail: "❌", warn: "⚠️", manual: "👉" };

function CopyRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted">{label}</span>
      <code className="block break-all rounded-lg border border-border bg-background px-3 py-2 text-sm" data-testid={testId}>
        {value}
      </code>
    </div>
  );
}

async function Setup() {
  const report = await runSetupChecks();
  const user = await getCurrentUser();
  const owner = user ? await isDeploymentOwner(user.id) : false;

  // Once everything works, only the owner sees details: a finished deployment
  // shouldn't advertise its configuration to visitors.
  if (report.complete && !owner) {
    return (
      <div className="flex flex-col gap-4 pt-12">
        <h1 className="text-2xl font-bold">Setup complete ✅</h1>
        <p className="text-muted">This Turntide is ready. Log in with Spotify to get started.</p>
        <Link href="/" className="text-accent hover:underline">
          ← Home
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6 pt-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Set up your Turntide</h1>
        <p className="mt-1 text-sm text-muted">
          Live checks for this deployment. Secret values are never shown, only whether they work.
        </p>
      </div>

      <Card>
        <ul className="flex flex-col divide-y divide-border" data-testid="setup-checks">
          {report.checks.map((c) => (
            <li key={c.id} className="flex flex-col gap-1 py-3" data-testid={`check-${c.id}`} data-status={c.status}>
              <p className="text-sm">
                {ICON[c.status]} {c.label}
                {c.detail && <span className="text-muted"> · {c.detail}</span>}
              </p>
              {c.fix && c.status !== "ok" && <p className="text-xs text-muted">{c.fix}</p>}
            </li>
          ))}
        </ul>
      </Card>

      <Card className="flex flex-col gap-4">
        <h2 className="font-semibold">Values to paste</h2>
        {report.supabaseUrl && (
          <CopyRow
            label="Spotify Developer Dashboard → your app → Settings → Redirect URIs"
            value={`${report.supabaseUrl}/auth/v1/callback`}
            testId="spotify-redirect-uri"
          />
        )}
        {report.siteUrl && (
          <>
            <CopyRow label="Supabase → Authentication → URL Configuration → Site URL" value={report.siteUrl} testId="supabase-site-url" />
            <CopyRow
              label="Supabase → Authentication → URL Configuration → Redirect URLs"
              value={`${report.siteUrl}/**`}
              testId="supabase-redirect-url"
            />
          </>
        )}
      </Card>

      <Card className="flex flex-col gap-2 text-sm">
        <h2 className="font-semibold">Then</h2>
        <p className="text-muted">
          Add each friend&apos;s Spotify email under <strong>User Management</strong> in the Spotify Developer Dashboard
          (Development Mode allows about 5 users), then{" "}
          <Link href="/auth/login?next=%2Fsetup" prefetch={false} className="text-accent hover:underline">
            test the Spotify login
          </Link>
          . The first account to log in becomes this deployment&apos;s owner.
        </p>
      </Card>
    </div>
  );
}
