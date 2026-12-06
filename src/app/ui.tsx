// Small shared presentational pieces (server- and client-safe).
import Link from "next/link";

export function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <section className={`rounded-xl border border-border bg-card p-5 ${className}`}>{children}</section>;
}

export function Alert({ children, tone = "error" }: { children: React.ReactNode; tone?: "error" | "info" }) {
  const styles = tone === "error" ? "border-red-500/40 bg-red-500/10 text-red-200" : "border-accent/40 bg-accent/10 text-foreground";
  return (
    <p role={tone === "error" ? "alert" : "status"} data-testid={tone === "error" ? "error" : "notice"} className={`rounded-lg border px-3 py-2 text-sm ${styles}`}>
      {children}
    </p>
  );
}

export function SpotifyLoginButton({ next = "/" }: { next?: string }) {
  return (
    <Link
      href={`/auth/login?next=${encodeURIComponent(next)}`}
      prefetch={false}
      className="inline-flex items-center justify-center rounded-full bg-accent px-6 py-3 font-semibold text-black transition hover:brightness-110"
    >
      Log in with Spotify
    </Link>
  );
}

export const inputClass =
  "w-full rounded-lg border border-border bg-background px-3 py-2.5 text-sm outline-none transition focus:border-accent";
export const buttonClass =
  "rounded-lg bg-accent px-4 py-2.5 text-sm font-semibold text-black transition hover:brightness-110 disabled:opacity-50";
export const secondaryButtonClass =
  "rounded-lg border border-border px-3 py-2 text-sm transition hover:border-foreground/40 disabled:opacity-50";
export const dangerButtonClass =
  "rounded-lg border border-red-500/40 px-3 py-2 text-sm text-red-300 transition hover:bg-red-500/10 disabled:opacity-50";
