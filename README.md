# Turntide 🌊🎧

**Listen to Spotify together, in sync, with your friends.**

You play music in your normal Spotify app and press **Go Live**. Friends in your
private room tap **Listen along**, and their own Spotify (usually on their phone)
plays the same song at the same second. It follows your skips, pauses and seeks.
Everyone adds songs to a fair rotation (one each per round), and can chat in the room.

Turntide is **open source and self-hosted**: each group runs its own copy on free
tiers (Vercel + Supabase + a Spotify developer app). Nobody else holds your keys
or your listening data.

> Turntide uses the Spotify Web API but isn't affiliated with or endorsed by
> Spotify. Spotify is a trademark of Spotify AB.

## How it works

```
Host's Spotify ◀── one "leader" browser asks the server ~every 1.5 s
                    (the server reads the host's Spotify, cached per room)
                          │
Supabase host_state row ──┴── pushed to every member over Realtime
                          │
Each friend's browser ──▶ controls THEIR OWN Spotify app via the Web API
```

- **Sync is about 0.2–0.3 s** on real phones, including with the screen locked or
  Spotify in the background. See [`spike/RESULTS.md`](spike/RESULTS.md).
- **Audio never goes through Turntide.** Everyone plays on their own Spotify,
  so everyone needs **Spotify Premium**.
- **Nothing runs while nobody is in a room.**

### Limits (Spotify's, not ours)

A Spotify app in **Development Mode** allows about **5 users**, added by email
under **User Management**. That's why Turntide is one deployment per group of
friends: each host runs their own.

## Self-host your own (about 15 minutes, $0)

You need a GitHub account, a [Vercel](https://vercel.com) account, a
[Supabase](https://supabase.com) account, and Spotify Premium.

### 1. Create a Spotify app
1. Go to [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) and click **Create app**.
2. Tick **Web API** and agree to the terms. You'll add the Redirect URI in step 4.
3. Under **User Management**, add yourself and your friends (their Spotify account emails).

### 2. Create a Supabase project
1. Create a new project (the free tier works).
2. Open **SQL Editor**, paste all of [`supabase/setup.sql`](supabase/setup.sql), and click **Run**.
3. In **Authentication → Sign In / Providers**:
   - **Spotify:** enable it, and paste your Spotify Client ID and Secret.
   - **Email:** turn it **off**, so Spotify is the only way in.
4. Go to **Authentication → Hooks → Before User Created**, choose **Postgres function**, and pick `public.hook_before_user_created`.

### 3. Deploy

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fparimalprasad26%2Fturntide&project-name=turntide&repository-name=turntide&env=NEXT_PUBLIC_SUPABASE_URL,NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,SUPABASE_SECRET_KEY,SPOTIFY_CLIENT_ID,SPOTIFY_CLIENT_SECRET,TOKEN_ENC_KEY&envDescription=Supabase%20keys%2C%20Spotify%20app%20credentials%2C%20and%20a%20token%20encryption%20key%20(openssl%20rand%20-base64%2032)&envLink=https%3A%2F%2Fgithub.com%2Fparimalprasad26%2Fturntide%2Fblob%2Fmain%2F.env.example)

Vercel asks for these values (where to find each one is in [`.env.example`](.env.example)):

| Variable | Where to find it |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase → Project Settings → Data API |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Supabase → Project Settings → API Keys |
| `SUPABASE_SECRET_KEY` | Supabase → Project Settings → API Keys → Secret keys |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | Spotify dashboard → your app → Settings |
| `TOKEN_ENC_KEY` | Run `openssl rand -base64 32` |

### 4. Finish on `/setup`
Open **`https://<your-deployment>/setup`**. It checks every key live, without ever
showing the values, and gives you the exact values to paste:
- the **Redirect URI** for your Spotify app;
- the **Site URL** and **Redirect URLs** for Supabase.

Then click **test the Spotify login**. The first account to log in becomes the
deployment's owner. Create a room and send your friends the invite link. 🎉

## Develop locally

```bash
npm install
cp .env.example .env.local      # fill in your values
npm run dev                     # http://127.0.0.1:3000 (use 127.0.0.1, not localhost)
```

## Tests

Tests run against a **local Supabase in Docker**, never a real project.

```bash
supabase start                  # Docker must be running
npx vitest run                  # unit tests: sync engine, crypto, CSP…
npx playwright test             # end-to-end on Chrome + iPhone Safari
```

The end-to-end tests use a fake Spotify and a test-only login. Both refuse to
run unless the database is local. CI (`.github/workflows/ci.yml`) runs
everything on every PR and needs no secrets.

## Security

- **Spotify refresh tokens** are encrypted with AES-256-GCM, are server-only, and
  are deleted on logout. Key rotation is supported via `TOKEN_ENC_KEY_PREVIOUS`.
- **The database** has row-level security on every table and least-privilege
  grants. Every write goes through a function that checks the caller's role.
- **The browser** gets a strict nonce-based Content-Security-Policy, plus
  clickjacking and other hardening headers.
- **Sign-up** is Spotify-only (email off, plus a database hook). Invite codes are
  random and rate-limited.
- **Chat** is plain text, members-only and rate-limited. Messages are deleted after 7 days.
- **Your data:** "Delete my account" removes everything you've stored.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Project layout

| Path | What |
|---|---|
| `src/app/lobby/[id]/` | Room page: jam panel, device picker, song rotation, chat, members |
| `src/app/api/lobby/[id]/host-state` | Reads the host's Spotify (membership-checked, cached) |
| `src/app/setup/` | Self-host checklist |
| `src/lib/rotation*.ts` | Fair song order, and feeding the host's Spotify queue one song at a time |
| `src/lib/sync/` | Sync math, follower engine, browser Spotify client |
| `supabase/migrations/` | Schema, row-level security and functions (`setup.sql` is generated from these) |
| `spike/` | The original phone-sync experiment and its measurements |

## License

[MIT](LICENSE)
