// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "jotai";
import { afterEach, expect, it, vi } from "vitest";
import { store } from "@nimbalyst/runtime/store";
import type { TrackerRecord } from "@nimbalyst/runtime/core/TrackerRecord";
import { trackerItemsMapAtom } from "@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms";
import { TrackerResourceEditor } from "../TrackerResourceEditor";
import { activeWorkspacePathAtom } from "../../../store/atoms/openProjects";
import { selectedWorkstreamAtom } from "../../../store/atoms/sessions";
import { windowModeAtom } from "../../../store/atoms/windowMode";
import { initWorkstreamState } from "../../../store/atoms/workstreamState";

vi.mock("../../TrackerMode/TrackerItemDetail", () => ({
  TrackerItemDetail: ({ itemId, onLaunchSession }: { itemId: string; onLaunchSession?: (id: string) => void }) =>
    onLaunchSession ? <button onClick={() => onLaunchSession(itemId)}>Launch Session</button> : null,
}));

afterEach(cleanup);

// A tracker tab is the side window a tracker chip opens; it must offer the same
// "start a session for this item" as Tracker mode. In a worktree workstream the
// tab's folder is the worktree, so the session must still go to the project.
it("starts a session for the item in its project from a worktree's tracker tab", async () => {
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
  initWorkstreamState("/project");
  store.set(trackerItemsMapAtom, new Map([[item.id, item]]));
  store.set(activeWorkspacePathAtom, "/project");
  const invoke = vi.fn(async (channel: string, payload?: any) =>
    channel === "sessions:create" ? { success: true, id: payload.session.id } : { success: true });
  (window as any).electronAPI = { invoke };

  render(
    <Provider store={store}>
      <TrackerResourceEditor trackerItemId="task_1" workspacePath="/project_worktrees/fix" onClose={() => {}} />
    </Provider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Launch Session" }));

  await waitFor(() => expect(store.get(windowModeAtom)).toBe("agent"));
  const sessionId = store.get(selectedWorkstreamAtom("/project"))?.id;
  expect(invoke).toHaveBeenCalledWith("sessions:create", expect.objectContaining({ workspaceId: "/project" }));
  expect(invoke).toHaveBeenCalledWith("tracker:link-session", { trackerId: "task_1", sessionId });
  expect(invoke).toHaveBeenCalledWith("ai:saveDraftInput", sessionId, expect.stringContaining("Read overnight direction"), "/project");
});
