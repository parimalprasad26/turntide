"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { errorMessage } from "@/lib/errors";
import { securityEvent } from "@/lib/security-log";
import type { ChatRow } from "@/lib/chat";
import { addToQueue, getAccessTokenForUser, lookupTrack, SpotifyNotConnectedError } from "@/lib/spotify-server";

export interface ActionState {
  error?: string | null;
  inviteCode?: string;
  ok?: boolean;
}

type RpcResult = { ok?: boolean; error?: string; lobby_id?: string; invite_code?: string; message?: ChatRow };

async function rpc(fn: string, args: Record<string, unknown>): Promise<RpcResult> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc(fn, args);
  if (error) {
    console.error(`rpc ${fn} failed`, error.message);
    return { error: "unknown" };
  }
  const result = (data ?? {}) as RpcResult;
  // Refusals are expected occasionally, but a stream of them is an attack signal.
  if (result.error === "forbidden" || result.error === "not_a_member") securityEvent("forbidden", { rpc: fn });
  if (["rate_limited", "slow_down", "chat_slow_down", "chat_daily_limit"].includes(result.error ?? "")) securityEvent("rate_limited", { rpc: fn });
  return result;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v: FormDataEntryValue | null) => (typeof v === "string" && UUID_RE.test(v) ? v : null);

export async function createLobbyAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const name = String(formData.get("name") ?? "").trim();
  const result = await rpc("create_lobby", { lobby_name: name });
  if (result.error || !result.lobby_id) return { error: errorMessage(result.error ?? "unknown") };
  redirect(`/lobby/${result.lobby_id}`);
}

export async function joinLobbyAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  // Accept a bare code or a pasted invite link.
  const raw = String(formData.get("code") ?? "").trim();
  const code = raw.split("/join/").pop()!.split(/[?#]/)[0].trim().toLowerCase();
  if (!/^[a-z0-9]{4,32}$/.test(code)) return { error: errorMessage("not_found") };
  const result = await rpc("join_lobby", { code });
  if (result.error || !result.lobby_id) return { error: errorMessage(result.error ?? "unknown") };
  redirect(`/lobby/${result.lobby_id}`);
}

export async function leaveLobbyAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const lobbyId = uuid(formData.get("lobbyId"));
  if (!lobbyId) return { error: errorMessage("unknown") };
  const result = await rpc("leave_lobby", { target_lobby_id: lobbyId });
  if (result.error) return { error: errorMessage(result.error) };
  redirect("/?notice=left");
}

export async function deleteLobbyAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const lobbyId = uuid(formData.get("lobbyId"));
  if (!lobbyId) return { error: errorMessage("unknown") };
  const result = await rpc("delete_lobby", { target_lobby_id: lobbyId });
  if (result.error) return { error: errorMessage(result.error) };
  return { ok: true }; // the client broadcasts "deleted" to others, then navigates home
}

export async function removeMemberAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const lobbyId = uuid(formData.get("lobbyId"));
  const userId = uuid(formData.get("userId"));
  if (!lobbyId || !userId) return { error: errorMessage("unknown") };
  const result = await rpc("remove_member", { target_lobby_id: lobbyId, target_user_id: userId });
  if (result.error) return { error: errorMessage(result.error) };
  return { ok: true };
}

export async function setLiveAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const lobbyId = uuid(formData.get("lobbyId"));
  const live = formData.get("live") === "true";
  if (!lobbyId) return { error: errorMessage("unknown") };
  const result = await rpc("set_lobby_live", { target_lobby_id: lobbyId, live });
  if (result.error) return { error: errorMessage(result.error) };
  return { ok: true };
}

export async function resetInviteCodeAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const lobbyId = uuid(formData.get("lobbyId"));
  if (!lobbyId) return { error: errorMessage("unknown") };
  const result = await rpc("reset_invite_code", { target_lobby_id: lobbyId });
  if (result.error || !result.invite_code) return { error: errorMessage(result.error ?? "unknown") };
  return { ok: true, inviteCode: result.invite_code };
}

// ---------------------------------------------------------------------------
// Song suggestions
// ---------------------------------------------------------------------------

