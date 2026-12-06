# Security policy

## Reporting a vulnerability

Please **don't open a public issue** for security problems.

Report privately through GitHub: **Security → Report a vulnerability** on this
repository (GitHub private vulnerability reporting). Include:

- what you found and where (URL, file, or endpoint);
- steps to reproduce;
- the impact you think it has.

You'll get an acknowledgement within 7 days. Please give us a reasonable time to
fix the issue before disclosing it publicly.

## Scope

- **In scope:** this codebase, and the default configuration described in the
  README (Supabase setup, `setup.sql`, the Vercel deploy).
- **Out of scope:** individual self-hosted deployments run by other people, and
  vulnerabilities in Spotify, Supabase, Vercel or other third parties (report
  those to them).

## What we already do

The README's Security section and `PLAN.md` (S4c, an OWASP Top 10 review)
describe the existing protections: RLS everywhere, least-privilege grants,
encrypted tokens, a strict CSP, Spotify-only sign-up, rate limits, and CI with a
secret scan and dependency audit.
