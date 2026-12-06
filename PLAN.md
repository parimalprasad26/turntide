# Turntide (formerly Jam Lobby): Build Plan

## What we're building

A **permanent private lobby** for you and up to ~4 friends. When you press
**Go Live** and play music in your normal Spotify app, friends in the lobby
hear the same song at the same second, each on **their own** Spotify app
(mostly phones). Friends can suggest songs for the host to queue.

**Why not just use Spotify Jam?** Jam already does remote group listening.
Our edge is a permanent private lobby you control, on your own terms.

## Hard constraints

- **About 5 users in total** (the Spotify app is in Development Mode). Add each
  friend's email under **User Management** in the Spotify Developer Dashboard.
- **Everyone needs Spotify Premium.** Remote control of playback requires it.
- **Friends are mostly on phones.** The Web Playback SDK doesn't run in mobile
  browsers, so we **remote-control each friend's own Spotify app** through the
  Web API (the same mechanism as Spotify Connect). The in-browser player is
  optional, for desktop only.
- **Your Client ID identifies the app.** It doesn't share your stream. Each
  friend logs in with their own account once.
- **Sync target: ~1.5 s** between people (remote control is less precise than
  an in-browser player).
- **Spotify Developer Policy:** free, private, non-commercial use only.
  Re-check the policy before any monetisation or public launch.

## Architecture

```
Your phone/laptop Spotify  ◀── read state (one leader checks every 3–15 s)
                                     │
Next.js on Vercel (API routes) ──────┤ server-only: tokens, Spotify calls, cache
                                     │
Supabase: Postgres + Realtime ───────┘ lobby, members, live state → pushed to all
                                     │
Friends' browsers (lobby page) ──▶ tell THEIR OWN Spotify app: play X at position Y
```

There's no separate always-on server. When nobody has the lobby open, nothing runs.

## Key design decisions

1. **The lobby is permanent; going live is opt-in.** The host presses **Go Live**.
   It turns off automatically after 30 minutes without playback. Friends only
   see the host's playback while live, and no listening history is stored.
2. **One checker per lobby.** The member who has been present longest becomes
   the "leader" (chosen through Supabase presence) and calls
   `/api/lobby/:id/host-state` every 3 s while playing and every 15 s while
   paused. It stops when all tabs are hidden. If the leader leaves, the next
   member takes over.
3. **Server cache as a backstop.** If the host state in the database is less
   than 3 s old, the server returns it instead of calling Spotify. A
   misbehaving client can't flood your Spotify account.
4. **Friends receive song info, never tokens.** The host's token stays on the server.
5. **Sync logic:**
   - Time each Spotify request and treat the midpoint as the moment the
     position was observed.
   - A track change or play/pause change triggers a re-sync immediately.
   - If the position is off by more than 2 s from what we expect, treat it as a seek.
   - Each friend's client corrects drift above 1.5 s by sending a seek to their own device.
6. **Never fight the friend.** If a friend plays something else on their own
   phone, show **"You left sync"** with a **Rejoin** button. Don't override it.
7. **All Spotify calls go through one `SpotifyClient` module**, so tests can
   swap in a fake Spotify.

## Security

- **Spotify refresh tokens:**
  - Encrypt with **AES-256-GCM** before saving. The key lives in server-only env vars.
  - Store them in a `spotify_tokens` table that no user can read, with an RLS
    rule that denies everything. Only the service role can access it.
- **Capturing the token at login:** Supabase returns the Spotify refresh token
  **only once, at login**, and never refreshes it. Save it in the login callback.
  If saving fails, make the user log in again.
- **Token refresh:** Only one refresh runs at a time (a Postgres advisory lock),
  and we always save the newest refresh token Spotify returns.
- **Invite codes:** 12 random characters (about 60 bits), and joining goes
  through an RPC with a rate limit. Lobbies can't be browsed or listed.
  The host can **Reset code** and **Remove member**.
- **Realtime:** private channels only, with an RLS membership check on `realtime.messages`.
- **Every API route checks lobby membership** against the Supabase session.
- **The service role key is server-only.** No `NEXT_PUBLIC_` prefix, never
  committed, and used only by the token and playback-state code.
