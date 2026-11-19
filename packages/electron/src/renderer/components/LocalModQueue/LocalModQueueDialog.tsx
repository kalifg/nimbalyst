import React, { useEffect, useRef, useState } from "react";
import type {
  ModCommand,
  ModQueue,
  ModQueueState,
  ModPhase,
  ModSelection,
  LocalMod,
} from "../../../shared/localMods";
import "./LocalModQueueDialog.css";
import { LocalModBuildLog } from "./LocalModBuildLog";
import { LocalModRepairPanel } from "./LocalModRepairPanel";

const titles: Record<ModPhase, string> = {
  review: "One update, start to finish",
  approved: "Approved. Nothing installed yet.",
  rebuilding: "Rebuilding with your approved mods",
  validating: "Checking the new build",
  ready: "Validated. Ready to install.",
  preparing: "Checking the final handoff",
  waiting: "Ready. Waiting for your work to finish.",
  installing: "Installing your verified build",
  restarting: "Restarting and verifying the installed mods",
  failed: "Update stopped. Review the details below.",
  stale: "Your queue or build changed. Review and approve again.",
  canceled: "Update canceled",
  current: "Installed and verified",
};
const descriptions: Record<ModPhase, string> = {
  review:
    "Approve the selected revisions, rebuild and validate, then install and restart. Your current app stays available until the update is ready.",
  approved:
    "Only these exact revisions are approved. Start the update to rebuild, validate, install, and restart.",
  rebuilding:
    "The revisions and source base are locked for this request. You can keep working while the app builds.",
  validating:
    "Running the required checks and comparing the built mods with your approved selection. The running app has not changed.",
  ready:
    "This exact build matches your selection. The update includes installation and restart; finish active work before continuing.",
  preparing:
    "Verifying the exact build and rechecking activity. You can still cancel before installation starts.",
  waiting:
    "This update will install and restart once agents, queues, builds, and terminal commands finish and edits are saved. New activity pauses the handoff.",
  installing:
    "Nimbalyst is closing safely. The independent installer will replace the app, relaunch, and verify the installed mods. Your previous app is retained for recovery.",
  restarting:
    "Waiting for successful initialization and a matching installed mod list. The update is only complete once both are confirmed.",
  failed:
    "A build or validation failure leaves your current app unchanged. Installation errors retain the previous bundle for recovery; inspect the log for the actual result.",
  stale:
    "The old approval no longer applies. No replacement build will be installed under that approval.",
  canceled:
    "Installation and restart permission has been removed. A validated build can remain ready until you deliberately start it again.",
  current:
    "Successful launch and a matching installed manifest have been confirmed.",
};
const description = (mod: LocalMod) => mod.note?.split(". Follow-up")[0];
const name = (mod: LocalMod) =>
  mod.branch
    .replace(/^MD\//, "")
    .replace(/^fix-/, "")
    .split("-")
    .map((s, i) => (i ? s : s.charAt(0).toUpperCase() + s.slice(1)))
    .join(" ");
const isRemoval = (queue: ModQueue, mod: LocalMod) =>
  queue.removals.some((r) => r.branch === mod.branch);
/** New or changed revisions, then installed mods the registry no longer builds. */
const pendingChanges = (queue?: ModQueue) =>
  queue
    ? [
        ...queue.available.filter(
          (p) =>
            queue.installed.find((i) => i.branch === p.branch)?.sha !== p.sha
        ),
        ...queue.removals,
      ]
    : [];
const inSelection = (
  queue: ModQueue,
  selection: ModSelection,
  mod: LocalMod
) => {
  const chosen = selection.patches.find((p) => p.branch === mod.branch);
  return isRemoval(queue, mod) ? !chosen : chosen?.sha === mod.sha;
};
const busyPhases: ModPhase[] = [
  "rebuilding",
  "validating",
  "ready",
  "preparing",
  "waiting",
  "installing",
  "restarting",
];

export function LocalModQueueDialog({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) {
  const [state, setState] = useState<ModQueueState>();
  const [tab, setTab] = useState<"pending" | "installed" | "uninstalled">(
    "pending"
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [restartWhenIdle, setRestartWhenIdle] = useState(false);
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [selectionChanged, setSelectionChanged] = useState(false);
  const [confirmForce, setConfirmForce] = useState(false);
  const initializedQueue = useRef("");
  const closeRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const sendingRef = useRef(false);
  useEffect(() => {
    if (!isOpen) return;
    mounted.current = true;
    closeRef.current?.focus();
    const load = async () => {
      if (sendingRef.current) return;
      try {
        const next = await window.electronAPI.localModsState();
        if (mounted.current && !sendingRef.current) setState(next);
      } catch (e) {
        if (mounted.current) setError(String(e));
      }
    };
    void load();
    const timer = setInterval(() => {
      void load();
    }, 2000);
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      window.removeEventListener("keydown", key);
    };
  }, [isOpen, onClose]);
  useEffect(() => {
    if (!state?.queue || initializedQueue.current === state.queue.id) return;
    initializedQueue.current = state.queue.id;
    const queue = state.queue;
    setSelected(
      pendingChanges(queue)
        .filter(
          (p) =>
            !state.selection ||
            state.phase === "stale" ||
            inSelection(queue, state.selection, p)
        )
        .map((p) => p.branch)
    );
    setSelectionChanged(false);
  }, [state?.queue?.id]);
  useEffect(() => {
    if (
      state?.phase === "canceled" ||
      state?.phase === "stale" ||
      state?.phase === "failed"
    )
      setRestartWhenIdle(false);
  }, [state?.phase]);
  useEffect(() => {
    setConfirmForce(false);
  }, [state?.phase, state?.blockers.length]);
  if (!isOpen) return null;
  const queue = state?.queue;
  const pending = pendingChanges(queue);
  const phase = state?.phase || "review";
  const locked = busyPhases.includes(phase);
  const cannotAct = sending || !state?.supported || !queue;
  const upToDate =
    queue &&
    pending.length === 0 &&
    queue.base === queue.installedBase &&
    !state?.legacyStaged &&
    ["review", "current"].includes(phase);
  const selectionMatches =
    !!state?.selection &&
    queue?.base === state.selection.base &&
    pending.every(
      (p) =>
        selected.includes(p.branch) === inSelection(queue!, state.selection!, p)
    );
  const approved =
    selectionMatches &&
    !selectionChanged &&
    !["review", "stale"].includes(phase);
  const ready =
    !!state?.artifact &&
    selectionMatches &&
    !selectionChanged &&
    ["ready", "waiting", "preparing", "canceled"].includes(phase);
  const blockers = state?.blockers ?? [];
  const showBlockers = ready && blockers.length > 0;
  const hardBlocked = blockers.some((b) => !b.forceable);
  const step =
    phase === "validating"
      ? 1
      : ["ready", "waiting", "preparing", "installing", "canceled"].includes(
          phase
        ) && state?.artifact
      ? 2
      : phase === "restarting"
      ? 3
      : phase === "current"
      ? 4
      : phase === "rebuilding"
      ? 0
      : -1;
  const invoke = async (command: ModCommand) => {
    setSending(true);
    sendingRef.current = true;
    setError(undefined);
    try {
      const next = await window.electronAPI.localModsCommand(command);
      if (mounted.current) {
        setState(next);
        setSelectionChanged(false);
      }
    } catch (e) {
      if (mounted.current) setError(String(e));
    } finally {
      sendingRef.current = false;
      if (mounted.current) setSending(false);
    }
  };
  const approve = (all = false) => {
    const branches = all ? pending.map((p) => p.branch) : selected;
    if (all) setSelected(branches);
    void invoke({ action: "approve", queueId: queue!.id, selected: branches });
  };
  const update = () =>
    void invoke(
      ready
        ? {
            action: "install",
            selectionId: state!.selectionId!,
            restartWhenIdle,
          }
        : { action: "update", queueId: queue!.id, selected, restartWhenIdle }
    );
  const forceRestart = () => {
    setConfirmForce(false);
    void invoke({
      action: "install",
      selectionId: state!.selectionId!,
      restartWhenIdle: false,
      force: true,
    });
  };
  const changeSelection = (branch: string, checked: boolean) => {
    setSelected((old) =>
      checked ? [...old, branch] : old.filter((b) => b !== branch)
    );
    setSelectionChanged(true);
    setRestartWhenIdle(false);
  };
  const membershipDisabled = cannotAct || locked;
  const removeButton = (mod: LocalMod) => (
    <button
      className="local-mod-action"
      aria-label={`Remove ${name(mod)}`}
      title="Move to Uninstalled. It stays out of builds until you add it back."
      disabled={membershipDisabled}
      onClick={() => void invoke({ action: "remove", branch: mod.branch })}
    >
      Remove
    </button>
  );
  return (
    <div className="local-mod-queue-overlay nim-overlay" onClick={onClose}>
      <section
        className="local-mod-queue-dialog nim-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="local-mods-title"
        data-testid="local-mod-queue-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="local-mods-header">
          <div>
            <div className="local-mods-eyebrow">kalifg mods</div>
            <h1 id="local-mods-title">Manage your local mods</h1>
            <p>Review what’s changing, then update Nimbalyst in one step.</p>
          </div>
          <span className="local-mods-pill">This Mac only</span>
          <button
            ref={closeRef}
            className="local-mods-close"
            aria-label="Close mod queue"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="local-mods-snapshot">
          <span>
            <i />
            Running build ·{" "}
            <strong>{queue?.installed.length ?? "…"} mods installed</strong>
          </span>
          <code>Base {queue?.installedBase.slice(0, 9) || "…"}</code>
        </div>
        <nav className="local-mods-tabs" aria-label="Mod lists">
          <button
            aria-pressed={tab === "pending"}
            onClick={() => setTab("pending")}
          >
            Pending <b>{pending.length}</b>
          </button>
          <button
            aria-pressed={tab === "installed"}
            onClick={() => setTab("installed")}
          >
            Installed <b>{queue?.installed.length ?? "…"}</b>
          </button>
          <button
            aria-pressed={tab === "uninstalled"}
            onClick={() => setTab("uninstalled")}
          >
            Uninstalled <b>{queue?.uninstalled.length ?? "…"}</b>
          </button>
          <button
            className="local-mods-refresh"
            disabled={sending || locked}
            onClick={() => void invoke({ action: "refresh" })}
          >
            Refresh queue
          </button>
        </nav>
        <div className="local-mods-body">
          <div className="local-mods-list-panel">
            {tab === "pending" ? (
              <>
                <div className="local-mods-queue-toolbar">
                  <span>{selected.length} mods selected</span>
                  <div>
                    <button
                      disabled={cannotAct || locked}
                      onClick={() => {
                        setSelected(pending.map((p) => p.branch));
                        setSelectionChanged(true);
                      }}
                    >
                      Select all
                    </button>
                    <button
                      disabled={cannotAct || locked}
                      onClick={() => approve(true)}
                    >
                      Approve all {pending.length || ""}
                    </button>
                  </div>
                </div>
                {pending.length ? (
                  <div className="local-mods-list">
                    {pending.map((mod) => {
                      const installed = queue!.installed.find(
                        (i) => i.branch === mod.branch
                      );
                      const included = selected.includes(mod.branch);
                      const removal = isRemoval(queue!, mod);
                      return (
                        <div className="local-mod-row" key={mod.branch}>
                          <input
                            type="checkbox"
                            aria-label={`Include ${name(mod)}`}
                            disabled={locked || sending}
                            checked={included}
                            onChange={(e) =>
                              changeSelection(mod.branch, e.target.checked)
                            }
                          />
                          <div>
                            <div className="local-mod-heading">
                              <strong>{name(mod)}</strong>
                              <span
                                className={
                                  "local-mods-pill " +
                                  (removal
                                    ? "removed"
                                    : installed
                                    ? "updated"
                                    : "new")
                                }
                              >
                                {removal
                                  ? mod.status === "accepted"
                                    ? "Merged upstream"
                                    : "Removed"
                                  : installed
                                  ? "Updated"
                                  : "New"}
                              </span>
                            </div>
                            <p title={mod.note}>{description(mod)}</p>
                            <code>
                              {installed
                                ? installed.sha.slice(0, 9)
                                : "Not installed"}{" "}
                              → {removal ? "Not installed" : mod.sha.slice(0, 9)}
                            </code>
                          </div>
                          <div className="local-mod-state">
                            <span>
                              {!included
                                ? "Excluded"
                                : approved
                                ? "Approved"
                                : "Needs approval"}
                            </span>
                            <small>
                              {!included
                                ? "Retain installed"
                                : state?.artifact
                                ? "Validated"
                                : phase === "rebuilding"
                                ? "Building"
                                : phase === "validating"
                                ? "Checking"
                                : "Not built"}
                            </small>
                            {!removal && removeButton(mod)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="local-mods-empty">
                    <h2>
                      {upToDate ? "You’re up to date" : "No new mod revisions"}
                    </h2>
                    <p>
                      {upToDate
                        ? "All requested mods are installed."
                        : "You can rebuild your installed mods with the current source base."}
                    </p>
                  </div>
                )}
                <p className="local-mods-contract">
                  <strong>
                    {selectionChanged && state?.selection
                      ? "Selection changed · review again"
                      : approved
                      ? "Selection approved"
                      : "Not approved"}
                  </strong>{" "}
                  ·{" "}
                  {approved
                    ? "Approval does not mean installed"
                    : "Exact revisions are approved when you start"}
                </p>
                {state?.legacyStaged && (
                  <p className="local-mods-notice">
                    The companion updater has a staged build. This dialog
                    rebuilds and verifies your selected revisions before
                    installing.
                  </p>
                )}
              </>
            ) : tab === "installed" ? (
              <div className="local-mods-list">
                {queue?.installed.map((mod) => (
                  <div className="local-mod-row installed" key={mod.branch}>
                    <span className="local-mod-installed-check">✓</span>
                    <div>
                      <strong>{name(mod)}</strong>
                      <p title={mod.note}>{description(mod)}</p>
                      <code>{mod.sha.slice(0, 9)}</code>
                    </div>
                    <div className="local-mod-state">
                      {isRemoval(queue!, mod) ? (
                        <span className="local-mods-pill removed">
                          Removing
                        </span>
                      ) : (
                        <>
                          <span className="local-mods-pill success">
                            Installed
                          </span>
                          {removeButton(mod)}
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : queue?.uninstalled.length ? (
              <div className="local-mods-list">
                {queue.uninstalled.map((mod) => (
                  <div className="local-mod-row uninstalled" key={mod.branch}>
                    <span />
                    <div>
                      <strong>{name(mod)}</strong>
                      <p title={mod.note}>{description(mod)}</p>
                      <code>{mod.sha.slice(0, 9) || "Branch not found"}</code>
                    </div>
                    <div className="local-mod-state">
                      {queue.installed.some((i) => i.branch === mod.branch) && (
                        <small>Still installed</small>
                      )}
                      <button
                        className="local-mod-action"
                        aria-label={`Add back ${name(mod)}`}
                        title="Return it to the build queue for your next update."
                        disabled={membershipDisabled}
                        onClick={() =>
                          void invoke({ action: "restore", branch: mod.branch })
                        }
                      >
                        Add back
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="local-mods-empty">
                <h2>No uninstalled mods</h2>
                <p>
                  Mods you remove wait here, out of every build, until you add
                  them back.
                </p>
              </div>
            )}
          </div>
          <aside className="local-mods-update-panel">
            <div className={"local-mods-status " + phase} role="status">
              <h2>
                {upToDate ? "No build waiting to install" : titles[phase]}
              </h2>
              <p>
                {upToDate
                  ? "The requested revisions match the installed manifest."
                  : descriptions[phase]}
              </p>
              <div className="local-mods-steps" aria-label="Update progress">
                {["Rebuild", "Validate", "Install", "Restart & verify"].map(
                  (label, i) => (
                    <span
                      key={label}
                      className={i < step ? "done" : i === step ? "active" : ""}
                    >
                      {label}
                    </span>
                  )
                )}
              </div>
            </div>
            {showBlockers && (
              <div
                className="local-mods-blockers"
                data-testid="local-mods-blockers"
              >
                <strong>Restart is blocked by</strong>
                <ul>
                  {blockers.map((b) => (
                    <li key={b.reason}>
                      {b.reason}
                      {!b.forceable && <em> · resolve first</em>}
                    </li>
                  ))}
                </ul>
                {confirmForce ? (
                  <div
                    className="local-mods-force-confirm"
                    role="group"
                    aria-label="Confirm force restart"
                  >
                    <p>
                      Force restart stops running agent turns and terminal
                      commands immediately.
                    </p>
                    <div>
                      <button
                        className="local-mods-force"
                        disabled={sending}
                        onClick={forceRestart}
                      >
                        Force restart now
                      </button>
                      <button onClick={() => setConfirmForce(false)}>
                        Keep waiting
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <button
                      className="local-mods-force"
                      disabled={sending || hardBlocked || phase === "preparing"}
                      onClick={() => setConfirmForce(true)}
                    >
                      Force restart…
                    </button>
                    {hardBlocked && (
                      <small>
                        Force restart can’t skip items marked resolve first.
                      </small>
                    )}
                  </>
                )}
              </div>
            )}
            {!upToDate && (
              <label className="local-mods-idle-option">
                <input
                  type="checkbox"
                  data-testid="local-mods-restart-idle"
                  checked={restartWhenIdle || !!state?.restartWhenIdle}
                  disabled={
                    sending ||
                    [
                      "rebuilding",
                      "validating",
                      "preparing",
                      "waiting",
                      "installing",
                      "restarting",
                    ].includes(phase)
                  }
                  onChange={(e) => setRestartWhenIdle(e.target.checked)}
                />
                <span>
                  <strong>Restart when idle</strong>
                  <small>
                    {showBlockers
                      ? "Waits for the items listed above"
                      : blockers.length
                      ? blockers.map((b) => b.reason).join(" · ")
                      : "No active work detected"}
                  </small>
                  <small>
                    Wait for agents, queued turns, builds, terminal commands,
                    and saved edits. New activity pauses the restart.
                  </small>
                  <em>
                    Optional · this update only · cancel before installation
                  </em>
                </span>
              </label>
            )}
            {state && !state.supported && (
              <p className="local-mods-error">
                Available in Michael’s installed macOS build with its local
                source repository and Node 24 toolchain.
              </p>
            )}
          </aside>
          {phase === "failed" && state && (
            <LocalModRepairPanel key={state.requestId} state={state} />
          )}
          {state?.logAvailable && state.requestId && (
            <LocalModBuildLog
              key={state.requestId}
              requestId={state.requestId}
              phase={phase}
              onFullLog={() => void invoke({ action: "log" })}
            />
          )}
          <details className="local-mods-details">
            <summary>Selection, build & update details</summary>
            <p>
              Source base: <code>{queue?.base}</code>
            </p>
            {state?.selection && (
              <>
                <p>
                  Approved selection{" "}
                  <code>{state.selectionId?.slice(0, 12)}</code>
                </p>
                <ul>
                  {state.selection.patches.map((p) => (
                    <li key={p.branch}>
                      <code>
                        {p.branch} · {p.sha}
                      </code>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {state?.artifact && (
              <p>
                Verified artifact <code>{state.artifact}</code>
              </p>
            )}
            <p>
              Queue, revision, base, or artifact changes require review again.
              Excluding a pending update or removal keeps its installed
              revision. Removed mods leave the next approved build and wait
              under Uninstalled. Closing this dialog does not cancel a pending
              restart.
            </p>
            <p>
              Idle is checked across all windows, then checked again under an
              app-wide handoff guard. Unknown activity blocks installation.
            </p>
          </details>
          {(error || (state?.error && phase !== "failed")) && (
            <div className="local-mods-error" role="alert">
              {error || state?.error}
            </div>
          )}
        </div>
        <footer className="local-mods-footer">
          <p>
            {["waiting", "ready"].includes(phase)
              ? "This update includes a restart. New activity pauses the final handoff."
              : "Build or validation failure leaves your current app unchanged."}
          </p>
          <div className="local-mods-actions">
            {phase === "failed" && state?.recoveryAvailable && (
              <button onClick={() => void invoke({ action: "recovery" })}>
                Show recovery app
              </button>
            )}
            {state?.logAvailable && (
              <button onClick={() => void invoke({ action: "log" })}>
                View log
              </button>
            )}
            {["failed", "canceled", "stale"].includes(phase) &&
              !state?.recoveryAvailable && (
                <button
                  data-testid="local-mods-dismiss"
                  disabled={sending}
                  onClick={() => void invoke({ action: "dismiss" })}
                >
                  Dismiss
                </button>
              )}
            {locked && !["installing", "restarting"].includes(phase) ? (
              <button
                disabled={sending}
                onClick={() => void invoke({ action: "cancel" })}
              >
                Cancel {ready ? "restart" : "update"}
              </button>
            ) : (
              !upToDate && (
                <button
                  disabled={
                    cannotAct || ["installing", "restarting"].includes(phase)
                  }
                  onClick={() => approve()}
                >
                  Approve selected only
                </button>
              )
            )}
            <button
              className="nim-btn-primary"
              data-testid="local-mods-update"
              disabled={
                !upToDate &&
                (cannotAct ||
                  [
                    "rebuilding",
                    "validating",
                    "installing",
                    "restarting",
                    "preparing",
                    "waiting",
                  ].includes(phase))
              }
              onClick={upToDate ? onClose : update}
            >
              {upToDate
                ? "Done"
                : sending
                ? "Working…"
                : [
                    "rebuilding",
                    "validating",
                    "installing",
                    "restarting",
                    "preparing",
                    "waiting",
                  ].includes(phase)
                ? titles[phase]
                : ready
                ? "Install & restart"
                : approved
                ? "Rebuild, install & restart"
                : pending.length === 0
                ? "Approve base, rebuild, install & restart"
                : `Approve ${
                    selected.length === pending.length ? "all" : selected.length
                  }, rebuild, install & restart`}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
