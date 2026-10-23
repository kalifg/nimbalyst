import { store } from "@nimbalyst/runtime/store";
import { activeWorkspacePathAtom } from "../atoms/openProjects";
import { setWindowModeAtom } from "../atoms/windowMode";
import { openSessionInTabActionAtom } from "../actions/sessionHistoryActions";

/** Deliver the repair draft only after the destination workspace is hydrated. */
export function initLocalModRepairListeners(): () => void {
  if (!window.electronAPI?.localModsPendingRepair) return () => {};
  let disposed = false,
    loading = false,
    requested = false;
  const receive = async () => {
    const workspace = store.get(activeWorkspacePathAtom);
    if (disposed || !workspace) return;
    if (loading) {
      requested = true;
      return;
    }
    loading = true;
    try {
      const target = await window.electronAPI.localModsPendingRepair();
      if (
        !disposed &&
        target &&
        store.get(activeWorkspacePathAtom) === target.workspacePath
      ) {
        store.set(setWindowModeAtom, "agent");
        await store.set(openSessionInTabActionAtom, target.sessionId);
      }
    } catch (error) {
      console.error("Could not open local mod repair session", error);
    } finally {
      loading = false;
      if (requested) {
        requested = false;
        void receive();
      }
    }
  };
  const event = window.electronAPI.on("local-mods:repair-available", () => {
    void receive();
  });
  const workspace = store.sub(activeWorkspacePathAtom, () => {
    void receive();
  });
  void receive();
  return () => {
    disposed = true;
    event();
    workspace();
  };
}
