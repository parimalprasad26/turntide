# S0 spike: can a friend's phone follow the host?

This is throwaway test code, not the real app. It answers one question before
we build anything: can we read the host's Spotify and remote-control a friend's
**phone** Spotify to the same song and second, reliably?

It uses PKCE login, so it needs only your **Client ID**. It never uses the Client Secret.

## Setup (once)

1. Spotify Developer Dashboard → your app → **Settings**:
   - Redirect URI: add `http://127.0.0.1:8888/callback`
   - APIs used: **Web API**
   - **User Management**: add your friend's name and Spotify email
2. In the project folder, create `.env.local` (gitignored):
   ```
   SPOTIFY_CLIENT_ID=your_client_id_here
   ```
3. You need **two different Premium accounts**: yours (host) and a friend's
   (follower). One account can't play on two devices at the same time.

## Log in

```bash
npm run spike:login -- host        # you, on this laptop
npm run spike:login -- follower    # your friend
```

**If your friend is with you:** they open the URL on this laptop in a private window and log in.

**If your friend is remote:**

1. Send them the URL the script prints.
2. After they approve, their phone shows a "can't connect" page. That's expected.
3. They copy the full address from the address bar and send it to you.
4. Paste it into the terminal within about 10 minutes.

Tokens are saved to `spike/.tokens.json` (only you can read it, and it's gitignored).

## Run the scenarios

1. Your friend opens Spotify on their **phone** and plays any song for a
   second, so the phone shows up as a device.
2. You play music on your own Spotify.
3. Run each scenario for about 3–5 minutes:

```bash
npm run spike:follow -- --label normal     --minutes 5   # just let it play
npm run spike:follow -- --label skip       --minutes 3   # you skip songs a few times
npm run spike:follow -- --label seek       --minutes 3   # you drag the progress bar
npm run spike:follow -- --label pause      --minutes 3   # you pause/resume
npm run spike:follow -- --label locked     --minutes 5   # friend locks their phone screen
npm run spike:follow -- --label background --minutes 5   # friend switches to another app
```

Each run prints a live log, a summary and a verdict, and saves a CSV to `spike/results/`.
The numbers are measured from Spotify's reported positions. Also do an **ear
test**: put both phones side by side and listen.

## Go/no-go

- ✅ **Go:** at least 90% of samples within 1.5 s, **and** the phone keeps
  following when locked or backgrounded.
- ❌ **No-go:** we rethink the follower design before S1.

Send me the summaries (and the CSVs if something looks odd) and I'll analyse them.