- **Roles are set by the server** (as in domestique's `handle_new_group`). Clients never set their own role.

## Data model

- `profiles`: `id`, `spotify_id`, `display_name`, `avatar_url`, `product`
- `spotify_tokens`: `user_id`, `refresh_token_enc`, `access_token_enc`, `expires_at` (service role only)
- `lobbies`: `id`, `name`, `host_id`, `invite_code` (unique, 12 chars), `is_live`, `live_until`, `created_at`
- `lobby_members`: `lobby_id`, `user_id`, `role` (host/member), `joined_at`, `removed_at`
- `host_state`: one row per lobby: `track_uri`, track info, `progress_ms`,
  `observed_at`, `is_playing`, `version`, `fetched_at` (written only by the server)
- `join_attempts`: for rate limiting

## Cost: $0

- **Vercel Hobby:** low request volume, thanks to the one-leader design.
- **Supabase free tier:** projects pause after about a week without activity.
  A weekly GitHub Action ping keeps the "permanent" lobby awake.

---

## Phases

Each phase is its own branch and PR: build → tests pass → push → you merge.

### S0: Spike (de-risk phone sync) ✅ GO (2026-12-05)

> **Result:** Steady drift is about 0.2–0.3 s on a remote Samsung phone,
> including when the phone is locked or Spotify is in the background.
> Six follower-engine fixes are carried into S2. See
> [spike/RESULTS.md](spike/RESULTS.md).

**Question:** Can we read your playback and remote-control a friend's
**phone** Spotify to the same song and position, reliably, within ~1.5 s?

- A standalone Node script, separate from the real app. It needs no secret,
  only the Client ID (it uses PKCE).
- Log in as host and as follower (the follower can be a friend logging in from
  their own phone and pasting back the redirect URL).
- Run a follow loop. Log drift, command latency, and errors such as no active
  device, 403 and 429. Print a summary.
- **Test scenarios:**
  - Normal play
  - Host skips a song
  - Host seeks
  - Host pauses
  - Friend's phone screen locked
  - Spotify in the background on the friend's phone

**Go/no-go:**
- **Go:** at least 90% of samples within 1.5 s, and the phone keeps following
  with the screen locked.
- **No-go:** we rethink (for example, desktop-only, or an "open Spotify" nudge).

### S1: Foundation

**Goal:** You and a friend are in the lobby, and a stranger without the code can't get in.

- Next.js app (lyricore's setup), Supabase migrations and security rules for the tables above
- Spotify login through Supabase Auth; save tokens encrypted at login
- Permanent lobby; join through `/join/[code]` (domestique's `pendingJoin` flow)
- Leave, remove member, reset code
- Who's online (presence); "needs Premium" badge
- **Tests:** create, join, wrong code, join rate limit, removed member is
  blocked, non-member can't read lobby data

### S2: Follow the host

**Goal:** Friends on phones follow your song changes, pauses and seeks.

- Go Live toggle with auto-off
- Leader election, `/api/lobby/:id/host-state` with the server cache, and the `host_state` row pushed over Realtime
- Follower engine (S0 logic made production-grade), including the 6 fixes in
  `spike/RESULTS.md`:
  - Plain resume instead of re-sending the song
  - Settle tick after commands
  - Stable lead tuning
  - 0.5 s correction after a track switch
  - 1.5 s leader poll
  - Self-pause telemetry
- Test with an iPhone as well as Android
- Device picker ("play on: iPhone"), "You left sync" and Rejoin
- **Tests:**
  - Sync math (Vitest)
  - Only one leader polls
  - Cache prevents extra Spotify calls
  - Follower reacts to track, pause and seek changes (fake Spotify)

> **S2 real-device test (2026-12-05), live on https://jam-lobby.vercel.app.**
> The host plus three friends on phones. Sync confirmed working.
> Bugs found and fixed, each with a regression test:
> 1. The app paused a friend's *own* music while the host was paused.
> 2. With no active device, the engine guessed the first device in the
>    friend's list. On shared Wi-Fi that was the **host's laptop** (Spotify
>    Connect). Fixed: the engine never guesses, and there's a device picker.
> 3. Supabase's built-in email (≈2/hour) blocked new sign-ups through
>    "Confirm email". Switched off; the Spotify allowlist is the gate.
>
> Open question: should two pauses within 30 s by a friend count as "left sync"?

### S3: Song suggestions ✅ (lyrics dropped from the plan, 2026-12-06)

**Goal:** Friends shape the music without taking control.

- Friends search Spotify (with their own token) and suggest songs; at most
  5 waiting per friend, no duplicates
- The host sees suggestions live and can **Add to queue** (goes into the
  host's Spotify queue, checked server-side as host-only) or **Dismiss**
- Friends can withdraw their own suggestions; everyone sees recently queued
  songs
- Every change goes through an RPC with a role check; members read through RLS
- **Tests:** suggest, then queue; dismiss; withdraw; idle host device; limits
  and duplicates; roles; anonymous access to the table is blocked

### S4: Go live ✅ (2026-12-06)

**Goal:** Friends use it from their own phones through a link.

- **Error handling:** free accounts, no active device, expired tokens, 429s,
  songs unavailable in the region, reconnects
- Mobile polish; installable from the home-screen menu (PWA)
- ~~Custom SMTP~~: skipped for now. Needed only before opening beyond
  allowlisted friends (it requires a domain)
- Point Vercel production at `main` via the GitHub integration (it's currently
  deployed from the S2 branch with the CLI)
- GitHub Actions running e2e tests on PRs; weekly Supabase keep-alive
- Vercel deploy, production redirect URLs, README

## Setup checklist (you)

1. **Spotify Dashboard:**
   - Enable **Web API**
   - Add the Redirect URIs:
     - `http://127.0.0.1:8888/callback` (S0 spike)
     - `https://<project>.supabase.co/auth/v1/callback` (S1)
   - Add friends under **User Management**
2. **Supabase (before S1):** create a project and enable the **Spotify** provider
   with your Client ID and Secret.
3. **Keys:** put them in `.env.local` yourself. Never commit or paste them.

---

## Decisions (2026-12-06)

- **Name:** the app will be renamed **Turntide** ("taking turns" + "tide") before
  going public. It replaces "Jam Lobby", which clashes with Spotify's Jam feature.
  Candidates rejected because they were taken or crowded: Pass the Aux (an
  existing app), Who's on Aux, Wavelength, Unison, Syncwave, Rotune (an app),
  Earmates, Taketurns. The user confirmed in the app stores that Turntide is
  free. An unrelated motor company (Turntide Technologies) exists in a
  different industry. The rename happens in S6.
- **Open source = self-host per group (option B).** Each group deploys its own
  instance with its own Spotify app (≤5 users, as Spotify intends). We rejected
  "bring your own Spotify key" in a shared hosted app: it means custody of other
  people's secrets, a rewrite of login per app, and a Spotify policy grey area.
- **Order:** S4c security → S6 self-host kit → S5 features.

### S4c: Security hardening (OWASP Top 10:2025 review) ✅ (2026-12-06)

| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | Critical | Production Supabase allows email/password sign-up (auto-confirmed), which gets around the Spotify allowlist and may enable account pre-takeover via identity linking | Separate `jam-lobby-test` project for tests, CI and previews; email login off in production; "before user created" hook allowing Spotify only |
| 2 | Critical | No CSP, clickjacking, nosniff, Referrer or Permissions headers. The Supabase session cookie is readable by JS, so any XSS = takeover | Strict CSP + security headers, with a regression test |
| 3 | High | Suggestion name, artist and art URL are trusted from the client (spoofing, tracking-pixel IP leaks) | The server looks up track metadata from Spotify; art only from Spotify's CDN |
| 4 | Medium | Rate limits only on joining (denial of wallet) | Vercel Firewall rules + per-user limits in write RPCs |
| 5 | Medium | Actions pinned by tag; no dependency or secret scanning | Pin to commit SHAs, Dependabot, npm audit, gitleaks |
| 6 | Medium | No security event logging or alerting | Structured security logs + alerts; Supabase Security Advisor |
| 7 | Medium | Previews and CI use production secrets and database | Point them at the test project |
| 8 | Medium | Spotify tokens kept after logout | Delete on logout; "disconnect / delete my data" |
| 9 | Low | No token-key rotation procedure | Multi-key decrypt + documented rotation |
| 10 | Low | Raw error pages | Friendly error pages; fail closed |

**S4c outcome:**
- **Production auth:** email provider off (live probe returns
  `email_provider_disabled`), and the "Before User Created" hook is enabled
  (Spotify only).
- **New finding, fixed:** tables had implicit ALL grants for anon/authenticated,
  so there are now least-privilege grants. Anonymous reads of any table return 401.
- **Tests and CI:** e2e and CI run on local Supabase in Docker, and CI holds no
  secrets.
- **Accepted for now:**
  - Vercel Firewall rate-limit rules (per-user database limits are in place).
  - Previews still use production. They're protected by Vercel login.
  - The admin API (secret key only) isn't covered by the sign-up hook.

### S6: Self-host kit + rename to Turntide (in progress)
Deploy-to-Vercel button, owner-only `/setup` status page (key checks,
redirect URIs to copy, migration status, test login), `setup.sql`, docs,
open-source readiness (history secret scan, scrub personal IDs, MIT license,
`SECURITY.md`), rename to Turntide.

### S5: Features (decisions 2026-12-06)

- **Suggestions:** go straight into the rotation; the host can veto (Remove) or use Play next.
- **Rotation:** 1 song per person per round (strict alternation), ordered by
  whose song played least recently. Late joiners go to the back.
- **Host:** takes turns like everyone else (Play next lets them jump the line).
- **Chat history:** kept for 7 days, then deleted automatically.
- **Order:** S5a playing-next view → S5b live chat → S5c round-robin Up Next
  (exactly one song "locked in" to Spotify's queue at a time).

**S5a ✅ merged 2026-12-06. S5b (live chat) design:**
- `chat_messages`: members read the last 7 days (enforced by RLS); the daily
  `/api/health` cron deletes older rows.
- Sending: 500 characters, plain text, 10 per 10 s and 300 per day per user.
  A per-user lock stops parallel requests from beating the limits.
- The author or host can delete a message, which wipes its text.
- The typing indicator is a broadcast on the private lobby channel (not
  presence, which would re-run leader election). Nothing is stored.

**S5b ✅ merged 2026-12-06. S5c (round-robin) design:**
- `pending → committed → played`. `committed` means locked in to Spotify's
  queue; a unique index allows one per lobby.
- The leader's poll feeds the queue while the host is live and playing. It
  claims the song in the database first, then calls Spotify, so a song is never
  added twice. A song Spotify refuses gives its turn back and is retried after
  10 minutes.
- A locked-in song is finished when it starts playing, or when it was seen in
  Spotify's queue and is now gone (skipped or cleared).
- Turns are remembered for 12 hours. Leaving the lobby withdraws your waiting songs.

#### Previous notes
Playing-next view → live chat → round-robin "Up Next" fed to Spotify one
song at a time. Security requirements for these are in the S4c review.
