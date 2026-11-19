import React, { useEffect, useRef, useState } from "react";
import type { ModQueueState, ModRepairDraft } from "../../../shared/localMods";

export function LocalModRepairPanel({ state }: { state: ModQueueState }) {
  const [draft, setDraft] = useState<ModRepairDraft>();
  const [linked, setLinked] = useState(!!state.repairSessionId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (state.repairSessionId) setLinked(true);
  }, [state.repairSessionId]);
  useEffect(() => {
    if (!draft) return;
    const focused = document.activeElement as HTMLElement | null;
    sheet.current?.querySelector<HTMLInputElement>("input")?.focus();
    return () => focused?.focus();
  }, [draft]);
  const load = async () => {
    if (!state.requestId || busy) return;
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const next = await window.electronAPI.localModsRepairDraft(
        state.requestId
      );
      if (!alive.current || next.requestId !== state.requestId) return;
      if (linked || next.sessionId) {
        await window.electronAPI.localModsLaunchRepair({
          requestId: next.requestId,
          title: next.title,
          prompt: next.prompt,
        });
        if (alive.current) {
          setLinked(true);
          setMessage("Opened the linked repair session.");
        }
      } else {
        setDraft(next);
        setTitle(next.title);
        setPrompt(next.prompt);
      }
    } catch (e) {
      if (alive.current) setError(String(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const copy = async () => {
    if (!state.requestId || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const next = await window.electronAPI.localModsRepairDraft(
        state.requestId
      );
      await navigator.clipboard.writeText(next.prompt);
      if (alive.current)
        setMessage("Repair context copied. Continue in your existing session.");
    } catch (e) {
      if (alive.current) setError(String(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const launch = async () => {
    if (!draft || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await window.electronAPI.localModsLaunchRepair({
        requestId: draft.requestId,
        title,
        prompt,
      });
      if (alive.current) {
        setLinked(true);
        setDraft(undefined);
        setMessage(
          "Repair session opened with your draft. Send the prompt there when ready."
        );
      }
    } catch (e) {
      if (alive.current) setError(String(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const failure = state.failure;
  const mod =
    failure?.stage === "compose" &&
    state.selection?.patches.find(
      (p) => p.branch === failure.mod?.branch && p.sha === failure.mod.sha
    );
  return (
    <section
      className="local-mods-repair"
      aria-label="Failed update diagnostics"
    >
      <h3>
        {mod
          ? `Merge stopped while adding ${mod.branch.replace(/^MD\//, "")}`
          : failure
          ? `Update stopped during ${failure.stage}`
          : "Update stopped · review the build log"}
      </h3>
      <p>{state.error || failure?.error}</p>
      <dl>
        <div>
          <dt>Stage</dt>
          <dd>{failure?.stage || "Not recorded by the older worker"}</dd>
        </div>
        {mod && (
          <div>
            <dt>Mod revision</dt>
            <dd>
              <code>
                {mod.branch} · {mod.sha.slice(0, 12)}
              </code>
            </dd>
          </div>
        )}
        {!!failure?.conflicts?.length && (
          <div>
            <dt>Conflict files</dt>
            <dd>{failure.conflicts.join(", ")}</dd>
          </div>
        )}
      </dl>
      <div className="local-mods-repair-actions">
        <button
          ref={trigger}
          className="nim-btn-primary"
          disabled={busy || !state.requestId}
          onClick={() => void load()}
        >
          {linked ? "Open repair session" : "Launch session to fix"}
        </button>
        <button disabled={busy || !state.requestId} onClick={() => void copy()}>
          Copy repair context
        </button>
      </div>
      <p className="local-mods-repair-help">
        Use Copy repair context for an existing session. Repairs do not retry,
        install, or restart this update.
      </p>
      {message && <p role="status">{message}</p>}
      {error && (
        <p className="local-mods-error" role="alert">
          {error}
        </p>
      )}
      {draft && (
        <div
          className="local-mods-repair-overlay"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              e.preventDefault();
              if (!busy) setDraft(undefined);
            }
            if (e.key === "Tab") {
              const focusable = [
                ...(sheet.current?.querySelectorAll<HTMLElement>(
                  "button:not(:disabled), input, textarea"
                ) || []),
              ];
              if (e.shiftKey && document.activeElement === focusable[0]) {
                e.preventDefault();
                focusable.at(-1)?.focus();
              } else if (
                !e.shiftKey &&
                document.activeElement === focusable.at(-1)
              ) {
                e.preventDefault();
                focusable[0]?.focus();
              }
            }
          }}
        >
          <div
            className="local-mods-repair-sheet"
            ref={sheet}
            role="dialog"
            aria-modal="true"
            aria-label="Prepare repair session"
          >
            <h2>Fix the failed mod build</h2>
            <p>
              Context from this exact update is included. Creates a session
              draft; send it in the session to begin.
            </p>
            <label>
              Session name
              <input
                value={title}
                maxLength={200}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label>
              Development worktree<code>{draft.workspacePath}</code>
            </label>
            <label>
              Starting prompt · editable
              <textarea
                value={prompt}
                maxLength={64 * 1024}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </label>
            {error && (
              <p className="local-mods-error" role="alert">
                {error}
              </p>
            )}
            <div className="local-mods-repair-actions">
              <button disabled={busy} onClick={() => setDraft(undefined)}>
                Back
              </button>
              <button
                className="nim-btn-primary"
                disabled={busy || !title.trim() || !prompt.trim()}
                onClick={() => void launch()}
              >
                {busy ? "Opening…" : "Launch repair session"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
