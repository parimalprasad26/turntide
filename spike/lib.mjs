// Spotify Web API client for the S0 spike. PKCE auth: only the Client ID is
// needed, never the Client Secret. Tokens live in spike/.tokens.json (0600,
// gitignored).
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { observedAt } from "./sync-math.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS_FILE = join(HERE, ".tokens.json");

export const REDIRECT_URI = "http://127.0.0.1:8888/callback";
export const SCOPES = "user-read-private user-read-playback-state user-modify-playback-state user-read-currently-playing";
const ACCOUNTS = "https://accounts.spotify.com";
const API = "https://api.spotify.com/v1";

export function clientId() {
  const id = process.env.SPOTIFY_CLIENT_ID;
  if (!id) {
    console.error("Missing SPOTIFY_CLIENT_ID. Put it in .env.local (see spike/README.md).");
    process.exit(1);
  }
  return id;
}

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function makePkce() {
  const verifier = b64url(randomBytes(64));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function authorizeUrl({ state, challenge }) {
  const u = new URL(`${ACCOUNTS}/authorize`);
  u.search = new URLSearchParams({
    client_id: clientId(),
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    state,
    code_challenge_method: "S256",
    code_challenge: challenge,
    show_dialog: "true", // always show the account screen so host/follower can be different accounts
  }).toString();
  return u.toString();
}

async function tokenRequest(params) {
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId(), ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Token request failed (${res.status}): ${data.error_description ?? data.error ?? "unknown"}`);
  return data;
}

export async function exchangeCode(code, verifier) {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, code_verifier: verifier });
}

// ---- token storage -------------------------------------------------------

function readAll() {
  return existsSync(TOKENS_FILE) ? JSON.parse(readFileSync(TOKENS_FILE, "utf8")) : {};
}

export function saveTokens(role, tok, profile) {
  const all = readAll();
  const prev = all[role] ?? {};
  all[role] = {
    ...prev,
    accessToken: tok.access_token,
    // Spotify may rotate the refresh token; always keep the newest one.
    refreshToken: tok.refresh_token ?? prev.refreshToken,
    expiresAt: Date.now() + tok.expires_in * 1000,
    ...(profile ? { profile } : {}),
  };
  writeFileSync(TOKENS_FILE, JSON.stringify(all, null, 2), { mode: 0o600 });
  chmodSync(TOKENS_FILE, 0o600);
}

export function loadRole(role) {
  const t = readAll()[role];
  if (!t) {
    console.error(`No tokens for "${role}". Run: npm run spike:login -- ${role}`);
    process.exit(1);
  }
  return t;
}

async function accessToken(role, { force = false } = {}) {
  const t = loadRole(role);
  if (!force && t.expiresAt - Date.now() > 60_000) return t.accessToken;
  const fresh = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refreshToken });
  saveTokens(role, fresh);
  return fresh.access_token;
}

// ---- API -----------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Returns { status, data, t0, t1, rttMs }. Retries once on 401 (refresh) and
// once on 429 (after Retry-After).
export async function api(role, method, path, body, _retried = false) {
  const token = await accessToken(role, { force: _retried === "401" });
  const t0 = Date.now();
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t1 = Date.now();
  if (res.status === 401 && !_retried) return api(role, method, path, body, "401");
  if (res.status === 429 && !_retried) {
    const wait = Number(res.headers.get("retry-after") ?? "1") * 1000;
    console.warn(`  ⏳ 429 rate limited on ${role}, waiting ${wait} ms`);
    await sleep(wait);
    return api(role, method, path, body, "429");
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, t0, t1, rttMs: t1 - t0 };
}

export async function getMe(role) {
  const r = await api(role, "GET", "/me");
  if (r.status !== 200) throw new Error(`GET /me failed (${r.status})`);
  return r.data;
}

// Normalized player state, or null if nothing is active.
export async function getPlayer(role) {
  const r = await api(role, "GET", "/me/player?additional_types=episode");
  if (r.status === 204 || !r.data?.item) return { state: null, rttMs: r.rttMs, status: r.status };
  if (r.status !== 200) return { state: null, rttMs: r.rttMs, status: r.status };
  const d = r.data;
  return {
    status: r.status,
    rttMs: r.rttMs,
    state: {
      trackUri: d.item.uri,
      trackName: d.item.name,
      artist: d.item.artists?.map((a) => a.name).join(", ") ?? d.item.show?.name ?? "",
      progressMs: d.progress_ms ?? 0,
      durationMs: d.item.duration_ms,
      isPlaying: d.is_playing,
      observedAt: observedAt(r.t0, r.t1),
      device: d.device ? { id: d.device.id, name: d.device.name, type: d.device.type } : null,
    },
  };
}

export async function getDevices(role) {
  const r = await api(role, "GET", "/me/player/devices");
  return r.status === 200 ? r.data.devices : [];
}

export async function play(role, { uri, positionMs, deviceId }) {
  const q = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : "";
  return api(role, "PUT", `/me/player/play${q}`, { uris: [uri], position_ms: positionMs });
}

export async function pause(role) {
  return api(role, "PUT", "/me/player/pause");
}

export async function seek(role, positionMs) {
  return api(role, "PUT", `/me/player/seek?position_ms=${positionMs}`);
}
