import React from "react";
import {
  cleanup,
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LocalModQueueDialog } from "../LocalModQueueDialog";
import { LocalModBuildLog } from "../LocalModBuildLog";
import { LocalModRepairPanel } from "../LocalModRepairPanel";
import type { ModQueueState } from "../../../../shared/localMods";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("pauses the visible log while polling continues, renders output as text, and stops polling on close", async () => {
  vi.useFakeTimers();
  let version = "1",
    text = "<img src=x onerror=alert(1)>";
  const read = vi.fn(async () => ({
    requestId: "request",
    text,
    version,
    truncated: false,
  }));
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: { localModsLog: read },
  });
  const full = vi.fn();
  const view = render(
    <LocalModBuildLog requestId="request" phase="failed" onFullLog={full} />
  );
  await act(async () => {});
  const output = screen.getByLabelText("Read-only build output");
  expect(output.textContent).toBe(text);
  expect(output.querySelector("img")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Pause view" }));
  version = "2";
  text = "New conflict details";
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(output.textContent).not.toContain(text);
  expect(read).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
  expect(output.textContent).toBe(text);
  fireEvent.click(screen.getByRole("button", { name: "Open full log" }));
  expect(full).toHaveBeenCalledTimes(1);
  view.unmount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(read).toHaveBeenCalledTimes(2);
});

it("copies context without creating a session, then launches the edited draft and reopens its linked session", async () => {
  const { state } = bridge("failed");
  state.requestId = "failed-request";
  state.error = "git failed";
  const draft = {
    requestId: state.requestId,
    title: "Repair mod",
    prompt: "Exact revisions and log path",
    workspacePath: "/source/mod-worktree",
  };
  const prepare = vi.fn(async () => draft);
  const launch = vi.fn(async () => ({
    sessionId: "repair-session",
    workspacePath: draft.workspacePath,
  }));
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  Object.assign(window.electronAPI, {
    localModsRepairDraft: prepare,
    localModsLaunchRepair: launch,
  });
  render(<LocalModRepairPanel state={state} />);
  fireEvent.click(screen.getByRole("button", { name: "Copy repair context" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(draft.prompt));
  expect(launch).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Launch session to fix" })
  );
  await screen.findByRole("dialog", { name: "Prepare repair session" });
  fireEvent.change(
    screen.getByRole("textbox", { name: "Starting prompt · editable" }),
    { target: { value: "Edited repair request" } }
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Launch repair session" })
  );
  await waitFor(() =>
    expect(launch).toHaveBeenCalledWith({
      requestId: draft.requestId,
      title: draft.title,
      prompt: "Edited repair request",
    })
  );
  const reopen = await screen.findByRole("button", {
    name: "Open repair session",
  });
  fireEvent.click(reopen);
  await waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
  expect(
    screen.queryByRole("dialog", { name: "Prepare repair session" })
  ).toBeNull();
  expect(window.electronAPI.localModsCommand).not.toHaveBeenCalled();
});
function bridge(phase: ModQueueState["phase"] = "review") {
  const old = {
    branch: "MD/one",
    sha: "a".repeat(40),
    note: "Installed revision",
  };
  const updated = { ...old, sha: "b".repeat(40), note: "Updated mod" },
    fresh = { branch: "MD/new", sha: "c".repeat(40), note: "New mod" };
  const state: ModQueueState = {
    supported: true,
    phase,
    restartWhenIdle: phase === "waiting",
    artifact: phase === "waiting" ? "artifact" : undefined,
    selection:
      phase === "waiting"
        ? { base: "d".repeat(40), patches: [updated, fresh] }
        : undefined,
    selectionId: "selection-1",
    blockers: [],
    logAvailable: false,
    queue: {
      id: "queue-1",
      base: "d".repeat(40),
      installedBase: "d".repeat(40),
      installed: [old],
      available: [updated, fresh],
      removals: [],
      uninstalled: [],
    },
  };
  const localModsCommand = vi.fn(async () => ({
    ...state,
    phase: "approved" as const,
  }));
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: { localModsState: vi.fn(async () => state), localModsCommand },
  });
  return { state, localModsCommand };
}

