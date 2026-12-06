// Security headers (OWASP A02 Security Misconfiguration / A05 Injection
// defence-in-depth). The CSP is the safety net for XSS: the Supabase session
// cookie is readable by JS (by design of @supabase/ssr) and browsers hold a
// short-lived Spotify token, so an injected script must not be able to run or
// phone home.

export interface CspOptions {
  nonce: string;
  dev: boolean;
  /** Is this site served over https? (Always true in real deployments.) */
  https?: boolean;
  supabaseUrl: string; // e.g. https://<ref>.supabase.co (REST + Realtime websocket)
}

// Spotify image CDNs (album art). Nothing else may load images.
export const SPOTIFY_IMAGE_HOSTS = ["https://i.scdn.co", "https://*.spotifycdn.com"];

export function buildCsp({ nonce, dev, supabaseUrl, https = true }: CspOptions): string {
  const supabase = new URL(supabaseUrl);
  // Realtime websocket: wss:// for https (production), ws:// for a local http Supabase.
  const supabaseWs = `${supabase.protocol === "https:" ? "wss" : "ws"}://${supabase.host}`;
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    // Nonce + strict-dynamic: only scripts Next renders with this request's
    // nonce (and what they load) run. Dev needs eval for React debugging.
    "script-src": ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(dev ? ["'unsafe-eval'"] : [])],
    // Dev only: Turbopack injects CSS via <style> tags for hot reload, without
    // a nonce. Production stays strict (verified by e2e against a prod build).
    "style-src": dev ? ["'self'", "'unsafe-inline'"] : ["'self'", `'nonce-${nonce}'`],
    // React `style={{...}}` attributes (progress bar width). Style attributes
    // can't carry a nonce; CSS-only injection is low impact.
    "style-src-attr": ["'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:", ...SPOTIFY_IMAGE_HOSTS],
    "font-src": ["'self'"],
    // Browser talks only to us, Supabase (REST + Realtime) and the Spotify Web API.
    "connect-src": ["'self'", supabase.origin, supabaseWs, "https://api.spotify.com"],
    "manifest-src": ["'self'"],
    "worker-src": ["'self'", "blob:"],
    "media-src": ["'none'"],
    "object-src": ["'none'"],
    "frame-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"], // clickjacking
  };
  const parts = Object.entries(directives).map(([k, v]) => `${k} ${v.join(" ")}`);
  // Only over https. On a plain-http test server WebKit would upgrade our own
  // same-origin requests to https and break them (Chrome exempts 127.0.0.1).
  if (!dev && https) parts.push("upgrade-insecure-requests");
  return parts.join("; ");
}

// Headers for every response (pages, API, assets). CSP is added per request in proxy.ts.
export const STATIC_SECURITY_HEADERS: Array<{ key: string; value: string }> = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" }, // legacy browsers; CSP frame-ancestors is the modern control
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" }, // invite codes in URLs never leak cross-site
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
];

export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
