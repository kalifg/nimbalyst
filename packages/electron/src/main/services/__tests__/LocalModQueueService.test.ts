// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalModQueueService } from "../LocalModQueueService";
import * as core from "../../../../../../scripts/local-mods/core.mjs";
import type { BundleFs } from "../../../../../../scripts/local-mods/core.mjs";
import type { ModBlocker, ModSelection } from "../../../shared/localMods";

const disposers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of disposers.splice(0)) await fn();
});
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "nim-mod-queue-service-"));
  disposers.push(() => rm(home, { recursive: true, force: true }));
  const repo = join(home, "repo"),
    manifest = join(home, "patches.tsv"),
    stateDirectory = join(home, "state/nimbalyst-update");
  await mkdir(repo);
  const git = (...args: string[]) => core.run("git", ["-C", repo, ...args]);
  await git("init", "-b", "main");
  await git(
    "-c",
    "user.name=Michael Dwyer",
    "-c",
    "user.email=mdwyer@michaelmdwyer.com",
    "commit",
    "--allow-empty",
    "-m",
    "initial"
  );
  const old = await git("rev-parse", "HEAD");
  await git(
    "-c",
    "user.name=Michael Dwyer",
    "-c",
    "user.email=mdwyer@michaelmdwyer.com",
    "commit",
    "--allow-empty",
    "-m",
    "new revision"
  );
  const latest = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/remotes/origin/main", old);
  await git("update-ref", "refs/heads/MD/one", latest);
  await writeFile(manifest, "MD/one\t-\t-\tlocal\tUseful mod\n");
  const installed: ModSelection = {
    base: old.slice(0, 9),
    patches: [{ branch: "MD/one", sha: old.slice(0, 9) }],
  };
  const quit = vi.fn(),
    freeze = vi.fn(() => vi.fn()),
    activity = vi.fn(async () => [] as ModBlocker[]);
  const options = {
    home,
    stateDirectory,
    repo,
    manifest,
    worker: "",
    supported: true,
    readInstalled: async () => installed,
    activity,
    freeze,
    quit,
  };
  const service = new LocalModQueueService(options);
  disposers.unshift(() => service.dispose());
  await service.initialize();
  expect(service.state.error).toBeUndefined();
  const readRequest = async () => {
    const { id } = JSON.parse(
      await readFile(join(stateDirectory, "mod-queue/active.json"), "utf8")
    );
    const root = join(stateDirectory, "mod-queue", id);
    return {
      root,
      request: JSON.parse(await readFile(join(root, "request.json"), "utf8")),
    };
  };
  const worker = vi
    .spyOn(
      service as unknown as { launch: (mode: string) => Promise<void> },
      "launch"
    )
    .mockImplementation(async (mode) => {
      const { root } = await readRequest();
      await core.writeJson(
        join(root, "status.json"),
        mode === "build"
          ? { phase: "ready", artifact: "approved-artifact" }
          : { phase: "installing", handoffReady: true }
      );
    });
  const tick = () =>
    (service as unknown as { poll: () => Promise<void> }).poll();
  return {
    home,
    git,
    old,
    latest,
    service,
    options,
    worker,
    tick,
    quit,
    activity,
    readRequest,
  };
}

