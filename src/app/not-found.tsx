import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex flex-col items-start gap-4 pt-16">
      <h1 className="text-2xl font-bold">Page not found</h1>
      <p className="text-muted">This page doesn&apos;t exist, or the link is out of date.</p>
      <Link href="/" className="text-accent hover:underline">
        ← Back home
      </Link>
    </div>
  );
}
