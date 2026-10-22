import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LocalModQueueDialog } from "../LocalModQueueDialog";
import type { ModQueueState } from "../../../../shared/localMods";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