// Only the Spotify URI comes from the browser. Name, artists and album art are
// looked up server-side from Spotify with the suggester's own token, so a
// suggestion can't be mislabelled or carry an attacker-chosen image URL.
export async function suggestSongAction(lobbyId: string, trackUri: string): Promise<ActionState> {
  if (!UUID_RE.test(lobbyId)) return { error: errorMessage("unknown") };
  if (!/^spotify:(track|episode):[A-Za-z0-9]{1,64}$/.test(trackUri ?? "")) return { error: errorMessage("invalid_track") };
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (!userId) return { error: errorMessage("not_authenticated") };

  let track;
  try {
    const { accessToken } = await getAccessTokenForUser(userId);
    track = await lookupTrack(accessToken, trackUri);
  } catch (e) {
    if (e instanceof SpotifyNotConnectedError) return { error: errorMessage("spotify_not_connected") };
    throw e;
  }
  if (!track) return { error: errorMessage("invalid_track") };

  // Server-only RPC (service role) with the verified user id: users can't call it directly.
  const { data, error } = await createAdminClient().rpc("suggest_song_for", {
    p_user: userId,
    target_lobby_id: lobbyId,
    uri: track.uri,
    name: track.name,
    artist_names: track.artists,
    art_url: track.albumArtUrl,
    duration: track.durationMs,
  });
  if (error) {
    console.error("suggest_song_for failed", error.message);
    return { error: errorMessage("unknown") };
  }
  const result = (data ?? {}) as RpcResult;
  if (result.error === "forbidden") securityEvent("forbidden", { rpc: "suggest_song_for" });
  if (result.error === "slow_down") securityEvent("rate_limited", { rpc: "suggest_song_for" });
  if (result.error) return { error: errorMessage(result.error) };
  return { ok: true };
}

export async function withdrawSuggestionAction(suggestionId: string): Promise<ActionState> {
  if (!UUID_RE.test(suggestionId)) return { error: errorMessage("unknown") };
  const result = await rpc("withdraw_suggestion", { suggestion_id: suggestionId });
  if (result.error) return { error: errorMessage(result.error) };
  return { ok: true };
}

export async function dismissSuggestionAction(suggestionId: string): Promise<ActionState> {
  if (!UUID_RE.test(suggestionId)) return { error: errorMessage("unknown") };
  const result = await rpc("decide_suggestion", { suggestion_id: suggestionId, decision: "dismissed" });
  if (result.error) return { error: errorMessage(result.error) };
  return { ok: true };
}

// Host only: put the song in the HOST's Spotify queue, then mark it queued.
export async function queueSuggestionAction(suggestionId: string): Promise<ActionState> {
  if (!UUID_RE.test(suggestionId)) return { error: errorMessage("unknown") };
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (!userId) return { error: errorMessage("not_authenticated") };

  // RLS limits this to lobbies the caller is in; then require host.
  const { data: s } = await supabase
    .from("song_suggestions")
    .select("id, track_uri, status, lobbies(host_id)")
    .eq("id", suggestionId)
    .maybeSingle();
  const hostId = (s?.lobbies as unknown as { host_id: string } | null)?.host_id;
  if (!s || hostId !== userId) {
    securityEvent("forbidden", { action: "queue_suggestion" });
    return { error: errorMessage("forbidden") };
  }
  if (s.status !== "pending") return { error: errorMessage("already_decided") };

  try {
    const { accessToken } = await getAccessTokenForUser(userId);
    const queued = await addToQueue(accessToken, s.track_uri);
    if (queued !== "ok") return { error: errorMessage(queued === "rate_limited" ? "spotify_rate_limited" : queued) };
  } catch (e) {
    if (e instanceof SpotifyNotConnectedError) return { error: errorMessage("spotify_not_connected") };
    throw e;
  }
  const result = await rpc("decide_suggestion", { suggestion_id: suggestionId, decision: "queued" });
  if (result.error) return { error: errorMessage(result.error) };
  // Make "Playing next" pick the new song up on the very next poll.
  if (result.lobby_id) {
    await createAdminClient().from("host_state").update({ up_next_fetched_at: null }).eq("lobby_id", result.lobby_id);
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Chat (membership, length and rate limits are enforced by the RPCs)
// ---------------------------------------------------------------------------

export async function sendChatMessageAction(lobbyId: string, text: string): Promise<{ error?: string | null; message?: ChatRow }> {
  if (!UUID_RE.test(lobbyId)) return { error: errorMessage("unknown") };
  if (typeof text !== "string" || text.length > 2000) return { error: errorMessage("invalid_message") };
  const result = await rpc("send_chat_message", { target_lobby_id: lobbyId, message: text });
  if (result.error || !result.message) return { error: errorMessage(result.error ?? "unknown") };
  return { message: result.message };
}

export async function deleteChatMessageAction(messageId: string): Promise<ActionState> {
  if (!UUID_RE.test(messageId)) return { error: errorMessage("unknown") };
  const result = await rpc("delete_chat_message", { message_id: messageId });
  if (result.error) return { error: errorMessage(result.error) };
  return { ok: true };
}

// Delete my account: removes the login, profile, Spotify tokens, memberships,
// suggestions, chat messages and any lobbies you host (database cascades), everywhere.
export async function deleteAccountAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  if (formData.get("confirm") !== "DELETE") return { error: "Type DELETE to confirm." };
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (!userId) return { error: errorMessage("not_authenticated") };
  const { error } = await createAdminClient().auth.admin.deleteUser(userId);
  if (error) {
    console.error("delete account failed", error.message);
    return { error: errorMessage("unknown") };
  }
  securityEvent("account_deleted", {});
  await supabase.auth.signOut({ scope: "global" });
  redirect("/?notice=account_deleted");
}
