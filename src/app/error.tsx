"use client";

// Friendly error page: never shows stack traces or internals (OWASP A10).
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="flex flex-col items-start gap-4 pt-16">
      <h1 className="text-2xl font-bold">Something went wrong</h1>
      <p className="text-muted">Please try again. If it keeps happening, reload the page or log in again.</p>
      <button onClick={reset} className="rounded-lg bg-accent px-4 py-2.5 text-sm font-semibold text-black">
        Try again
      </button>
    </div>
  );
}
