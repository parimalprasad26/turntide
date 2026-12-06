"use client";

import { useActionState } from "react";
import { createLobbyAction, deleteAccountAction, joinLobbyAction, type ActionState } from "./actions";
import { Alert, buttonClass, dangerButtonClass, inputClass } from "./ui";

const initial: ActionState = {};

export function CreateLobbyForm() {
  const [state, action, pending] = useActionState(createLobbyAction, initial);
  return (
    <form action={action} className="flex flex-col gap-3">
      <label className="text-sm text-muted" htmlFor="lobby-name">
        Create a lobby
      </label>
      <div className="flex gap-2">
        <input id="lobby-name" name="name" required maxLength={60} placeholder="Friday night jam" className={inputClass} />
        <button className={buttonClass} disabled={pending}>
          {pending ? "Creating…" : "Create"}
        </button>
      </div>
      {state.error && <Alert>{state.error}</Alert>}
    </form>
  );
}

export function JoinByCodeForm({ defaultCode = "" }: { defaultCode?: string }) {
  const [state, action, pending] = useActionState(joinLobbyAction, initial);
  return (
    <form action={action} className="flex flex-col gap-3">
      <label className="text-sm text-muted" htmlFor="join-code">
        Join with an invite code or link
      </label>
      <div className="flex gap-2">
        <input
          id="join-code"
          name="code"
          required
          defaultValue={defaultCode}
          placeholder="abcd2345wxyz"
          autoComplete="off"
          className={`${inputClass} font-mono`}
        />
        <button className={buttonClass} disabled={pending}>
          {pending ? "Joining…" : "Join"}
        </button>
      </div>
      {state.error && <Alert>{state.error}</Alert>}
    </form>
  );
}

export function DeleteAccountForm() {
  const [state, action, pending] = useActionState(deleteAccountAction, initial);
  return (
    <details className="text-sm text-muted">
      <summary className="cursor-pointer">Delete my account and data</summary>
      <form action={action} className="mt-3 flex flex-col gap-2">
        <p>
          Deletes your login, profile, saved Spotify connection, memberships, suggestions and any lobbies you host. This
          can&apos;t be undone. Type <strong>DELETE</strong> to confirm.
        </p>
        <div className="flex gap-2">
          <input name="confirm" aria-label="Type DELETE to confirm" autoComplete="off" className={inputClass} />
          <button className={dangerButtonClass} disabled={pending}>
            {pending ? "Deleting…" : "Delete"}
          </button>
        </div>
        {state.error && <Alert>{state.error}</Alert>}
      </form>
    </details>
  );
}
