// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "jotai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { store } from "@nimbalyst/runtime/store";
import type { TrackerRecord } from "@nimbalyst/runtime/core/TrackerRecord";
import { trackerItemsMapAtom } from "@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms";
import { TrackerResourceEditor } from "../TrackerResourceEditor";
import { activeWorkspacePathAtom } from "../../../store/atoms/openProjects";
import { selectedWorkstreamAtom } from "../../../store/atoms/sessions";
import { windowModeAtom } from "../../../store/atoms/windowMode";
import { developerFeatureSettingsAtom } from "../../../store/atoms/appSettings";
import { initWorkstreamState } from "../../../store/atoms/workstreamState";

vi.mock("../../TrackerMode/TrackerItemDetail", () => ({
  TrackerItemDetail: ({ itemId, onLaunchSession, onLaunchWorktree }: {
    itemId: string;
    onLaunchSession?: (id: string) => void;
    onLaunchWorktree?: (id: string) => void;
  }) => (
    <>
      {onLaunchSession && <button onClick={() => onLaunchSession(itemId)}>Launch Session</button>}
      {onLaunchWorktree && <button onClick={() => onLaunchWorktree(itemId)}>Launch Worktree</button>}
    </>
  ),
}));

const item = {
  id: "task_1",
  primaryType: "task",
  typeTags: ["task"],
  source: "native",
  archived: false,
  syncStatus: "local",
  fields: { title: "Read overnight direction", status: "to-do" },
  system: { workspace: "/project", createdAt: "2026-10-30T00:00:00.000Z", updatedAt: "2026-10-30T00:00:00.000Z" },
} as unknown as TrackerRecord;

const developerDefaults = store.get(developerFeatureSettingsAtom);

const invoke = vi.fn(async (channel: string, ...args: any[]) => {
  switch (channel) {
    case "sessions:create": return { success: true, id: args[0].session.id };
    case "git:is-repo": return { success: true, isRepo: true };
    case "git:branches": return { branches: ["main"], current: "main" };
    case "worktree:resolve-default-base": return { success: true, resolved: {
      ref: "refs/remotes/origin/stable", displayRef: "origin/stable", source: "remote-default",
    } };
    case "worktree:create": return { success: true, worktree: { id: "wt_1", name: "task-1-read-overnight-direction", path: "/project_worktrees/task-1" } };
    default: return { success: true };
  }
});

beforeEach(() => {
  initWorkstreamState("/project");
  store.set(trackerItemsMapAtom, new Map([[item.id, item]]));
  store.set(activeWorkspacePathAtom, "/project");
  store.set(developerFeatureSettingsAtom, developerDefaults);
  invoke.mockClear();
  (window as any).electronAPI = { invoke };
});

afterEach(cleanup);

// In a worktree workstream the tab's folder is the worktree; the item and the
// sessions it starts belong to the project.
function renderWorktreeTab() {
  render(
    <Provider store={store}>
      <TrackerResourceEditor trackerItemId="task_1" workspacePath="/project_worktrees/fix" onClose={() => {}} />
    </Provider>
  );
}

// A tracker tab is the side window a tracker chip opens; it must offer the same
// "start a session for this item" as Tracker mode.
it("starts a session for the item in its project from a worktree's tracker tab", async () => {
  renderWorktreeTab();
  fireEvent.click(screen.getByRole("button", { name: "Launch Session" }));

  await waitFor(() => expect(store.get(windowModeAtom)).toBe("agent"));
  const sessionId = store.get(selectedWorkstreamAtom("/project"))?.id;
  expect(invoke).toHaveBeenCalledWith("sessions:create", expect.objectContaining({ workspaceId: "/project" }));
  expect(invoke).toHaveBeenCalledWith("tracker:link-session", { trackerId: "task_1", sessionId });
  expect(invoke).toHaveBeenCalledWith("ai:saveDraftInput", sessionId, expect.stringContaining("Read overnight direction"), "/project");
});

it("starts a linked worktree session for the item from its tracker tab", async () => {
  const settings = store.get(developerFeatureSettingsAtom);
  store.set(developerFeatureSettingsAtom, {
    developerMode: true,
    developerFeatures: { ...settings.developerFeatures, worktrees: true },
  });
  renderWorktreeTab();

  fireEvent.click(await screen.findByRole("button", { name: "Launch Worktree" }));
  const create = await screen.findByTestId("worktree-base-branch-create");
  await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(create);

  await waitFor(() => expect(store.get(windowModeAtom)).toBe("agent"));
  const selected = store.get(selectedWorkstreamAtom("/project"));
  expect(selected?.type).toBe("worktree");
  expect(invoke).toHaveBeenCalledWith("worktree:resolve-default-base", "/project", "/project");
  expect(invoke).toHaveBeenCalledWith("worktree:create", "/project", expect.objectContaining({
    baseBranch: "origin/stable",
    name: "task-1-read-overnight-direction",
  }));
  expect(invoke).toHaveBeenCalledWith("tracker:link-session", { trackerId: "task_1", sessionId: selected?.id });
  expect(screen.queryByTestId("worktree-base-branch-picker")).toBeNull();
});

it("does not offer a worktree launch when worktrees are unavailable", () => {
  renderWorktreeTab();
  expect(screen.queryByRole("button", { name: "Launch Worktree" })).toBeNull();
});
