"use client";

import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/browser";
import { publicEnv } from "@/lib/env";
import {
  deleteLobbyAction,
  leaveLobbyAction,
  removeMemberAction,
  resetInviteCodeAction,
  type ActionState,
} from "../../actions";
import { Alert, Card, dangerButtonClass, secondaryButtonClass } from "../../ui";
import { ChatPanel } from "./chat-panel";
import { JamPanel } from "./jam-panel";
import { SuggestionsPanel, type Suggestion } from "./suggestions-panel";

export interface Member {
  userId: string;
  role: "host" | "member";
  displayName: string;
  avatarUrl: string | null;
  product: string | null;
}

interface Props {
  lobbyId: string;
  name: string;
  inviteCode: string;
  isHost: boolean;
  isLive: boolean;
  me: { id: string; displayName: string; product: string | null };
  members: Member[];
  rotation: Suggestion[];
  lockedIn: Suggestion | null;
}

// Broadcast events between members of the lobby channel.
type LobbyEvent = { type: "kicked"; userId: string } | { type: "refresh" } | { type: "deleted" };

// Typing indicator: re-sent at most every 2 s while typing, expires after 4 s.
const TYPING_RESEND_MS = 2_000;
const TYPING_EXPIRES_MS = 4_000;

// Leader = the member who has been online longest (ties broken by id). Only
// the leader polls the host's playback; when they leave, the next one takes over.
function electLeader(state: Record<string, Array<{ onlineAt?: number }>>): string | null {
  const entries = Object.entries(state).map(([id, metas]) => ({ id, at: metas[0]?.onlineAt ?? Infinity }));
  entries.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  return entries[0]?.id ?? null;
}

