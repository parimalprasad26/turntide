// User-facing messages for error codes from RPCs and the auth callback.
const MESSAGES: Record<string, string> = {
  not_authenticated: "Please log in with Spotify first.",
  invalid_name: "Lobby name must be 1–60 characters.",
  too_many_lobbies: "You can host up to 3 lobbies. Delete one first.",
  not_found: "No lobby found with that invite code. Check it with the host.",
  rate_limited: "Too many wrong codes. Wait 15 minutes and try again.",
  removed: "The host removed you from this lobby.",
  lobby_full: "This lobby is full.",
  host_cannot_leave: "You're the host. Delete the lobby instead.",
  forbidden: "Only the host can do that.",
  cannot_remove_self: "You can't remove yourself.",
  spotify_denied: "Spotify login was cancelled.",
  too_many_suggestions: "You have 5 suggestions waiting. Wait for the host to decide on some first.",
  already_suggested: "Someone already suggested that song.",
  slow_down: "You're suggesting songs very fast. Wait a minute and try again.",
  not_a_member: "You're not in this lobby any more.",
  invalid_message: "Messages must be 1–500 characters.",
  message_not_found: "That message is already gone.",
  chat_slow_down: "You're sending messages very fast. Wait a few seconds and try again.",
  chat_daily_limit: "You've reached today's message limit (300). Try again later.",
  invalid_track: "That song can't be suggested.",
  already_decided: "The host already decided on that one.",
  no_active_device: "Your Spotify isn't playing on any device. Start playing something, then add it to the queue.",
  premium_required: "Spotify Premium is required for that.",
  spotify_rate_limited: "Spotify is busy. Try again in a few seconds.",
  spotify_not_connected: "Your Spotify needs reconnecting. Log out and log in again.",
  verify_email:
    "First time here? We've emailed a confirmation link to your Spotify account's email. Click it, then log in again.",
  email_rate_limited: "Please wait a minute before trying to log in again.",
  signup_disabled: "New accounts are switched off right now. Ask the host to enable sign-ups in Supabase.",
  missing_code: "Login didn't complete. Please try again.",
  session_failed: "Login didn't complete. Please try again.",
  spotify_tokens_missing: "Spotify didn't grant playback access. Please log in again.",
  not_allowlisted:
    "Your Spotify account isn't on this app's allowlist yet. Ask the host to add your Spotify email under User Management in the Spotify dashboard.",
  token_store_failed: "Couldn't finish login. Please try again.",
  login_failed: "Couldn't start Spotify login. Please try again.",
};

export function errorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  return MESSAGES[code] ?? "Something went wrong. Please try again.";
}