describe("local mod requests", () => {
  it("bounds log tails, rejects stale requests, and reopens one durable repair draft without restarting the update", async () => {
    const t = await setup();
    await t.service.command({
      action: "update",
      queueId: t.service.state.queue!.id,
      selected: ["MD/one"],
    });
    const { root, request } = await t.readRequest();
    const failure = {
      stage: "compose",
      mod: request.selection.patches[0],
      conflicts: ["file.txt"],
      command: ["git", "merge", "--no-ff", "--no-edit", t.latest],
      error: "merge failed",
    };
    await core.writeJson(join(root, "status.json"), {
      phase: "failed",
      error: failure.error,
      failure,
    });
    await t.tick();
    await writeFile(
      join(root, "update.log"),
      "old line\n".repeat(20000) +
        "\u001b[31m<script>conflict</script>\u001b[0m\n"
    );
    const tail = await t.service.readLog(request.id);
    expect(tail.truncated).toBe(true);
    expect(tail.text.split("\n").length).toBeLessThanOrEqual(201);
    expect(tail.text).toContain("<script>conflict</script>");
    expect(tail.text).not.toContain("\u001b");
    await expect(t.service.readLog("../another-request")).rejects.toThrow(
      /changed/i
    );
    const sessions = new Set<string>();
    const create = vi.fn(async (id: string) => {
      sessions.add(id);
    });
    const open = vi.fn(async () => {});
    Object.assign(t.options, {
      repairSessions: {
        create,
        exists: async (id: string) => sessions.has(id),
        open,
      },
    });
    const draft = await t.service.prepareRepair(request.id);
    expect(draft.prompt).toContain(t.latest);
    expect(draft.prompt).toContain("file.txt");
    expect(draft.workspacePath).not.toBe(t.options.repo);
    expect(draft.workspacePath).not.toBe(request.worktree);
    const input = {
      requestId: request.id,
      title: draft.title,
      prompt: draft.prompt,
    };
    const [first, second] = await Promise.all([
      t.service.launchRepair(input),
      t.service.launchRepair(input),
    ]);
    expect(first.sessionId).toBe(second.sessionId);
    expect(create).toHaveBeenCalledTimes(1);
    const restored = new LocalModQueueService(t.options);
    disposers.unshift(() => restored.dispose());
    await restored.initialize();
    expect((await restored.launchRepair(input)).sessionId).toBe(
      first.sessionId
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalled();
    expect(t.service.state.phase).toBe("failed");
    expect(t.worker).toHaveBeenCalledTimes(1);
    expect(t.quit).not.toHaveBeenCalled();
    sessions.delete(first.sessionId);
    await expect(restored.launchRepair(input)).rejects.toThrow(
      /no longer exists/
    );
    expect(create).toHaveBeenCalledTimes(1);
  });
  it("keeps legacy failures honest and does not attribute general validation failures to the last mod", async () => {
    const t = await setup();
    await t.service.command({
      action: "update",
      queueId: t.service.state.queue!.id,
      selected: ["MD/one"],
    });
    const { root, request } = await t.readRequest();
    await core.writeJson(join(root, "status.json"), {
      phase: "failed",
      error: "git failed",
    });
    await t.tick();
    const legacy = await t.service.prepareRepair(request.id);
    expect(legacy.prompt).toContain("Failed mod: unknown");
    expect(legacy.prompt).toContain(t.latest);
    await core.writeJson(join(root, "status.json"), {
      phase: "failed",
      error: "typecheck failed",
      failure: { stage: "typecheck", error: "typecheck failed", conflicts: [] },
    });
    const restored = new LocalModQueueService(t.options);
    disposers.unshift(() => restored.dispose());
    await restored.initialize();
    const validation = await restored.prepareRepair(request.id);
    expect(validation.prompt).toContain("Failed mod: unknown");
    expect(validation.prompt).toContain("typecheck");
    expect(validation.title).not.toContain("MD/one");
  });
  it("a failed update clears once the queue it was built from is gone, including after a restart", async () => {
    const t = await setup();
    await t.service.command({
      action: "update",
      queueId: t.service.state.queue!.id,
      selected: ["MD/one"],
    });
    const { root } = await t.readRequest();
    await core.writeJson(join(root, "status.json"), {
      phase: "failed",
      error: "git failed (1). See the update log.",
      failure: { stage: "compose", error: "git failed", conflicts: ["a.ts"] },
    });
    await t.tick();
    expect(t.service.state.phase).toBe("failed");

    await writeFile(t.options.manifest, "MD/one\t-\t-\tuninstalled-local\tUseful mod\n");
    const restored = new LocalModQueueService(t.options);
    disposers.unshift(() => restored.dispose());
    await restored.initialize();
    expect(restored.state).toMatchObject({ phase: "review", logAvailable: false });
    expect(restored.state.error).toBeUndefined();
    expect(restored.state.failure).toBeUndefined();
    expect(restored.state.requestId).toBeUndefined();
    expect(restored.state.selection).toBeUndefined();

    const next = new LocalModQueueService(t.options);
    disposers.unshift(() => next.dispose());
    await next.initialize();
    expect(next.state.phase).toBe("review");
    expect(next.state.failure).toBeUndefined();
    expect(await readFile(join(root, "status.json"), "utf8")).toContain("failed");
  });
  it("dismiss clears a current failure but keeps one that still has a recovery app", async () => {
    const t = await setup();
    await t.service.command({
      action: "update",
      queueId: t.service.state.queue!.id,
      selected: ["MD/one"],
    });
    const { root, request } = await t.readRequest();
    await core.writeJson(join(root, "status.json"), {
      phase: "failed",
      error: "install failed",
      failure: { stage: "install", error: "install failed", conflicts: [] },
    });
    await t.tick();
    await mkdir(request.previous, { recursive: true });
    await t.service.refresh();
    expect(t.service.state.recoveryAvailable).toBe(true);
    await expect(t.service.command({ action: "dismiss" })).rejects.toThrow(
      /recovery app/
    );
    expect(t.service.state.requestId).toBe(request.id);

    await rm(request.previous, { recursive: true });
    await t.service.command({ action: "dismiss" });
    expect(t.service.state.phase).toBe("review");
    expect(t.service.state.error).toBeUndefined();
    expect(t.service.state.failure).toBeUndefined();
    const reopened = new LocalModQueueService(t.options);
    disposers.unshift(() => reopened.dispose());
    await reopened.initialize();
    expect(reopened.state.phase).toBe("review");
    expect(reopened.state.requestId).toBeUndefined();
  });
  it("approval only never builds; changed revisions invalidate it without altering the live manifest", async () => {
    const t = await setup();
    const q = t.service.state.queue!;
    await t.service.command({
      action: "approve",
      queueId: q.id,
      selected: ["MD/one"],
    });
    expect((await t.readRequest()).request.previousManifest).toEqual(
      await t.options.readInstalled()
    );
    expect(t.worker).not.toHaveBeenCalled();
    expect(t.service.state.selection?.patches[0].sha).toBe(t.latest);
    await t.git("update-ref", "refs/heads/MD/one", t.old);
    await t.service.refresh();
    expect(t.service.state.phase).toBe("stale");
    expect(t.quit).not.toHaveBeenCalled();
  });
  it("installed mods leave builds only through an approved removal and wait under uninstalled until added back", async () => {
    const t = await setup();
    const manifest = t.options.manifest;
    await writeFile(manifest, "MD/one\t-\t-\tdropped\tUseful mod\n");
    await t.service.refresh();
    expect(t.service.state.queue!.removals.map((p) => p.status)).toEqual([
      "dropped",
    ]);
    expect(t.service.state.queue!.uninstalled).toEqual([]);

    await writeFile(manifest, "MD/one\t-\t-\tlocal\tUseful mod\n");
    await t.service.command({ action: "remove", branch: "MD/one" });
    expect(await readFile(manifest, "utf8")).toBe(
      "MD/one\t-\t-\tuninstalled-local\tUseful mod\n"
    );
    const queue = t.service.state.queue!;
    expect(queue.available).toEqual([]);
    expect(queue.removals.map((p) => p.branch)).toEqual(["MD/one"]);
    expect(queue.uninstalled.map((p) => [p.branch, p.sha])).toEqual([
      ["MD/one", t.latest],
    ]);
    await t.service.command({
      action: "approve",
      queueId: queue.id,
      selected: ["MD/one"],
    });
    expect(t.service.state.selection!.patches).toEqual([]);

    await t.service.command({ action: "restore", branch: "MD/one" });
    expect(await readFile(manifest, "utf8")).toBe(
      "MD/one\t-\t-\tlocal\tUseful mod\n"
    );
    expect(t.service.state.phase).toBe("stale");
    expect(t.service.state.queue!.uninstalled).toEqual([]);

    await t.service.command({
      action: "update",
      queueId: t.service.state.queue!.id,
      selected: ["MD/one"],
    });
    await expect(
      t.service.command({ action: "remove", branch: "MD/one" })
    ).rejects.toThrow(/in progress/);
    expect(t.service.state.phase).toBe("rebuilding");
    expect(await readFile(manifest, "utf8")).toBe(
      "MD/one\t-\t-\tlocal\tUseful mod\n"
    );
  });
  it("new activity during verification pauses handoff and cancellation revokes one-shot permission", async () => {
    const t = await setup();
    let release!: () => void;
    vi.spyOn(core, "validateBundle").mockImplementation(async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return "approved-artifact";
    });
    await t.service.command({
      action: "update",
      queueId: t.service.state.queue!.id,
      selected: ["MD/one"],
      restartWhenIdle: true,
    });
    const tick = t.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    t.activity.mockResolvedValue([{ reason: "A new agent started", forceable: true }]);
    release();
    await tick;
    expect(t.service.state.phase).toBe("waiting");
    expect(t.quit).not.toHaveBeenCalled();
    await t.service.command({ action: "cancel" });
    t.activity.mockResolvedValue([]);
    await t.tick();
    expect(t.service.state.phase).toBe("canceled");
    expect(t.service.state.restartWhenIdle).toBe(false);
    expect(t.quit).not.toHaveBeenCalled();
  });
  it("reopening never restores idle restart authorization, even with an approved artifact", async () => {
    const t = await setup();
    await t.service.command({
      action: "update",
      queueId: t.service.state.queue!.id,
      selected: ["MD/one"],
      restartWhenIdle: true,
    });
    const next = new LocalModQueueService(t.options);
    disposers.unshift(() => next.dispose());
    await next.initialize();
    expect(next.state.phase).toBe("canceled");
    expect(next.state.restartWhenIdle).toBe(false);
    expect(t.quit).not.toHaveBeenCalled();
  });
  it("a replacement artifact clears install authority before acquiring the handoff guard", async () => {
    const t = await setup();
    vi.spyOn(core, "validateBundle").mockResolvedValue("replacement");
    await t.service.command({
      action: "update",
      queueId: t.service.state.queue!.id,
      selected: ["MD/one"],
      restartWhenIdle: true,
    });
    await t.tick();
    expect(t.service.state.phase).toBe("stale");
    expect(t.service.state.restartWhenIdle).toBe(false);
    expect(t.quit).not.toHaveBeenCalled();
    expect(t.worker).toHaveBeenCalledTimes(1);
  });
});

