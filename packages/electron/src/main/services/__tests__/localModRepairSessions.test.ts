// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  get: vi.fn(),
  defaultModel: vi.fn(),
  getWorkspace: vi.fn(),
  setWorkspace: vi.fn(),
  findWindow: vi.fn(),
  createWindow: vi.fn(),
  send: vi.fn(),
  show: vi.fn(),
  focus: vi.fn(),
}));
vi.mock("@nimbalyst/runtime/storage/repositories/AISessionsRepository", () => ({
  AISessionsRepository: { create: mocks.create, get: mocks.get },
}));
vi.mock("../../window/WindowManager", () => ({
  findWindowByWorkspace: mocks.findWindow,
  createWindow: mocks.createWindow,
}));
vi.mock("../../utils/store", () => ({
  getDefaultAIModel: mocks.defaultModel,
  getWorkspaceState: mocks.getWorkspace,
  setWorkspaceState: mocks.setWorkspace,
}));
import {
  localModRepairSessions,
  takePendingModRepair,
} from "../localModRepairSessions";
beforeEach(() => {
  vi.clearAllMocks();
});
it("persists a draft in the repair workspace and delivers navigation once even when its renderer is not ready", async () => {
  const workspacePath = "/isolated-mod-worktree";
  const draft = {
    requestId: "request",
    title: "Repair",
    prompt: "Inspect the exact revisions",
    workspacePath,
  };
  mocks.defaultModel.mockReturnValue("codex:gpt-5");
  mocks.getWorkspace.mockReturnValue({
    workspacePath,
    activeMode: "files",
    unrelated: "preserved",
  });
  mocks.findWindow.mockReturnValue(null);
  mocks.createWindow.mockReturnValue({
    isMinimized: () => false,
    show: mocks.show,
    focus: mocks.focus,
    webContents: { send: mocks.send },
  });
  await localModRepairSessions.create("session", draft);
  expect(mocks.create).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "session",
      workspaceId: workspacePath,
      metadata: { draftInput: draft.prompt, localModRepairRequest: "request" },
    })
  );
  await localModRepairSessions.open("session", workspacePath);
  expect(mocks.setWorkspace).toHaveBeenCalledWith(
    workspacePath,
    expect.objectContaining({ activeMode: "agent", unrelated: "preserved" })
  );
  expect(mocks.createWindow).toHaveBeenCalledWith(false, true, workspacePath);
  expect(takePendingModRepair("/other-project")).toBeNull();
  expect(takePendingModRepair(workspacePath)).toEqual({
    sessionId: "session",
    workspacePath,
  });
  expect(takePendingModRepair(workspacePath)).toBeNull();
  mocks.defaultModel.mockReturnValue(undefined);
  await expect(localModRepairSessions.create("another", draft)).rejects.toThrow(
    /default agent model/i
  );
  expect(mocks.create).toHaveBeenCalledTimes(1);
});
