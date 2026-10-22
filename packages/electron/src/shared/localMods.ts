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
export interface ModQueueState {
  supported: boolean;
  queue?: ModQueue;
  phase: ModPhase;
  selection?: ModSelection;
  selectionId?: string;
  restartWhenIdle: boolean;
  blockers: string[];
  error?: string;
  logAvailable: boolean;
  artifact?: string;
  legacyStaged?: boolean;
  recoveryAvailable?: boolean;
}
export type ModCommand =
  | { action: "refresh" }
  | {
      action: "approve" | "update";
      queueId: string;
      selected: string[];
      restartWhenIdle?: boolean;
    }
  | { action: "install"; selectionId: string; restartWhenIdle: boolean }
  | { action: "cancel" | "log" | "recovery" };