export function LobbyRoom({ lobbyId, name, inviteCode, isHost, isLive, me, members, rotation, lockedIn }: Props) {
  const router = useRouter();
  const [online, setOnline] = useState<Set<string>>(new Set());
  const [leaderId, setLeaderId] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [everConnected, setEverConnected] = useState(false);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const [typing, setTyping] = useState<string[]>([]); // user ids
  const typingSentAtRef = useRef(0);
  const names = useMemo(() => new Map(members.map((m) => [m.userId, m.displayName])), [members]);
  const knownIds = useMemo(() => new Set(members.map((m) => m.userId)), [members]);
  const knownIdsRef = useRef(knownIds);
  useEffect(() => {
    knownIdsRef.current = knownIds;
  }, [knownIds]);

  const broadcast = (event: LobbyEvent) => channelRef.current?.send({ type: "broadcast", event: "lobby", payload: event });

  const sendTyping = (isTyping: boolean) => {
    const now = Date.now();
    if (!connected || (isTyping ? now - typingSentAtRef.current < TYPING_RESEND_MS : typingSentAtRef.current === 0)) return;
    typingSentAtRef.current = isTyping ? now : 0;
    void channelRef.current?.send({ type: "broadcast", event: "typing", payload: { userId: me.id, typing: isTyping } });
  };

  useEffect(() => {
    const supabase = createClient();
    let channel: RealtimeChannel | null = null;
    let cancelled = false;
    const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const stopTyping = (userId: string) => {
      clearTimeout(typingTimers.get(userId));
      typingTimers.delete(userId);
      setTyping((prev) => prev.filter((id) => id !== userId));
    };

    (async () => {
      // Private channels authorise with the user's JWT against the realtime.messages RLS policies.
      await supabase.realtime.setAuth();
      if (cancelled) return;
      channel = supabase.channel(`lobby:${lobbyId}`, { config: { private: true, presence: { key: me.id } } });
      channelRef.current = channel;

      channel
        .on("presence", { event: "sync" }, () => {
          const state = channel!.presenceState<{ onlineAt?: number }>();
          const ids = new Set(Object.keys(state));
          setOnline(ids);
          setLeaderId(electLeader(state));
          // Someone new is here that our member list doesn't know about yet.
          if ([...ids].some((id) => !knownIdsRef.current.has(id))) router.refresh();
        })
        .on("broadcast", { event: "lobby" }, ({ payload }) => {
          const event = payload as LobbyEvent;
          if (event.type === "kicked" && event.userId === me.id) router.replace("/?notice=removed");
          else if (event.type === "deleted") router.replace("/?notice=deleted");
          else router.refresh();
        })
        .on("broadcast", { event: "typing" }, ({ payload }) => {
          const { userId, typing: isTyping } = payload as { userId: string; typing: boolean };
          if (userId === me.id || !knownIdsRef.current.has(userId)) return;
          if (!isTyping) return stopTyping(userId);
          clearTimeout(typingTimers.get(userId));
          typingTimers.set(userId, setTimeout(() => stopTyping(userId), TYPING_EXPIRES_MS));
          setTyping((prev) => (prev.includes(userId) ? prev : [...prev, userId]));
        })
        .subscribe(async (status) => {
          setConnected(status === "SUBSCRIBED");
          if (status === "SUBSCRIBED") setEverConnected(true);
          if (status === "SUBSCRIBED") await channel!.track({ name: me.displayName, onlineAt: Date.now() });
        });
    })();

    return () => {
      cancelled = true;
      typingTimers.forEach((t) => clearTimeout(t));
      if (channel) supabase.removeChannel(channel);
      channelRef.current = null;
    };
  }, [lobbyId, me.id, me.displayName, router]);

  const host = members.find((m) => m.role === "host");

  return (
    <div className="flex flex-col gap-6 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight" data-testid="lobby-name">
            {name}
          </h1>
          <p className="text-sm text-muted">
            Hosted by {host?.displayName ?? "someone"}
            {isHost && " (you)"}
          </p>
        </div>
        <span className={`text-xs ${connected ? "text-accent" : "text-muted"}`} data-testid="connection">
          {connected ? "● Connected" : everConnected ? "○ Reconnecting…" : "○ Connecting…"}
        </span>
      </div>

      <JamPanel
        lobbyId={lobbyId}
        isHost={isHost}
        hostName={host?.displayName ?? "The host"}
        isLive={isLive}
        isLeader={leaderId === me.id}
        myProduct={me.product}
        onLiveChanged={() => broadcast({ type: "refresh" })}
      />

      <SuggestionsPanel lobbyId={lobbyId} isHost={isHost} meId={me.id} rotation={rotation} lockedIn={lockedIn} />

      <ChatPanel
        lobbyId={lobbyId}
        isHost={isHost}
        meId={me.id}
        names={names}
        typingNames={typing.flatMap((id) => names.get(id) ?? [])}
        onTyping={sendTyping}
      />

      <InviteCard lobbyId={lobbyId} inviteCode={inviteCode} isHost={isHost} onReset={() => broadcast({ type: "refresh" })} />

      <Card>
        <h2 className="mb-3 font-semibold">
          In this lobby <span className="text-muted">({members.length})</span>
        </h2>
        <ul className="flex flex-col divide-y divide-border" data-testid="member-list">
          {members.map((m) => (
            <MemberRow
              key={m.userId}
              lobbyId={lobbyId}
              member={m}
              isOnline={online.has(m.userId)}
              isMe={m.userId === me.id}
              canRemove={isHost && m.userId !== me.id}
              onRemoved={() => broadcast({ type: "kicked", userId: m.userId })}
            />
          ))}
        </ul>
      </Card>

      {isHost ? (
        <DeleteLobby lobbyId={lobbyId} onDeleted={() => broadcast({ type: "deleted" })} />
      ) : (
        <LeaveLobby lobbyId={lobbyId} />
      )}
    </div>
  );
}

