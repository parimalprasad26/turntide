import { describe, expect, it } from "vitest";
import { buildCsp, newNonce, STATIC_SECURITY_HEADERS } from "./security-headers";

const base = { nonce: "abc123", supabaseUrl: "https://ref.supabase.co" };
const directive = (csp: string, name: string) => csp.split("; ").find((d) => d.startsWith(name + " ")) ?? "";

describe("CSP", () => {
  const csp = buildCsp({ ...base, dev: false });

  it("allows only nonce'd scripts (no unsafe-inline / unsafe-eval in production)", () => {
    const scripts = directive(csp, "script-src");
    expect(scripts).toContain("'nonce-abc123'");
    expect(scripts).toContain("'strict-dynamic'");
    expect(scripts).not.toContain("unsafe-inline");
    expect(scripts).not.toContain("unsafe-eval");
  });

  it("blocks clickjacking, plugins, base-tag and form hijacking", () => {
    expect(directive(csp, "frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive(csp, "object-src")).toBe("object-src 'none'");
    expect(directive(csp, "base-uri")).toBe("base-uri 'self'");
    expect(directive(csp, "form-action")).toBe("form-action 'self'");
  });

  it("only talks to us, our Supabase project and the Spotify API", () => {
    expect(directive(csp, "connect-src")).toBe(
      "connect-src 'self' https://ref.supabase.co wss://ref.supabase.co https://api.spotify.com",
    );
  });

  it("uses ws:// for a local http Supabase (tests) and wss:// for https", () => {
    const local = buildCsp({ nonce: "n", dev: true, supabaseUrl: "http://127.0.0.1:54321" });
    expect(directive(local, "connect-src")).toContain("ws://127.0.0.1:54321");
    expect(directive(local, "connect-src")).not.toContain("wss://");
  });

  it("only loads images from Spotify's CDN (no tracking pixels)", () => {
    const img = directive(csp, "img-src");
    expect(img).toContain("https://i.scdn.co");
    expect(img).not.toMatch(/https:(\s|$)|\*(\s|$)/); // no blanket https: or *
  });

  it("dev allows eval for React debugging; production upgrades insecure requests", () => {
    expect(directive(buildCsp({ ...base, dev: true }), "script-src")).toContain("'unsafe-eval'");
    expect(csp).toContain("upgrade-insecure-requests");
    expect(buildCsp({ ...base, dev: true })).not.toContain("upgrade-insecure-requests");
    expect(directive(csp, "style-src")).toBe("style-src 'self' 'nonce-abc123'"); // prod: no unsafe-inline styles
    // a plain-http production build (CI test server) must not upgrade its own requests
    expect(buildCsp({ ...base, dev: false, https: false })).not.toContain("upgrade-insecure-requests");
  });
});

describe("other headers and nonce", () => {
  it("sets the standard hardening headers", () => {
    const keys = STATIC_SECURITY_HEADERS.map((h) => h.key);
    expect(keys).toEqual(expect.arrayContaining(["X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Permissions-Policy", "Strict-Transport-Security"]));
  });

  it("nonces are random and long enough", () => {
    const a = newNonce();
    expect(a).not.toBe(newNonce());
    expect(atob(a).length).toBe(16);
  });
});
