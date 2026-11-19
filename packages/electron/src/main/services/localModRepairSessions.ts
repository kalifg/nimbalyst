import { AISessionsRepository } from "@nimbalyst/runtime/storage/repositories/AISessionsRepository";
import { createWindow, findWindowByWorkspace } from "../window/WindowManager";
import {
  getDefaultAIModel,
  getWorkspaceState,
  setWorkspaceState,
} from "../utils/store";
import { resolveSessionModelSelection } from "./ai/sessionModelSelection";
import type { ModRepairDraft } from "../../shared/localMods";

const pending = new Map<string, string>();
export function takePendingModRepair(workspacePath: string) {
  const sessionId = pending.get(workspacePath);
  if (!sessionId) return null;
  pending.delete(workspacePath);
  return { sessionId, workspacePath };
}
export const localModRepairSessions = {
  exists: async (id: string) => !!(await AISessionsRepository.get(id)),
  create: async (id: string, draft: ModRepairDraft) => {
    const model = getDefaultAIModel();
    if (!model)
      throw new Error(
        "Choose a default agent model in Settings before creating a repair session."
      );
    const selection = resolveSessionModelSelection("claude-code", model);
    await AISessionsRepository.create({
      id,
      ...selection,
      title: draft.title,
      mode: "agent",
      workspaceId: draft.workspacePath,
      metadata: {
        draftInput: draft.prompt,
        localModRepairRequest: draft.requestId,
      },
    });
  },
  open: async (sessionId: string, workspacePath: string) => {
    pending.set(workspacePath, sessionId);
    const previous = getWorkspaceState(workspacePath);
    setWorkspaceState(workspacePath, { ...previous, activeMode: "agent" });
    const window =
      findWindowByWorkspace(workspacePath) ||
      createWindow(false, true, workspacePath);
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    // A new renderer pulls this after its workspace hydrates; no load-time timer.
    window.webContents.send("local-mods:repair-available");
  },
};
