import { expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), sub: vi.fn() }));
vi.mock("@nimbalyst/runtime/store", () => ({ store: mocks }));
vi.mock("../../atoms/openProjects", () => ({
  activeWorkspacePathAtom: "workspace",
}));
vi.mock("../../atoms/windowMode", () => ({ setWindowModeAtom: "mode" }));
vi.mock("../../actions/sessionHistoryActions", () => ({
  openSessionInTabActionAtom: "open",
}));
import { initLocalModRepairListeners } from "../localModRepairListeners";
it("waits for workspace hydration before consuming and opening the repair draft", async () => {
  let workspace: string | null = null;
  mocks.get.mockImplementation(() => workspace);
  let hydrate!: () => void;
  const unsubscribe = vi.fn();
  mocks.sub.mockImplementation((_atom, callback) => {
    hydrate = callback;
    return unsubscribe;
  });
  const pending = vi.fn(async () => ({
    sessionId: "repair",
    workspacePath: "/mod",
  }));
  const off = vi.fn();
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: { localModsPendingRepair: pending, on: vi.fn(() => off) },
  });
  const cleanup = initLocalModRepairListeners();
  expect(pending).not.toHaveBeenCalled();
  workspace = "/mod";
  hydrate();
  await vi.waitFor(() =>
    expect(mocks.set).toHaveBeenCalledWith("open", "repair")
  );
  expect(mocks.set).toHaveBeenCalledWith("mode", "agent");
  cleanup();
  hydrate();
  expect(pending).toHaveBeenCalledTimes(1);
  expect(off).toHaveBeenCalled();
  expect(unsubscribe).toHaveBeenCalled();
});
