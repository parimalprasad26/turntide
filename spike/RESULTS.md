# S0 spike results: ✅ GO

**Date:** 2026-12-05 (one session, about 15 minutes of active playback)

| Role | Account | Device |
|---|---|---|
| Host | Host account (Premium) | Own Spotify |
| Follower | Friend (Premium) | **Samsung SM-A566E (Android) phone**, remote, controlled over the Web API |

## Question

Can we read the host's Spotify and remote-control a friend's **phone** Spotify to
the same song and position, reliably, within ~1.5 s, even when the phone is
locked or Spotify is in the background?

## Answer: yes

"Steady" means drift readings not taken in the tick right after a command
(those readings are still settling, so they aren't counted).

| Scenario | Steady samples | Median drift | p90 | Within 1.5 s | Self-pauses | API errors | Ear test |
|---|---|---|---|---|---|---|---|
| normal (plus many skips and pauses) | 9 | 0.18 s | 0.91 s | 100% | 1 | 0 | "in sync" |
| **locked screen** | 50 | 0.26 s | 1.43 s | 98% | 0 | 0 | followed skip and pause |
| **background app** | 28 | 0.19 s | 0.30 s | 100% | 0 | 0 | followed skip and pause |

**Go/no-go:**
- ✅ At least 90% of steady samples within 1.5 s
- ✅ The phone keeps following when locked
- ✅ The phone keeps following when Spotify is in the background

## What worked

- Steady-state sync is tight: **about 0.2–0.3 s**, which can't be heard.
- A locked or backgrounded Android phone still accepts play, pause, seek and track commands.
- No API errors and no rate limiting with 2 accounts polling every 3 s.
- `play` with a `device_id` **wakes an inactive phone** (from the device list).

## Problems found, and the fixes for the S2 follower engine

| # | Problem | Evidence | Fix |
|---|---|---|---|
| 1 | Cold start / resume is slow | Woke the phone and resumed after pause: landed **8–10 s behind** | On resume of the same track, send `seek` then a **plain resume** (`PUT /me/player/play` with no `uris`), so the track isn't reloaded. Re-send the song only when the track changes. |
| 2 | Readings right after a command are stale | +22.6 s / −34.8 s right after commands; the overshoot then caused a second seek | Skip drift measurement and seeks for 1 tick (~2–3 s) after any command. Track or play-state changes still act immediately. |
| 3 | Lead tuning is unstable | Lead swung 0 ↔ 3000 ms | Tune the lead only from steady samples after a **seek** on the same track. Ignore wakes and track switches. Clamp to 0–2000 ms. |
| 4 | Track switches land 0.7–1.4 s off and stay there | After skips: −0.74, −1.41 s, below the 1.5 s threshold | After a track switch, do one follow-up correction with a **0.5 s** threshold. Steady-state threshold stays 1.5 s. |
| 5 | Skip takes 3–6 s to reach the friend | Bounded by the 3 s poll interval + command latency | The leader polls every **1.5 s** while playing (still one poller per lobby). |
| 6 | One unexplained phone self-pause | 7:04:19, phone on screen, friend didn't touch it | The engine already recovers automatically (re-plays within one tick). Add a "self-pause" counter to telemetry and watch it in S2. |

## Caveats

- One phone model (Samsung, Android), one session, one network. iPhone isn't
  tested yet; test it with a friend's iPhone in S2.
- Drift is measured from Spotify's *reported* positions. The ear tests agreed
  with the numbers, but reported position isn't ground truth.

Raw CSVs are kept locally in `spike/results/` (gitignored).