it("activity arriving under the final lease returns to waiting and revokes the installer token", async () => {
  const t = await setup();
  vi.spyOn(core, "validateBundle").mockResolvedValue("approved-artifact");
  t.activity.mockImplementation(async (ownRequestId?: string) =>
    ownRequestId ? [{ reason: "A new agent started", forceable: true }] : []
  );
  await t.service.command({
    action: "update",
    queueId: t.service.state.queue!.id,
    selected: ["MD/one"],
    restartWhenIdle: true,
  });
  await t.tick();
  expect(t.service.state.phase).toBe("waiting");
  expect(t.service.state.restartWhenIdle).toBe(true);
  expect(t.quit).not.toHaveBeenCalled();
  const { root } = await t.readRequest();
  await expect(
    readFile(join(root, "install-consent.json"))
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("install while busy without idle waiting names the blockers, logs the refusal, and installs once they clear", async () => {
  const t = await setup();
  vi.spyOn(core, "validateBundle").mockResolvedValue("approved-artifact");
  t.activity.mockResolvedValue([
    { reason: "1 terminal running a command", forceable: true },
  ]);
  await t.service.command({
    action: "update",
    queueId: t.service.state.queue!.id,
    selected: ["MD/one"],
  });
  await t.tick();
  const install = {
    action: "install" as const,
    selectionId: t.service.state.selectionId!,
    restartWhenIdle: false,
  };
  await t.service.command(install);
  expect(t.service.state.phase).toBe("ready");
  expect(t.service.state.error).toMatch(/Not installed: 1 terminal running a command/);
  expect(t.worker.mock.calls.map((c) => c[0])).toEqual(["build"]);
  const { root } = await t.readRequest();
  expect(await readFile(join(root, "update.log"), "utf8")).toMatch(
    /Not installed: 1 terminal running a command/
  );
  t.activity.mockResolvedValue([]);
  await t.service.refresh();
  expect(t.service.state.error).toBeUndefined();
  await t.service.command(install);
  expect(t.quit).toHaveBeenCalledOnce();
  expect(t.service.state.phase).toBe("installing");
});

it("force restart skips only forceable activity, and logs what it interrupted", async () => {
  const t = await setup();
  vi.spyOn(core, "validateBundle").mockResolvedValue("approved-artifact");
  const agent = { reason: "1 active agent", forceable: true };
  t.activity.mockResolvedValue([
    agent,
    { reason: "Unsaved edits", forceable: false },
  ]);
  await t.service.command({
    action: "update",
    queueId: t.service.state.queue!.id,
    selected: ["MD/one"],
  });
  await t.tick();
  const force = {
    action: "install" as const,
    selectionId: t.service.state.selectionId!,
    restartWhenIdle: true,
    force: true,
  };
  await t.service.command(force);
  expect(t.service.state.phase).toBe("ready");
  expect(t.service.state.restartWhenIdle).toBe(false);
  expect(t.service.state.error).toMatch(/Not installed: Unsaved edits\. Force restart can't skip/);
  expect(t.quit).not.toHaveBeenCalled();
  t.activity.mockResolvedValue([agent]);
  await t.service.command(force);
  expect(t.quit).toHaveBeenCalledOnce();
  expect(t.service.state.phase).toBe("installing");
  const { root } = await t.readRequest();
  expect(await readFile(join(root, "update.log"), "utf8")).toMatch(
    /Forced restart, interrupting: 1 active agent/
  );
});

it("the one-step request hands off an unchanged build without a second approval", async () => {
  const t = await setup();
  const validate = vi
    .spyOn(core, "validateBundle")
    .mockResolvedValue("approved-artifact");
  const bundleFs = {} as BundleFs;
  Object.assign(t.options, { bundleFs });
  await t.service.command({
    action: "update",
    queueId: t.service.state.queue!.id,
    selected: ["MD/one"],
    restartWhenIdle: false,
  });
  await t.tick();
  expect(validate).toHaveBeenCalledWith(
    expect.any(String),
    expect.anything(),
    bundleFs
  );
  expect(t.worker.mock.calls.map((c) => c[0])).toEqual(["build", "install"]);
  expect(t.quit).toHaveBeenCalledOnce();
  expect(t.service.state.phase).toBe("installing");
});

it("cancellation stays usable throughout final preparation and does not freeze or quit the app", async () => {
  const t = await setup();
  vi.spyOn(core, "validateBundle").mockResolvedValue("approved-artifact");
  let ready!: () => void;
  t.worker.mockImplementation(async (mode) => {
    const { root } = await t.readRequest();
    if (mode === "install")
      await new Promise<void>((resolve) => {
        ready = resolve;
      });
    await core.writeJson(
      join(root, "status.json"),
      mode === "build"
        ? { phase: "ready", artifact: "approved-artifact" }
        : { phase: "installing", handoffReady: true }
    );
  });
  await t.service.command({
    action: "update",
    queueId: t.service.state.queue!.id,
    selected: ["MD/one"],
    restartWhenIdle: true,
  });
  const tick = t.tick();
  await vi.waitFor(() => expect(ready).toBeTypeOf("function"));
  expect(t.service.state.phase).toBe("preparing");
  expect(t.options.freeze).not.toHaveBeenCalled();
  await t.service.command({ action: "cancel" });
  ready();
  await tick;
  expect(t.service.state.phase).toBe("canceled");
  expect(t.options.freeze).not.toHaveBeenCalled();
  expect(t.quit).not.toHaveBeenCalled();
});
