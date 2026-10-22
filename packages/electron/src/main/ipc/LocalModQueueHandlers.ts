import { app, BrowserWindow, shell } from "electron";
import { readFile, access } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { getSessionStateManager } from "@nimbalyst/runtime/ai/server/SessionStateManager";
import {
  LocalModQueueService,
  acknowledgeLocalModLaunch,
} from "../services/LocalModQueueService";
import { dirtyEditorRegistry } from "../services/DirtyEditorRegistry";
import { getTerminalSessionManager } from "../services/TerminalSessionManager";
import { getQueuedPromptsStore } from "../services/RepositoryManager";
import { getSessionsWithPendingPrompt } from "../services/ai/pendingPromptPersistence";
import {
  localModWorkInFlight,
  withLocalModWork,
} from "../services/localModHandoff";
import {
  localModRepairSessions,
  takePendingModRepair,
} from "../services/localModRepairSessions";
import { safeHandle } from "../utils/ipcRegistry";
import { windowStates, getWindowIdForWindow } from "../window/windowState";
import { run } from "../../../../../scripts/local-mods/core.mjs";
import type {
  ModCommand,
  ModSelection,
  ModRepairInput,
} from "../../shared/localMods";

let service: LocalModQueueService | undefined;
const stateDirectory = () =>
  join(
    process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
    "nimbalyst-update"
  );
const readInstalled = async (): Promise<ModSelection> =>
  JSON.parse(
    await readFile(join(process.resourcesPath, "build-patches.json"), "utf8")
  );

async function activity(ownRequestId?: string): Promise<string[]> {
  const blockers: string[] = [];
  const agents = getSessionStateManager().getRunningSessionIds().length;
  if (agents) blockers.push(`${agents} active agent${agents === 1 ? "" : "s"}`);
  const pending = (await getQueuedPromptsStore().listSessionIdsWithPending())
    .length;
  if (pending) blockers.push(`${pending} session queues waiting to run`);
  if (getSessionsWithPendingPrompt().length)
    blockers.push("An agent is waiting for a response");
  const terminals = getTerminalSessionManager().getLocalModBusyTerminalCount();
  if (terminals)
    blockers.push(
      `${terminals} busy or unverified terminals (finish commands or close terminals)`
    );
  if (dirtyEditorRegistry.getDirtyCount()) blockers.push("Unsaved edits");
  if (localModWorkInFlight()) blockers.push("Work is starting or finishing");
  try {
    const lock = join(stateDirectory(), "lock");
    await access(lock);
    const owner = await readFile(join(lock, "mod-queue-owner"), "utf8").catch(
      () => ""
    );
    if (!ownRequestId || owner !== ownRequestId)
      blockers.push("A local build or installation is running");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const processes = await run("/bin/ps", ["-axo", "uid=,command="]);
  const uid = String(process.getuid!());
  if (
    processes.split("\n").some((line) => {
      const match = line.trim().match(/^(\d+)\s+(.*)$/);
      return (
        match?.[1] === uid &&
        /(?:^|[\s/])(?:nimbalyst-update|electron-builder|vitest|tsc)(?:\s|$)|(?:pnpm|npm)\s+(?:run\s+)?(?:build|typecheck|test)(?:[\s:]|$)|vite\s+build/.test(
          match[2]
        )
      );
    })
  )
    blockers.push("A build or validation command is still running");
  return blockers;
}

export async function registerLocalModQueueHandlers(): Promise<void> {
  const home = homedir();
  service = new LocalModQueueService({
    home,
    stateDirectory: stateDirectory(),
    repo: join(home, "src/nimbalyst"),
    manifest: join(home, "agent-notes/nimbalyst-patches.tsv"),
    worker: app.isPackaged
      ? join(process.resourcesPath, "local-mods/worker.mjs")
      : join(app.getAppPath(), "../../scripts/local-mods/worker.mjs"),
    supported:
      app.isPackaged &&
      process.platform === "darwin" &&
      app.getPath("exe") ===
        join(home, "Applications/Nimbalyst.app/Contents/MacOS/Nimbalyst"),
    readInstalled,
    repairSessions: localModRepairSessions,
    activity,
    freeze: () => {
      const windows = BrowserWindow.getAllWindows().filter(
        (w) => !w.isDestroyed()
      );
      windows.forEach((w) => w.setEnabled(false));
      return () =>
        windows.forEach((w) => {
          if (!w.isDestroyed()) w.setEnabled(true);
        });
    },
    quit: () => app.quit(),
  });
  safeHandle("local-mods:state", async () => {
    if (
      ["review", "approved", "current", "stale", "canceled", "failed"].includes(
        service!.state.phase
      )
    )
      await service!.refresh();
    return service!.state;
  });
  safeHandle("local-mods:log-tail", (_event, requestId: string) =>
    service!.readLog(requestId)
  );
  safeHandle("local-mods:repair-draft", (_event, requestId: string) =>
    service!.prepareRepair(requestId)
  );
  safeHandle(
    "local-mods:repair-launch",
    withLocalModWork(async (_event, input: ModRepairInput) =>
      service!.launchRepair(input)
    )
  );
  safeHandle("local-mods:repair-pending", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const id = window && getWindowIdForWindow(window);
    const workspace =
      id != null ? windowStates.get(id)?.workspacePath : undefined;
    return workspace ? takePendingModRepair(workspace) : null;
  });
  safeHandle("local-mods:command", async (_event, command: ModCommand) => {
    if (command?.action === "recovery") {
      const path = service!.recoveryPath();
      if (path) shell.showItemInFolder(path);
      return service!.state;
    }
    if (command?.action === "log") {
      const path = service!.logPath();
      if (path) await shell.openPath(path);
      return service!.state;
    }
    return service!.command(command);
  });
  safeHandle("local-mods:open", () => {
    const windows = BrowserWindow.getAllWindows().filter((w) => {
      const id = getWindowIdForWindow(w);
      return id !== null && !!windowStates.get(id)?.workspacePath;
    });
    const target = windows[0];
    if (!target) throw new Error("Open a project window to manage local mods.");
    target.show();
    target.focus();
    target.webContents.send("open-navigation-dialog", "local-mod-queue");
  });
  await service.initialize();
}
export async function acknowledgeLocalModBoot(): Promise<void> {
  if (process.argv.includes("--local-mods-receipt"))
    await acknowledgeLocalModLaunch(
      homedir(),
      stateDirectory(),
      await readInstalled(),
      process.argv
    );
}