it("submits the concrete queue selection and defaults to no idle restart", async () => {
  const api = bridge();
  render(<LocalModQueueDialog isOpen onClose={vi.fn()} />);
  const checkbox = await screen.findByRole("checkbox", { name: "Include One" });
  await waitFor(() =>
    expect((checkbox as HTMLInputElement).checked).toBe(true)
  );
  expect(
    (screen.getByTestId("local-mods-restart-idle") as HTMLInputElement).checked
  ).toBe(false);
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByTestId("local-mods-update"));
  await waitFor(() =>
    expect(api.localModsCommand).toHaveBeenCalledWith({
      action: "update",
      queueId: "queue-1",
      selected: ["MD/new"],
      restartWhenIdle: false,
    })
  );
});
it("removes installed mods into the uninstalled queue, approves their removal, and adds them back", async () => {
  const api = bridge();
  const queue = api.state.queue!;
  const gone = {
    branch: "MD/gone",
    sha: "e".repeat(40),
    status: "uninstalled-local",
  };
  const parked = {
    branch: "MD/parked",
    sha: "f".repeat(40),
    status: "uninstalled-open",
  };
  queue.installed.push(gone);
  queue.removals = [gone];
  queue.uninstalled = [gone, parked];
  render(<LocalModQueueDialog isOpen onClose={vi.fn()} />);
  const removal = await screen.findByRole("checkbox", { name: "Include Gone" });
  await waitFor(() =>
    expect((removal as HTMLInputElement).checked).toBe(true)
  );
  fireEvent.click(screen.getByTestId("local-mods-update"));
  await waitFor(() =>
    expect(api.localModsCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "update",
        selected: ["MD/one", "MD/new", "MD/gone"],
      })
    )
  );

  fireEvent.click(screen.getByRole("button", { name: /^Installed/ }));
  expect(screen.queryByRole("button", { name: "Remove Gone" })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Remove One" }));
  await waitFor(() =>
    expect(api.localModsCommand).toHaveBeenCalledWith({
      action: "remove",
      branch: "MD/one",
    })
  );
  fireEvent.click(screen.getByRole("button", { name: /^Uninstalled/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Add back Parked" }));
  await waitFor(() =>
    expect(api.localModsCommand).toHaveBeenCalledWith({
      action: "restore",
      branch: "MD/parked",
    })
  );
});
it("dismisses a stopped update unless it still has a recovery app", async () => {
  const api = bridge("failed");
  api.state.requestId = "failed-request";
  api.state.recoveryAvailable = true;
  const view = render(<LocalModQueueDialog isOpen onClose={vi.fn()} />);
  await screen.findByRole("button", { name: "Show recovery app" });
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  view.unmount();

  api.state.recoveryAvailable = false;
  render(<LocalModQueueDialog isOpen onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
  await waitFor(() =>
    expect(api.localModsCommand).toHaveBeenCalledWith({ action: "dismiss" })
  );
});
it("idle restart is explicit per request and cancel revokes a pending restart", async () => {
  const api = bridge();
  const view = render(<LocalModQueueDialog isOpen onClose={vi.fn()} />);
  await screen.findByRole("checkbox", { name: "Include One" });
  fireEvent.click(screen.getByTestId("local-mods-restart-idle"));
  fireEvent.click(screen.getByTestId("local-mods-update"));
  await waitFor(() =>
    expect(api.localModsCommand).toHaveBeenCalledWith(
      expect.objectContaining({ action: "update", restartWhenIdle: true })
    )
  );
  view.unmount();
  const waiting = bridge("waiting");
  render(<LocalModQueueDialog isOpen onClose={vi.fn()} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Cancel restart" })
  );
  await waitFor(() =>
    expect(waiting.localModsCommand).toHaveBeenCalledWith({ action: "cancel" })
  );
});
it("lists what blocks a ready restart and forces it only after confirmation and when nothing must be resolved first", async () => {
  const api = bridge("waiting");
  api.state.blockers = [
    { reason: "2 active agents", forceable: true },
    { reason: "Unsaved edits", forceable: false },
  ];
  const view = render(<LocalModQueueDialog isOpen onClose={vi.fn()} />);
  const panel = await screen.findByTestId("local-mods-blockers");
  expect(panel.textContent).toContain("2 active agents");
  expect(
    (screen.getByRole("button", { name: "Force restart…" }) as HTMLButtonElement)
      .disabled
  ).toBe(true);
  view.unmount();
  api.state.blockers = [{ reason: "2 active agents", forceable: true }];
  render(<LocalModQueueDialog isOpen onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Force restart…" }));
  expect(api.localModsCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Force restart now" }));
  await waitFor(() =>
    expect(api.localModsCommand).toHaveBeenCalledWith({
      action: "install",
      selectionId: "selection-1",
      restartWhenIdle: false,
      force: true,
    })
  );
});