function InviteCard({
  lobbyId,
  inviteCode,
  isHost,
  onReset,
}: {
  lobbyId: string;
  inviteCode: string;
  isHost: boolean;
  onReset: () => void;
}) {
  const [state, action, pending] = useActionState(async (prev: ActionState, fd: FormData) => {
    const result = await resetInviteCodeAction(prev, fd);
    if (result.ok) onReset();
    return result;
  }, {} as ActionState);
  const code = state.inviteCode ?? inviteCode;
  const [copied, setCopied] = useState(false);
  const link = `${publicEnv.siteUrl()}/join/${code}`;

  return (
    <Card className="flex flex-col gap-3">
      <h2 className="font-semibold">Invite friends</h2>
      <div className="flex gap-2">
        <code className="flex-1 truncate rounded-lg border border-border bg-background px-3 py-2.5 text-sm" data-testid="invite-link">
          {link}
        </code>
        <button
          type="button"
          className={secondaryButtonClass}
          onClick={async () => {
            await navigator.clipboard.writeText(link);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <p className="text-xs text-muted">
        Code: <span className="font-mono" data-testid="invite-code">{code}</span>. Friends also need their Spotify email
        added under User Management in the Spotify dashboard.
      </p>
      {isHost && (
        <form action={action} className="flex flex-col items-start gap-1">
          <button className={secondaryButtonClass} disabled={pending}>
            {pending ? "Resetting…" : "Reset invite code"}
          </button>
          <input type="hidden" name="lobbyId" value={lobbyId} />
          <span className="text-xs text-muted">Old links stop working. Current members stay.</span>
        </form>
      )}
      {state.error && <Alert>{state.error}</Alert>}
    </Card>
  );
}

function MemberRow({
  lobbyId,
  member,
  isOnline,
  isMe,
  canRemove,
  onRemoved,
}: {
  lobbyId: string;
  member: Member;
  isOnline: boolean;
  isMe: boolean;
  canRemove: boolean;
  onRemoved: () => void;
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState(async (prev: ActionState, fd: FormData) => {
    const result = await removeMemberAction(prev, fd);
    if (result.ok) {
      onRemoved();
      router.refresh();
    }
    return result;
  }, {} as ActionState);

  return (
    <li className="flex items-center justify-between gap-3 py-3" data-testid="member" data-online={isOnline}>
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={`h-2.5 w-2.5 shrink-0 rounded-full ${isOnline ? "bg-accent" : "bg-border"}`}
          title={isOnline ? "Online" : "Offline"}
        />
        <span className="truncate">
          {member.displayName}
          {isMe && <span className="text-muted"> (you)</span>}
        </span>
        {member.role === "host" && <span className="rounded bg-accent/15 px-1.5 py-0.5 text-xs text-accent">Host</span>}
        {member.product && member.product !== "premium" && (
          <span className="rounded bg-yellow-500/15 px-1.5 py-0.5 text-xs text-yellow-300">Needs Premium</span>
        )}
      </div>
      {canRemove && (
        <form action={action}>
          <input type="hidden" name="lobbyId" value={lobbyId} />
          <input type="hidden" name="userId" value={member.userId} />
          <button className={dangerButtonClass} disabled={pending} aria-label={`Remove ${member.displayName}`}>
            {pending ? "…" : "Remove"}
          </button>
        </form>
      )}
      {state.error && <Alert>{state.error}</Alert>}
    </li>
  );
}

function LeaveLobby({ lobbyId }: { lobbyId: string }) {
  const [state, action, pending] = useActionState(leaveLobbyAction, {} as ActionState);
  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="lobbyId" value={lobbyId} />
      <div>
        <button className={dangerButtonClass} disabled={pending}>
          {pending ? "Leaving…" : "Leave lobby"}
        </button>
      </div>
      {state.error && <Alert>{state.error}</Alert>}
    </form>
  );
}

function DeleteLobby({ lobbyId, onDeleted }: { lobbyId: string; onDeleted: () => void }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [state, action, pending] = useActionState(async (prev: ActionState, fd: FormData) => {
    const result = await deleteLobbyAction(prev, fd);
    if (result.ok) {
      onDeleted();
      router.replace("/?notice=deleted");
    }
    return result;
  }, {} as ActionState);

  if (!confirming) {
    return (
      <div>
        <button type="button" className={dangerButtonClass} onClick={() => setConfirming(true)}>
          Delete lobby
        </button>
      </div>
    );
  }
  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="lobbyId" value={lobbyId} />
      <p className="text-sm">Delete this lobby for everyone? This can&apos;t be undone.</p>
      <div className="flex gap-2">
        <button className={dangerButtonClass} disabled={pending}>
          {pending ? "Deleting…" : "Yes, delete it"}
        </button>
        <button type="button" className={secondaryButtonClass} onClick={() => setConfirming(false)}>
          Cancel
        </button>
      </div>
      {state.error && <Alert>{state.error}</Alert>}
    </form>
  );
}
