import "server-only";

// Structured security events (OWASP A09). One JSON line per event so they can
// be searched/alerted on in Vercel logs: filter for "security_event".
// Never log secrets, tokens or message contents.
export type SecurityEvent =
  | "auth_callback_failed"
  | "forbidden"
  | "rate_limited"
  | "not_member"
  | "e2e_route_blocked"
  | "account_deleted";

export function securityEvent(event: SecurityEvent, details: Record<string, string | number | boolean | null | undefined> = {}) {
  console.warn(JSON.stringify({ security_event: event, at: new Date().toISOString(), ...details }));
}
