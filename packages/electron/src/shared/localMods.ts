export interface LocalMod {
  branch: string;
  sha: string;
  note?: string;
  status?: string;
  issue?: string | null;
  pr?: string | null;
}
export interface ModSelection {
  base: string;
  patches: LocalMod[];
}
export interface ModQueue {
  id: string;
  base: string;
  installedBase: string;
  installed: LocalMod[];
  available: LocalMod[];
  /** Installed mods the registry no longer builds; `status` is their registry status, absent when unlisted. */
  removals: LocalMod[];
  /** Registry rows taken out of builds that can be added back; `sha` is empty when the branch is missing. */
  uninstalled: LocalMod[];
}
export type ModPhase =
  | "review"
  | "approved"
  | "rebuilding"
  | "validating"
  | "ready"
  | "preparing"
  | "waiting"
  | "installing"
  | "restarting"
  | "failed"
  | "stale"
  | "canceled"
  | "current";
export interface ModFailure {
  stage: string;
  error: string;
  mod?: LocalMod;
  conflicts: string[];
  command?: string[];
}
export interface ModLogTail {
  requestId: string;
  text: string;
  truncated: boolean;
  version: string;
}
export interface ModRepairDraft {
  requestId: string;
  title: string;
  prompt: string;
  workspacePath: string;
  sessionId?: string;
}
export interface ModRepairInput {
  requestId: string;
  title: string;
  prompt: string;
}
/** `forceable` activity is interrupted by a forced restart; the rest must clear first. */
export interface ModBlocker {
  reason: string;
  forceable: boolean;
}
export interface ModQueueState {
  supported: boolean;
  queue?: ModQueue;
  phase: ModPhase;
  selection?: ModSelection;
  selectionId?: string;
  restartWhenIdle: boolean;
  blockers: ModBlocker[];
  error?: string;
  logAvailable: boolean;
  artifact?: string;
  legacyStaged?: boolean;
  recoveryAvailable?: boolean;
  requestId?: string;
  failure?: ModFailure;
  repairSessionId?: string;
}
export type ModCommand =
  | { action: "refresh" }
  | {
      action: "approve" | "update";
      queueId: string;
      selected: string[];
      restartWhenIdle?: boolean;
    }
  | {
      action: "install";
      selectionId: string;
      restartWhenIdle: boolean;
      force?: boolean;
    }
  | { action: "remove" | "restore"; branch: string }
  | { action: "cancel" | "dismiss" | "log" | "recovery" };
