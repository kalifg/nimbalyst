// @vitest-environment node
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../../../../../scripts/local-mods/core.mjs";
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  get: vi.fn(),
  updateMetadata: vi.fn(),
  defaultModel: vi.fn(),
  getByPath: vi.fn(),
  createWorktree: vi.fn(),
  openSession: vi.fn(),
}));
vi.mock("@nimbalyst/runtime/storage/repositories/AISessionsRepository", () => ({
  AISessionsRepository: {
    create: mocks.create,
    get: mocks.get,
    updateMetadata: mocks.updateMetadata,
  },
}));
vi.mock("../../database/initialize", () => ({ getDatabase: () => ({}) }));
vi.mock("../WorktreeStore", () => ({
  createWorktreeStore: () => ({
    getByPath: mocks.getByPath,
    create: mocks.createWorktree,
  }),
}));
vi.mock("../NotificationService", () => ({
  notificationService: { openSession: mocks.openSession },
}));
vi.mock("../../utils/store", () => ({ getDefaultAIModel: mocks.defaultModel }));
import { localModRepairSessions } from "../localModRepairSessions";

let root: string, project: string, worktree: string;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nim-mod-repair-")));
  project = join(root, "nimbalyst");
  worktree = join(root, "nimbalyst-worktrees", "repair");
  await run("git", ["init", "-q", "-b", "main", project]);
  await run("git", [
    "-C",
    project,
    "-c",
    "user.name=Michael Dwyer",
    "-c",
    "user.email=mdwyer@michaelmdwyer.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  await run("git", ["-C", project, "worktree", "add", "-q", "-b", "MD/fix", worktree]);
});
afterAll(() => rm(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.defaultModel.mockReturnValue("codex:gpt-5");
  mocks.getByPath.mockResolvedValue(null);
});
const draft = () => ({
  requestId: "request",
  title: "Repair fix build",
  prompt: "Inspect the exact revisions",
  workspacePath: worktree,
});

it("files a repair session under the worktree's project, registering the worktree, with the prompt as its composer draft", async () => {
  await localModRepairSessions.create("session", draft());
  expect(mocks.createWorktree).toHaveBeenCalledWith(
    expect.objectContaining({
      path: worktree,
      projectPath: project,
      branch: "MD/fix",
      baseBranch: "main",
    })
  );
  const worktreeId = mocks.createWorktree.mock.calls[0][0].id;
  expect(mocks.create).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "session",
      workspaceId: project,
      worktreeId,
      metadata: { localModRepairRequest: "request" },
    })
  );
  expect(mocks.updateMetadata).toHaveBeenCalledWith("session", {
    draftInput: "Inspect the exact revisions",
  });
});

it("reuses a registered worktree and refuses an archived one", async () => {
  mocks.getByPath.mockResolvedValue({
    id: "wt-known",
    name: "repair",
    projectPath: project,
  });
  await localModRepairSessions.create("session", draft());
  expect(mocks.createWorktree).not.toHaveBeenCalled();
  expect(mocks.create).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId: project, worktreeId: "wt-known" })
  );
  mocks.getByPath.mockResolvedValue({
    id: "wt-known",
    name: "repair",
    projectPath: project,
    isArchived: true,
  });
  await expect(localModRepairSessions.create("other", draft())).rejects.toThrow(
    /restore the archived worktree repair/i
  );
  mocks.defaultModel.mockReturnValue(undefined);
  await expect(localModRepairSessions.create("another", draft())).rejects.toThrow(
    /default agent model/i
  );
});

it("opens a repair session in its project the way a notification click does", async () => {
  mocks.get.mockResolvedValue({
    id: "session",
    title: "Repair fix build",
    workspacePath: project,
    worktreeId: "wt-known",
  });
  await localModRepairSessions.open("session");
  expect(mocks.updateMetadata).not.toHaveBeenCalled();
  expect(mocks.openSession).toHaveBeenCalledWith({
    sessionId: "session",
    workspacePath: project,
    sourceLabel: "Repair fix build",
  });
  mocks.get.mockResolvedValue(null);
  await expect(localModRepairSessions.open("gone")).rejects.toThrow(
    /no longer exists/i
  );
});

it("moves a repair session filed under the bare worktree path into its project before opening it", async () => {
  mocks.getByPath.mockResolvedValue({
    id: "wt-known",
    name: "repair",
    projectPath: project,
  });
  mocks.get.mockResolvedValue({
    id: "session",
    title: "Repair fix build",
    workspacePath: worktree,
    metadata: { draftInput: "Inspect the exact revisions" },
  });
  await localModRepairSessions.open("session");
  expect(mocks.updateMetadata).toHaveBeenCalledWith("session", {
    workspaceId: project,
    worktreeId: "wt-known",
    draftInput: "Inspect the exact revisions",
  });
  expect(mocks.openSession).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "session", workspacePath: project })
  );
});
