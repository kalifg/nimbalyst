import { randomUUID } from "node:crypto";
import { readFile, rm, access } from "node:fs/promises";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  identity,
  createSelection,
  readQueue,
  writeJson,
  validateBundle,
  verifyManifest,
  run,
} from "../../../../../scripts/local-mods/core.mjs";
import type {
  ModCommand,
  ModQueueState,
  ModSelection,
} from "../../shared/localMods";
import { acquireLocalModHandoff } from "./localModHandoff";

export interface LocalModRequest {
  id: string;
  queueId: string;
  selection: ModSelection;
  previousManifest: ModSelection;
  repo: string;
  worktree: string;
  staged: string;
  app: string;
  appsDirectory: string;
  previous: string;
  artifact?: string;
  parentPid?: number;
  installToken?: string;
}
interface Options {
  home: string;
  stateDirectory: string;
  repo: string;
  manifest: string;
  worker: string;
  supported: boolean;
  readInstalled: () => Promise<ModSelection>;
  activity: (ownRequestId?: string) => Promise<string[]>;
  freeze: () => () => void;
  quit: () => void;
}

export class LocalModQueueService {
  state: ModQueueState;
  private request?: LocalModRequest;
  private child?: ChildProcess;
  private autoInstall = false;
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private commandBusy = false;
  private preparingInstall = false;
  private restore?: () => void;
  private root: string;
  private initialized = false;
  constructor(private options: Options) {
    this.root = join(options.stateDirectory, "mod-queue");
    this.state = {
      supported: options.supported,
      phase: "review",
      restartWhenIdle: false,
      blockers: [],
      logAvailable: false,
    };
  }
  private getPhase(): ModQueueState["phase"] {
    return this.state.phase;
  }
  private requestPath() {
    return join(this.root, this.request!.id, "request.json");
  }
  private async status() {
    return JSON.parse(
      await readFile(join(this.root, this.request!.id, "status.json"), "utf8")
    );
  }
  async initialize(): Promise<void> {
    if (this.initialized || !this.options.supported) return;
    this.initialized = true;
    try {
      const { id } = JSON.parse(
        await readFile(join(this.root, "active.json"), "utf8")
      );
      if (!/^[a-f0-9-]{36}$/.test(id))
        throw new Error("Invalid local update request.");
      const request = JSON.parse(
        await readFile(join(this.root, id, "request.json"), "utf8")
      ) as LocalModRequest;
      // Resuming a build never restores permission to install or restart.
      this.request = request;
      await rm(join(this.root, id, "install-consent.json"), { force: true });
      const saved = await this.status();
      this.state = {
        ...this.state,
        phase:
          saved.phase === "current"
            ? "current"
            : saved.phase === "restarting"
            ? "restarting"
            : saved.phase === "approved"
            ? "approved"
            : saved.phase === "ready"
            ? "canceled"
            : "failed",
        error: ["approved", "restarting", "ready", "current"].includes(
          saved.phase
        )
          ? undefined
          : "A previous update stopped. Review its log before retrying.",
        selection: request.selection,
        selectionId: identity(request.selection),
        artifact: saved.artifact || request.artifact,
        logAvailable: saved.phase !== "approved",
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.state.error = String(error);
    }
    await this.refresh();
    this.timer = setInterval(() => {
      void this.poll();
    }, 5000);
    this.timer.unref();
  }
  async refresh(ownRequestId?: string): Promise<ModQueueState> {
    if (!this.options.supported) return this.state;
    try {
      const queue = await readQueue(
        this.options.repo,
        this.options.manifest,
        await this.options.readInstalled()
      );
      if (
        this.request &&
        this.request.queueId !== queue.id &&
        !["installing", "restarting", "current", "failed", "canceled"].includes(
          this.state.phase
        )
      ) {
        if (["rebuilding", "validating"].includes(this.state.phase))
          this.child?.kill("SIGTERM");
        this.autoInstall = false;
        this.state.restartWhenIdle = false;
        this.state.phase = "stale";
        this.state.error =
          "The queue, revisions, or source base changed. Review and approve again.";
      }
      this.state.queue = queue;
      if (this.request) {
        try {
          await access(this.request.previous);
          this.state.recoveryAvailable = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          this.state.recoveryAvailable = false;
        }
      }
      try {
        await access(
          join(this.options.home, "Applications/.Nimbalyst.app.staged")
        );
        this.state.legacyStaged = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.state.legacyStaged = false;
      }
      this.state.blockers = await this.options.activity(ownRequestId);
    } catch (error) {
      this.state.error = String(error);
      this.state.blockers = ["Activity or queue information is unavailable"];
    }
    return this.state;
  }
  async command(input: ModCommand): Promise<ModQueueState> {
    if (!input || typeof input !== "object")
      throw new Error("An update action is required.");
    if (input.action === "cancel") {
      if (["installing", "restarting"].includes(this.state.phase))
        throw new Error("Installation has already begun.");
      this.autoInstall = false;
      this.state.restartWhenIdle = false;
      this.child?.kill("SIGTERM");
      this.state.phase = "canceled";
      if (this.request)
        await rm(join(this.root, this.request.id, "install-consent.json"), {
          force: true,
        });
      return this.state;
    }
    if (!this.options.supported)
      throw new Error(
        "Local mod updates are available only in Michael’s installed macOS build."
      );
    if (this.commandBusy || this.preparingInstall)
      throw new Error("Another update action is in progress.");
    this.commandBusy = true;
    try {
      if (input.action === "refresh") {
        if (
          ["rebuilding", "validating", "installing", "restarting"].includes(
            this.state.phase
          )
        )
          throw new Error("An update is already in progress.");
        // Fetch in the source repository, never change its checkout or live manifest.
        await run("git", ["-C", this.options.repo, "fetch", "origin", "main"]);
        await run("git", ["-C", this.options.repo, "fetch", "fork"]);
        return await this.refresh();
      }
      if (input.action === "approve" || input.action === "update") {
        if (
          ["rebuilding", "validating", "installing", "restarting"].includes(
            this.state.phase
          )
        )
          throw new Error("An update is already in progress.");
        await this.refresh();
        const queue = this.state.queue;
        if (
          !queue ||
          (this.state.error &&
            this.state.blockers.includes(
              "Activity or queue information is unavailable"
            ))
        )
          throw new Error(this.state.error || "Queue unavailable.");
        if (input.queueId !== queue.id)
          throw new Error(
            "The queue changed. Refresh and approve the current revisions."
          );
        if (
          this.child &&
          this.child.exitCode === null &&
          this.child.signalCode === null
        )
          throw new Error(
            "The previous worker is still finishing. Try again once it stops."
          );
        const selection = createSelection(queue, input.selected);
        const id = randomUUID(),
          appsDirectory = join(this.options.home, "Applications");
        this.request = {
          id,
          queueId: queue.id,
          selection,
          previousManifest: {
            base: queue.installedBase,
            patches: queue.installed,
          },
          repo: this.options.repo,
          worktree: join(
            this.options.home,
            "src/nimbalyst-worktrees",
            "mod-queue-build-" + id
          ),
          appsDirectory,
          app: join(appsDirectory, "Nimbalyst.app"),
          staged: join(appsDirectory, ".Nimbalyst.mod-queue", id, "build.app"),
          previous: join(
            appsDirectory,
            ".Nimbalyst.mod-queue",
            id,
            "previous.app"
          ),
        };
        this.state = {
          ...this.state,
          selection,
          selectionId: identity(selection),
          phase: "approved",
          restartWhenIdle:
            input.action === "update" && input.restartWhenIdle === true,
          artifact: undefined,
          error: undefined,
          logAvailable: false,
        };
        this.autoInstall = input.action === "update";
        await writeJson(this.requestPath(), this.request);
        await writeJson(join(this.root, "active.json"), { id });
        await writeJson(join(this.root, id, "status.json"), {
          phase: "approved",
        });
        if (input.action === "update") {
          this.state.phase = "rebuilding";
          this.state.logAvailable = true;
          await this.launch("build");
        }
      } else if (input.action === "install") {
        if (
          !this.request ||
          !this.state.artifact ||
          !["ready", "waiting", "canceled"].includes(this.state.phase) ||
          input.selectionId !== this.state.selectionId
        )
          throw new Error("No verified approved build is ready.");
        this.state.restartWhenIdle = input.restartWhenIdle === true;
        this.autoInstall = true;
        this.state.phase = "ready";
        await this.tryInstall();
      } else throw new Error("Unknown local update action.");
      return this.state;
    } catch (error) {
      this.autoInstall = false;
      this.state.restartWhenIdle = false;
      this.state.phase = "failed";
      this.state.error = String(error);
      throw error;
    } finally {
      this.commandBusy = false;
    }
  }
  private async launch(mode: "build" | "install"): Promise<void> {
    const nvm = join(this.options.home, ".nvm/nvm.sh");
    await access(nvm);
    this.child = spawn(
      "/bin/bash",
      [
        "-c",
        '. "$1" && nvm use --silent 24 >/dev/null && exec node "$2" "$3" "$4"',
        "nimbalyst-local-mods",
        nvm,
        this.options.worker,
        mode,
        this.requestPath(),
      ],
      { detached: true, stdio: "ignore" }
    );
    const child = this.child;
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  }
  private async poll(): Promise<void> {
    if (
      this.polling ||
      this.commandBusy ||
      !["rebuilding", "validating", "ready", "waiting", "restarting"].includes(
        this.state.phase
      )
    )
      return;
    this.polling = true;
    try {
      if (
        this.request &&
        ["rebuilding", "validating", "restarting"].includes(this.state.phase)
      ) {
        const status = await this.status().catch(() => null);
        if (status) {
          if (status.phase === "failed") {
            this.state.phase = "failed";
            this.state.error = status.error;
            this.autoInstall = false;
          } else if (
            ["rebuilding", "validating", "ready", "current"].includes(
              status.phase
            )
          ) {
            this.state.phase = status.phase;
            this.state.artifact = status.artifact;
            if (status.phase === "current") {
              this.state.error = undefined;
              this.state.restartWhenIdle = false;
            }
          }
        }
        if (
          this.child &&
          (this.child.exitCode !== null || this.child.signalCode !== null) &&
          (!status || !["ready", "current", "failed"].includes(status.phase))
        )
          throw new Error(
            "The update worker did not start. Check Node 24 and pnpm."
          );
      }
      await this.refresh();
      if (this.autoInstall && ["ready", "waiting"].includes(this.state.phase))
        await this.tryInstall();
    } catch (error) {
      this.state.error = String(error);
      this.autoInstall = false;
      if (!["installing", "restarting"].includes(this.state.phase))
        this.state.phase = "failed";
    } finally {
      this.polling = false;
    }
  }
  private async tryInstall(): Promise<void> {
    if (!this.request || !this.state.artifact || !this.autoInstall) return;
    if (this.preparingInstall) return;
    this.preparingInstall = true;
    try {
      await this.refresh();
      if (this.getPhase() === "stale") return;
      if (this.state.blockers.length) {
        this.state.phase = this.state.restartWhenIdle ? "waiting" : "ready";
        if (!this.state.restartWhenIdle) this.autoInstall = false;
        return;
      }
      const artifact = await validateBundle(
        this.request.staged,
        this.request.selection
      );
      if (artifact !== this.state.artifact) {
        this.state.phase = "stale";
        this.state.error =
          "The verified build changed. Review and rebuild before installing.";
        this.autoInstall = false;
        this.state.restartWhenIdle = false;
        return;
      }
      // Cancellation and activity may arrive while the bundle is being hashed.
      if (!this.autoInstall) return;
      await this.refresh();
      if (this.getPhase() === "stale" || !this.autoInstall) return;
      if (this.state.blockers.length) {
        this.state.phase = "waiting";
        if (!this.state.restartWhenIdle) this.autoInstall = false;
        return;
      }
      const release = acquireLocalModHandoff();
      if (!release) {
        this.state.phase = "waiting";
        return;
      }
      let unfreeze = () => {};
      this.restore = () => {
        release();
        unfreeze();
        this.restore = undefined;
      };
      this.state.phase = "preparing";
      const consent = join(this.root, this.request.id, "install-consent.json");
      try {
        this.request.artifact = artifact;
        this.request.parentPid = process.pid;
        this.request.installToken = randomUUID();
        await writeJson(this.requestPath(), this.request);
        await writeJson(consent, {
          id: this.request.id,
          artifact,
          token: this.request.installToken,
          expiresAt: Date.now() + 5 * 60_000,
        });
        await this.launch("install");
        // Wait for the independent installer to acquire its lock and validate.
        for (let i = 0; i < 300; i++) {
          const status = await this.status();
          if (status.phase === "failed") throw new Error(status.error);
          if (status.handoffReady) break;
          if (i === 299)
            throw new Error(
              "Installer did not become ready; your current app was preserved."
            );
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        await this.refresh(this.request.id);
        if (
          this.getPhase() === "stale" ||
          !this.autoInstall ||
          this.state.blockers.length
        ) {
          await rm(consent, { force: true });
          this.restore?.();
          if (this.autoInstall && this.getPhase() !== "stale") {
            this.state.phase = this.state.restartWhenIdle ? "waiting" : "ready";
            this.autoInstall = this.state.restartWhenIdle;
          }
          return;
        }
        this.autoInstall = false;
        unfreeze = this.options.freeze();
        this.state.phase = "installing";
        this.options.quit();
        setTimeout(() => {
          void rm(consent, { force: true }).then(() => {
            this.restore?.();
            this.state.phase = "failed";
            this.state.error =
              "The app did not close safely. Nothing was installed.";
          });
        }, 175_000).unref();
      } catch (error) {
        await rm(consent, { force: true });
        this.restore?.();
        this.autoInstall = false;
        this.state.restartWhenIdle = false;
        if (this.getPhase() !== "canceled") {
          this.state.phase = "failed";
          this.state.error = String(error);
        }
      }
    } finally {
      this.preparingInstall = false;
    }
  }
  recoveryPath(): string | undefined {
    return this.state.recoveryAvailable ? this.request?.previous : undefined;
  }
  logPath(): string | undefined {
    return this.request && join(this.root, this.request.id, "update.log");
  }
  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.restore?.();
  }
}

export async function acknowledgeLocalModLaunch(
  home: string,
  stateDirectory: string,
  installed: ModSelection,
  argv: string[]
): Promise<void> {
  const index = argv.indexOf("--local-mods-receipt");
  if (index < 0) return;
  const path = argv[index + 1],
    root = join(stateDirectory, "mod-queue");
  if (!path || !path.startsWith(root + "/"))
    throw new Error("Invalid local update receipt path.");
  const request = JSON.parse(await readFile(path, "utf8")) as LocalModRequest;
  if (
    !/^[a-f0-9-]{36}$/.test(request.id) ||
    path !== join(root, request.id, "request.json") ||
    request.app !== join(home, "Applications/Nimbalyst.app")
  )
    throw new Error("Invalid local update request.");
  const recovery = argv.includes("--local-mods-recovery");
  verifyManifest(
    installed,
    recovery ? request.previousManifest : request.selection
  );
  await writeJson(join(root, request.id, "launch-ok.json"), {
    id: request.id,
    recovery,
  });
}
