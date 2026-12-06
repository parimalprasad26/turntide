// Only allow redirects to paths on our own site, to prevent open redirects
// through ?next= (e.g. ?next=//evil.com or ?next=https://evil.com).
export function safeNextPath(next: string | null | undefined, fallback = "/"): string {
  if (!next) return fallback;
  if (!next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return fallback;
  if (/[\u0000-\u001f]/.test(next)) return fallback;
  try {
    const url = new URL(next, "http://placeholder.local");
    if (url.origin !== "http://placeholder.local") return fallback;
    return url.pathname + url.search;
  } catch {
    return fallback;
  }
}
