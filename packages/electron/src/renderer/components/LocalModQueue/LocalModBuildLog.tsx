import React, { useEffect, useRef, useState } from "react";
import type { ModLogTail, ModPhase } from "../../../shared/localMods";

export function LocalModBuildLog({
  requestId,
  phase,
  onFullLog,
}: {
  requestId: string;
  phase: ModPhase;
  onFullLog: () => void;
}) {
  const [expanded, setExpanded] = useState(phase === "failed");
  const [view, setView] = useState<ModLogTail>();
  const [paused, setPaused] = useState(false);
  const [follow, setFollow] = useState(true);
  const [newOutput, setNewOutput] = useState(false);
  const [error, setError] = useState<string>();
  const latest = useRef<ModLogTail | undefined>(undefined);
  const pausedRef = useRef(false);
  const output = useRef<HTMLPreElement>(null);
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (phase === "failed") setExpanded(true);
  }, [phase]);
  useEffect(() => {
    if (!expanded) return;
    let alive = true,
      busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const next = await window.electronAPI.localModsLog(requestId);
        if (!alive || next.requestId !== requestId) return;
        setError(undefined);
        const changed = next.version !== latest.current?.version;
        latest.current = next;
        if (pausedRef.current) {
          if (changed) setNewOutput(true);
        } else setView(next);
      } catch (e) {
        if (alive) setError(String(e));
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(() => {
      void load();
    }, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [expanded, requestId]);
  useEffect(() => {
    if (expanded && follow && !paused && output.current)
      output.current.scrollTop = output.current.scrollHeight;
  }, [view, expanded, follow, paused]);
  useEffect(() => {
    if (expanded) panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [expanded]);
  const resume = () => {
    pausedRef.current = false;
    setPaused(false);
    setNewOutput(false);
    if (latest.current) setView(latest.current);
  };
  const active = [
    "rebuilding",
    "validating",
    "preparing",
    "installing",
    "restarting",
  ].includes(phase);
  return (
    <details
      ref={panel}
      className="local-mods-log"
      open={expanded}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary>
        Build log{" "}
        <span>
          {active
            ? "Live output"
            : phase === "failed"
            ? "Stopped · update failed"
            : "Saved output"}
        </span>
      </summary>
      {expanded && (
        <>
          <div className="local-mods-log-toolbar">
            <span>Last 200 lines · full log retained</span>
            <div>
              <button
                onClick={() => {
                  if (paused) resume();
                  else {
                    pausedRef.current = true;
                    setPaused(true);
                  }
                }}
              >
                {paused ? "Resume view" : "Pause view"}
              </button>
              <button onClick={onFullLog}>Open full log</button>
            </div>
          </div>
          <pre
            ref={output}
            tabIndex={0}
            className="local-mods-log-output"
            aria-label="Read-only build output"
            onScroll={(e) => {
              const element = e.currentTarget;
              if (
                element.scrollHeight -
                  element.scrollTop -
                  element.clientHeight >
                24
              )
                setFollow(false);
            }}
          >
            {view?.text || (error ? "" : "Waiting for build output…")}
          </pre>
          {error && (
            <p className="local-mods-error" role="alert">
              {error}
            </p>
          )}
          <div className="local-mods-log-toolbar">
            <label>
              <input
                type="checkbox"
                checked={follow}
                onChange={(e) => setFollow(e.target.checked)}
              />{" "}
              Follow output
            </label>
            <span>
              {paused
                ? newOutput
                  ? "View paused · new output available"
                  : "View paused · build continues"
                : follow
                ? "Following latest output"
                : "Auto-scroll off"}
            </span>
            <button
              disabled={!paused && follow}
              onClick={() => {
                resume();
                setFollow(true);
              }}
            >
              Jump to latest
            </button>
          </div>
        </>
      )}
    </details>
  );
}
