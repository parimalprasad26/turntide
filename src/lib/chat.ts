// Chat message shape and list merging (shared by the panel and its tests).

export const CHAT_MAX_LENGTH = 500;
export const CHAT_HISTORY_LIMIT = 100;

// A chat_messages row, as sent by the Data API, Realtime and send_chat_message.
export interface ChatRow {
  id: string;
  user_id: string;
  body: string;
  created_at: string;
  hidden_at: string | null;
}

const time = (m: ChatRow) => Date.parse(m.created_at);

// Adds or updates messages: no duplicates, oldest first, newest 100 kept.
// Deleted always wins, so a late copy can't bring a deleted message back.
export function mergeMessages(current: ChatRow[], incoming: ChatRow[]): ChatRow[] {
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) {
    if (!byId.get(m.id)?.hidden_at) byId.set(m.id, m);
  }
  return [...byId.values()]
    .sort((a, b) => time(a) - time(b) || a.id.localeCompare(b.id))
    .slice(-CHAT_HISTORY_LIMIT);
}

// Replaces the list with freshly loaded history, keeping messages that arrived
// over Realtime while it was loading (newer than anything in the history).
export function applyHistory(current: ChatRow[], history: ChatRow[]): ChatRow[] {
  const ids = new Set(history.map((m) => m.id));
  const newest = Math.max(0, ...history.map(time));
  return mergeMessages(
    current.filter((m) => ids.has(m.id) || time(m) >= newest),
    history,
  );
}
