// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalModQueueService } from "../LocalModQueueService";
import * as core from "../../../../../../scripts/local-mods/core.mjs";
import type { ModSelection } from "../../../shared/localMods";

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
    activity = vi.fn(async () => [] as string[]);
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
    t.activity.mockResolvedValue(["A new agent started"]);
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
    ownRequestId ? ["A new agent started"] : []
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

it("the one-step request hands off an unchanged build without a second approval", async () => {
  const t = await setup();
  vi.spyOn(core, "validateBundle").mockResolvedValue("approved-artifact");
  await t.service.command({
    action: "update",
    queueId: t.service.state.queue!.id,
    selected: ["MD/one"],
    restartWhenIdle: false,
  });
  await t.tick();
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
