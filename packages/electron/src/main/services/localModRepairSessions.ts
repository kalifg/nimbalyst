import { basename } from "node:path";
import { ulid } from "ulid";
import { AISessionsRepository } from "@nimbalyst/runtime/storage/repositories/AISessionsRepository";
import { getDatabase } from "../database/initialize";
import { getDefaultAIModel } from "../utils/store";
import {
  isWorktreePath,
  resolveProjectPath,
} from "../utils/workspaceDetection";
import { notificationService } from "./NotificationService";
import { createWorktreeStore } from "./WorktreeStore";
import { resolveSessionModelSelection } from "./ai/sessionModelSelection";
import { run } from "../../../../../scripts/local-mods/core.mjs";
import type { ModRepairDraft } from "../../shared/localMods";

/** Session lists are per project: a worktree's sessions live under its parent project and name its worktree row. */
async function placement(
  path: string
): Promise<{ workspaceId: string; worktreeId?: string }> {
  if (!isWorktreePath(path)) return { workspaceId: path };
  const db = getDatabase();
  if (!db) throw new Error("The session database is not ready.");
  const worktrees = createWorktreeStore(db);
  const known = await worktrees.getByPath(path);
  if (known?.isArchived)
    throw new Error(
      `Restore the archived worktree ${known.name}, then open the repair session.`
    );
  if (known) return { workspaceId: known.projectPath, worktreeId: known.id };
  const projectPath = resolveProjectPath(path);
  const branch = (dir: string) =>
    run("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]);
  const worktree = {
    id: ulid(),
    name: basename(path),
    path,
    branch: await branch(path),
    baseBranch: await branch(projectPath),
    projectPath,
    createdAt: Date.now(),
  };
  await worktrees.create(worktree);
  return { workspaceId: projectPath, worktreeId: worktree.id };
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
      ...(await placement(draft.workspacePath)),
      metadata: { localModRepairRequest: draft.requestId },
    });
    // Session creation never writes the composer draft column.
    await AISessionsRepository.updateMetadata(id, { draftInput: draft.prompt });
  },
  open: async (sessionId: string) => {
    const session = await AISessionsRepository.get(sessionId);
    if (!session?.workspacePath)
      throw new Error("The linked repair session no longer exists.");
    let workspacePath = session.workspacePath;
    if (!session.worktreeId) {
      // A session filed under a bare worktree path appears in no session list.
      const place = await placement(workspacePath);
      const draft = session.draftInput ? undefined : session.metadata?.draftInput;
      await AISessionsRepository.updateMetadata(sessionId, {
        ...place,
        ...(typeof draft === "string" ? { draftInput: draft } : {}),
      });
      workspacePath = place.workspaceId;
    }
    await notificationService.openSession({
      sessionId,
      workspacePath,
      sourceLabel: session.title || "Repair session",
    });
  },
};
