"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/browser";
import { applyHistory, CHAT_HISTORY_LIMIT, CHAT_MAX_LENGTH, mergeMessages, type ChatRow } from "@/lib/chat";
import { deleteChatMessageAction, sendChatMessageAction } from "../../actions";
import { Alert, buttonClass, Card, inputClass, secondaryButtonClass } from "../../ui";

interface Props {
  lobbyId: string;
  isHost: boolean;
  meId: string;
  /** user id → display name, for current members */
  names: Map<string, string>;
  typingNames: string[];
  onTyping: (typing: boolean) => void;
}

const COLUMNS = "id, user_id, body, created_at, hidden_at";
const FAILED = "Couldn't reach the server. Try again.";

function formatTime(iso: string) {
  const date = new Date(iso);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

function typingText(names: string[]) {
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return "Several people are typing…";
}

export function ChatPanel({ lobbyId, isHost, meId, names, typingNames, onTyping }: Props) {
  // null until the history has loaded
  const [messages, setMessages] = useState<ChatRow[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unseen, setUnseen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const lastIdRef = useRef<string | null>(null);

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    // RLS only returns this lobby's last 7 days, and only to members.
    const load = async () => {
      const { data, error: loadError } = await supabase
        .from("chat_messages")
        .select(COLUMNS)
        .eq("lobby_id", lobbyId)
        .order("created_at", { ascending: false })
        .limit(CHAT_HISTORY_LIMIT);
      if (cancelled) return;
      setLoadFailed(Boolean(loadError));
      if (data) setMessages((prev) => applyHistory(prev ?? [], data as ChatRow[]));
    };
    const receive = (payload: { new: unknown }) => setMessages((prev) => mergeMessages(prev ?? [], [payload.new as ChatRow]));
    // Phones drop the connection in the background: catch up on return.
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };

    (async () => {
      void load();
      await supabase.realtime.setAuth();
      if (cancelled) return;
      const filter = { schema: "public", table: "chat_messages", filter: `lobby_id=eq.${lobbyId}` };
      channel = supabase
        .channel(`chat:${lobbyId}`)
        .on("postgres_changes", { event: "INSERT", ...filter }, receive)
        .on("postgres_changes", { event: "UPDATE", ...filter }, receive)
        // The table subscription becomes active slightly after the channel
        // joins; reload then, so nothing sent in between is missed.
        .on("system", {}, (payload: { extension?: string; status?: string }) => {
          if (payload.extension === "postgres_changes" && payload.status === "ok") void load();
        })
        .subscribe();
    })();
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      if (channel) supabase.removeChannel(channel);
    };
  }, [lobbyId]);

  const scrollToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setUnseen(false);
  };

  // Follow new messages, unless the reader has scrolled up.
  useLayoutEffect(() => {
    const last = messages?.at(-1);
    if (!last || last.id === lastIdRef.current) return;
    lastIdRef.current = last.id;
    const el = listRef.current;
    if (el && (atBottomRef.current || last.user_id === meId)) {
      el.scrollTop = el.scrollHeight;
      atBottomRef.current = true;
    } else {
      setUnseen(true);
    }
  }, [messages, meId]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setError(null);
    setDraft("");
    onTyping(false);
    const result = await sendChatMessageAction(lobbyId, text).catch(() => ({ error: FAILED, message: undefined }));
    setSending(false);
    if (result.message) {
      const sent = result.message;
      setMessages((prev) => mergeMessages(prev ?? [], [sent]));
    } else {
      setError(result.error ?? FAILED);
      setDraft((current) => current || text); // give the text back
    }
  }

  async function remove(id: string) {
    setError(null);
    const result = await deleteChatMessageAction(id).catch(() => ({ error: FAILED }));
    if (result.error) setError(result.error);
    else {
      setMessages((prev) =>
        (prev ?? []).map((m) => (m.id === id ? { ...m, body: "", hidden_at: m.hidden_at ?? new Date().toISOString() } : m)),
      );
    }
  }

  return (
    <Card className="flex flex-col gap-3">
      <h2 className="font-semibold">Chat</h2>

      <div className="relative">
        <div
          ref={listRef}
          role="log"
          aria-label="Chat messages"
          tabIndex={0}
          data-testid="chat-log"
          className="flex h-72 flex-col gap-2 overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-3"
          onScroll={(e) => {
            const el = e.currentTarget;
            atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            if (atBottomRef.current) setUnseen(false);
          }}
        >
          {messages === null && <p className="m-auto text-sm text-muted">{loadFailed ? "Couldn't load the chat." : "Loading chat…"}</p>}
          {messages?.length === 0 && (
            <p className="m-auto text-sm text-muted" data-testid="chat-empty">
              No messages yet. Say hi!
            </p>
          )}
          {messages?.map((m) => {
            const mine = m.user_id === meId;
            const name = names.get(m.user_id) ?? "Former member";
            return (
              <div
                key={m.id}
                data-testid="chat-message"
                className={`flex max-w-[85%] shrink-0 flex-col overflow-hidden rounded-lg px-3 py-2 ${mine ? "self-end bg-accent/15" : "self-start bg-card"}`}
              >
                <div className="flex items-center gap-2 text-xs text-muted">
                  <bdi className="truncate font-medium">{mine ? "You" : name}</bdi>
                  <time dateTime={m.created_at} className="shrink-0">
                    {formatTime(m.created_at)}
                  </time>
                  {!m.hidden_at && (mine || isHost) && (
                    <button
                      type="button"
                      className="-my-1 ml-auto shrink-0 px-1 py-1 hover:text-foreground"
                      aria-label={mine ? "Delete your message" : `Delete message from ${name}`}
                      onClick={() => remove(m.id)}
                    >
                      ✕
                    </button>
                  )}
                </div>
                {m.hidden_at ? (
                  <p className="text-sm text-muted italic">Message deleted</p>
                ) : (
                  // Plain text only: React escapes it, and links aren't clickable.
                  <p dir="auto" className="text-sm wrap-anywhere">
                    {m.body}
                  </p>
                )}
              </div>
            );
          })}
        </div>
        {unseen && (
          <button
            type="button"
            className={`${secondaryButtonClass} absolute bottom-3 left-1/2 -translate-x-1/2 bg-card`}
            onClick={scrollToBottom}
          >
            New messages ↓
          </button>
        )}
      </div>

      <p className="h-4 truncate text-xs text-muted" data-testid="typing">
        {typingText(typingNames)}
      </p>

      <form onSubmit={send} className="flex gap-2">
        <input
          aria-label="Message"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            onTyping(e.target.value.trim() !== "");
          }}
          placeholder="Message the lobby"
          maxLength={CHAT_MAX_LENGTH}
          autoComplete="off"
          enterKeyHint="send"
          className={inputClass}
        />
        {/* Disabled until the chat has loaded, which also means hydrated. */}
        <button className={buttonClass} disabled={sending || messages === null || !draft.trim()}>
          Send
        </button>
      </form>
      {error && <Alert>{error}</Alert>}
      <p className="text-xs text-muted">Messages are deleted after 7 days.</p>
    </Card>
  );
}
