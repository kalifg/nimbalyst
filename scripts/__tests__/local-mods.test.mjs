import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSelection,
  identity,
  hashBundle,
  validateBundle,
  verifyManifest,
  installBundle,
  lockStatus,
  acquireLock,
  setModMembership,
} from "../local-mods/core.mjs";

const sha = (c) => c.repeat(40);
const patch = (branch, revision) => ({
  branch: `MD/${branch}`,
  sha: sha(revision),
  note: branch,
});
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nim-mods-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Nimbalyst.app"),
    staged = join(root, "staged.app");
  for (const [path, content] of [
    [app, "old"],
    [staged, "new"],
  ]) {
    await mkdir(join(path, "Contents/Resources"), { recursive: true });
    await mkdir(join(path, "Contents/MacOS"), { recursive: true });
    await writeFile(join(path, "Contents/Resources/app.asar"), content);
    await writeFile(join(path, "Contents/Info.plist"), content);
    await writeFile(join(path, "Contents/MacOS/Nimbalyst"), content, {
      mode: 0o755,
    });
    await writeFile(
      join(path, "Contents/Resources/build-patches.json"),
      JSON.stringify({ base: sha("a"), patches: [patch("one", "b")] })
    );
  }
  return { root, app, staged, previous: join(root, "previous.app") };
}

test("approval binds the full selection; excluded updates retain installed revisions", () => {
  const queue = {
    base: sha("a"),
    installed: [patch("one", "b"), patch("retained", "c")],
    available: [patch("one", "d"), patch("new", "e")],
  };
  const selected = createSelection(queue, ["MD/new"]);
  assert.deepEqual(
    selected.patches.map((p) => [p.branch, p.sha]),
    [
      ["MD/new", sha("e")],
      ["MD/one", sha("b")],
      ["MD/retained", sha("c")],
    ]
  );
  assert.notEqual(
    identity(selected),
    identity(createSelection(queue, ["MD/one", "MD/new"]))
  );
  assert.notEqual(
    identity(selected),
    identity({ ...selected, base: sha("f") })
  );
  assert.throws(() => createSelection(queue, ["MD/missing"]), /available/);
  assert.throws(
    () => createSelection(queue, ["MD/new", "MD/new"]),
    /duplicate/i
  );
  assert.throws(
    () =>
      verifyManifest(
        { ...selected, patches: selected.patches.slice(1) },
        selected
      ),
    /match/
  );
});

test("selected removals drop installed mods; excluded removals retain them", () => {
  const queue = {
    base: sha("a"),
    installed: [patch("one", "b"), patch("gone", "c")],
    available: [patch("one", "b")],
    removals: [patch("gone", "c")],
  };
  assert.deepEqual(
    createSelection(queue, ["MD/gone"]).patches.map((p) => p.branch),
    ["MD/one"]
  );
  assert.deepEqual(
    createSelection(queue, []).patches.map((p) => p.branch),
    ["MD/gone", "MD/one"]
  );
});

test("removing and adding back a mod edits only that registry row's status", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nim-mods-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = join(root, "patches.tsv");
  const original = [
    "# status  open | carried | local",
    "MD/fork\t12\t34\topen\tFork mod\twith\ttabs",
    "MD/mine\t-\t-\tlocal\tLocal mod",
    "MD/old\t-\t-\taccepted\tMerged",
    "",
  ].join("\n");
  await writeFile(registry, original);
  await setModMembership(registry, "MD/fork", false);
  await setModMembership(registry, "MD/mine", false);
  const removed = await readFile(registry, "utf8");
  assert.equal(
    removed,
    original
      .replace("\topen\t", "\tuninstalled-open\t")
      .replace("\tlocal\t", "\tuninstalled-local\t")
  );
  await assert.rejects(setModMembership(registry, "MD/mine", false), /not in builds/);
  await assert.rejects(setModMembership(registry, "MD/old", true), /not uninstalled/);
  await assert.rejects(setModMembership(registry, "MD/missing", false), /registry/);
  await setModMembership(registry, "MD/fork", true);
  await setModMembership(registry, "MD/mine", true);
  assert.equal(await readFile(registry, "utf8"), original);
});

test("validation reads the bundle only through the supplied fs, so Electron can bypass its asar patch", async (t) => {
  const paths = await fixture(t);
  const fs = await import("node:fs");
  const used = new Set();
  const spy = Object.fromEntries(
    ["access", "lstat", "readdir", "readFile", "readlink"].map((name) => [
      name,
      (...args) => (used.add(name), fs.promises[name](...args)),
    ])
  );
  spy.createReadStream = (path) => (
    used.add("createReadStream"), fs.createReadStream(path)
  );
  const selection = { base: sha("a"), patches: [patch("one", "b")] };
  assert.equal(
    await validateBundle(paths.staged, selection, spy),
    await hashBundle(paths.staged)
  );
  assert.deepEqual(
    [...used].sort(),
    ["access", "createReadStream", "lstat", "readFile", "readdir"]
  );
});

test("a lock left by a dead worker is set aside and reclaimed; an unrecorded lock is refused", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nim-mods-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { spawnSync } = await import("node:child_process");
  const dead = spawnSync(process.execPath, ["-e", "process.pid"]).pid;
  const lock = join(root, "lock");
  await mkdir(lock);
  await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: dead, id: "old" }));
  assert.equal(await lockStatus(lock), "stale");
  await acquireLock(lock, "new");
  assert.deepEqual(JSON.parse(await readFile(join(lock, "owner.json"), "utf8")), {
    pid: process.pid,
    id: "new",
  });
  const { readdir } = await import("node:fs/promises");
  assert.equal((await readdir(root)).filter((n) => n.startsWith("lock.stale-")).length, 1);
  const unrecorded = join(root, "companion");
  await mkdir(unrecorded);
  assert.equal(await lockStatus(unrecorded), "held");
  await assert.rejects(acquireLock(unrecorded, "next"), /Another local build or install is running/);
});

test("artifact replacement blocks install before changing the running bundle", async (t) => {
  const paths = await fixture(t),
    expected = await hashBundle(paths.staged);
  await writeFile(join(paths.staged, "Contents/Info.plist"), "replacement");
  await assert.rejects(
    installBundle({
      ...paths,
      expectedHash: expected,
      authorized: async () => true,
      waitForExit: async () => {},
      launch: async () => true,
    }),
    /changed/
  );
  assert.equal(
    await readFile(join(paths.app, "Contents/Resources/app.asar"), "utf8"),
    "old"
  );
});

test("revocation during exit wait preserves the current app; failed launch rolls back", async (t) => {
  const paths = await fixture(t),
    expectedHash = await hashBundle(paths.staged);
  let permission = true;
  await assert.rejects(
    installBundle({
      ...paths,
      expectedHash,
      authorized: async () => permission,
      waitForExit: async () => {
        permission = false;
      },
      launch: async () => true,
    }),
    /revoked/
  );
  assert.equal(
    await readFile(join(paths.app, "Contents/Resources/app.asar"), "utf8"),
    "old"
  );
  const launches = [];
  await assert.rejects(
    installBundle({
      ...paths,
      expectedHash,
      authorized: async () => true,
      waitForExit: async () => {},
      launch: async (path) => {
        launches.push(path);
        return launches.length > 1;
      },
    }),
    /rolled back/
  );
  assert.equal(launches.length, 2);
  assert.equal(
    await readFile(join(paths.app, "Contents/Resources/app.asar"), "utf8"),
    "old"
  );
});

test("successful installation keeps a previous bundle and requires verified launch", async (t) => {
  const paths = await fixture(t),
    expectedHash = await hashBundle(paths.staged);
  let verified = false;
  await installBundle({
    ...paths,
    expectedHash,
    authorized: async () => true,
    waitForExit: async () => {},
    launch: async (path) => {
      assert.equal(path, paths.app);
      verified = true;
      return true;
    },
  });
  assert.equal(verified, true);
  assert.equal(
    await readFile(join(paths.app, "Contents/Resources/app.asar"), "utf8"),
    "new"
  );
  assert.equal(
    await readFile(join(paths.previous, "Contents/Resources/app.asar"), "utf8"),
    "old"
  );
});

test("the real build worker stops on failed validation without packaging or changing the installed app", async (t) => {
  const { run, writeJson } = await import("../local-mods/core.mjs");
  const { fileURLToPath } = await import("node:url");
  const paths = await fixture(t),
    repo = join(paths.root, "repo"),
    bin = join(paths.root, "bin");
  await mkdir(repo);
  await mkdir(bin);
  const git = (...args) => run("git", ["-C", repo, ...args]);
  await git("init", "-b", "main");
  await git(
    "-c",
    "user.name=Michael Dwyer",
    "-c",
    "user.email=mdwyer@michaelmdwyer.com",
    "commit",
    "--allow-empty",
    "-m",
    "fixture"
  );
  const base = await git("rev-parse", "HEAD");
  const record = join(paths.root, "commands");
  await writeFile(
    join(bin, "pnpm"),
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CHECK_RECORD"\ncase "$*" in *typecheck:prepush*) exit 17;; esac\n',
    { mode: 0o755 }
  );
  const root = join(paths.root, "state/nimbalyst-update/mod-queue/request");
  const request = {
    id: "request",
    repo,
    worktree: join(paths.root, "build-worktree"),
    staged: paths.staged + "-unused",
    appsDirectory: paths.root,
    selection: { base, patches: [] },
  };
  await writeJson(join(root, "request.json"), request);
  await assert.rejects(
    run(
      process.execPath,
      [
        fileURLToPath(new URL("../local-mods/worker.mjs", import.meta.url)),
        "build",
        join(root, "request.json"),
      ],
      {
        env: {
          ...process.env,
          PATH: bin + ":" + process.env.PATH,
          CHECK_RECORD: record,
        },
      }
    ),
    /failed/
  );
  const status = JSON.parse(await readFile(join(root, "status.json"), "utf8"));
  assert.equal(status.phase, "failed");
  assert.match(status.error, /pnpm failed/);
  assert.equal(status.failure.stage, "typecheck");
  assert.equal(status.failure.mod, undefined);
  assert.doesNotMatch(await readFile(record, "utf8"), /build:mac:local/);
  assert.equal(
    await readFile(join(paths.app, "Contents/Resources/app.asar"), "utf8"),
    "old"
  );
  await assert.rejects(readFile(join(root, "install-consent.json")), {
    code: "ENOENT",
  });
  await assert.rejects(
    readFile(join(paths.root, "state/nimbalyst-update/lock/mod-queue-owner")),
    { code: "ENOENT" }
  );
});

test("merge failure records the exact mod and conflict files before aborting the disposable merge", async (t) => {
  const { run, writeJson } = await import("../local-mods/core.mjs");
  const { fileURLToPath } = await import("node:url");
  const paths = await fixture(t),
    repo = join(paths.root, "repo");
  await mkdir(repo);
  const git = (...args) => run("git", ["-C", repo, ...args]);
  await git("init", "-b", "main");
  await git("config", "user.name", "Test");
  await git("config", "user.email", "test@example.com");
  await git("config", "rerere.enabled", "false");
  await writeFile(join(repo, "conflict.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "base");
  await git("checkout", "-b", "MD/conflicting");
  await writeFile(join(repo, "conflict.txt"), "patch\n");
  await git("commit", "-am", "patch");
  const sha = await git("rev-parse", "HEAD");
  await git("checkout", "main");
  await writeFile(join(repo, "conflict.txt"), "main\n");
  await git("commit", "-am", "main");
  const base = await git("rev-parse", "HEAD");
  const root = join(
    paths.root,
    "state/nimbalyst-update/mod-queue/conflict-req"
  );
  const request = {
    id: "conflict-req",
    repo,
    worktree: join(paths.root, "build-worktree"),
    appsDirectory: paths.root,
    selection: { base, patches: [{ branch: "MD/conflicting", sha }] },
  };
  await writeJson(join(root, "request.json"), request);
  await assert.rejects(
    run(process.execPath, [
      fileURLToPath(new URL("../local-mods/worker.mjs", import.meta.url)),
      "build",
      join(root, "request.json"),
    ]),
    /failed/
  );
  const status = JSON.parse(await readFile(join(root, "status.json"), "utf8"));
  assert.equal(status.failure.stage, "compose");
  assert.deepEqual(status.failure.mod, request.selection.patches[0]);
  assert.deepEqual(status.failure.conflicts, ["conflict.txt"]);
  assert.deepEqual(status.failure.command, [
    "git",
    "merge",
    "--no-ff",
    "--no-edit",
    sha,
  ]);
  assert.match(
    await readFile(join(root, "update.log"), "utf8"),
    /MD\/conflicting/
  );
  assert.equal(
    await git("-C", request.worktree, "diff", "--name-only", "--diff-filter=U"),
    ""
  );
});

test("an app that cannot be confirmed closed is retained in place, with its previous bundle available", async (t) => {
  const paths = await fixture(t),
    expectedHash = await hashBundle(paths.staged);
  await assert.rejects(
    installBundle({
      ...paths,
      expectedHash,
      authorized: async () => true,
      waitForExit: async () => {},
      launch: async () => {
        throw new Error("Process is still running");
      },
    }),
    /previous app retained/
  );
  assert.equal(
    await readFile(join(paths.app, "Contents/Resources/app.asar"), "utf8"),
    "new"
  );
  assert.equal(
    await readFile(join(paths.previous, "Contents/Resources/app.asar"), "utf8"),
    "old"
  );
});

test("the build worker commits merges whose conflicts were auto-staged by git rerere.autoupdate", async (t) => {
  const { run, writeJson } = await import("../local-mods/core.mjs");
  const { fileURLToPath } = await import("node:url");
  const paths = await fixture(t),
    repo = join(paths.root, "repo"),
    bin = join(paths.root, "bin");
  await mkdir(repo);
  await mkdir(bin);
  const git = (...args) =>
    run("git", [
      "-C",
      repo,
      "-c",
      "user.name=Michael Dwyer",
      "-c",
      "user.email=mdwyer@michaelmdwyer.com",
      ...args,
    ]);
  await git("init", "-b", "main");
  await git("config", "rerere.enabled", "true");
  await git("config", "rerere.autoupdate", "true");
  await writeFile(join(repo, "CHANGELOG.md"), "## [Unreleased]\n- base\n");
  await git("add", "CHANGELOG.md");
  await git("commit", "-m", "base");

  await git("checkout", "-b", "MD/patch-one");
  await writeFile(join(repo, "CHANGELOG.md"), "## [Unreleased]\n- patch one\n");
  await git("add", "CHANGELOG.md");
  await git("commit", "-m", "patch one");
  const patchSha = await git("rev-parse", "HEAD");

  await git("checkout", "main");
  await writeFile(
    join(repo, "CHANGELOG.md"),
    "## [Unreleased]\n- main update\n"
  );
  await git("add", "CHANGELOG.md");
  await git("commit", "-m", "main update");
  const base = await git("rev-parse", "HEAD");

  // Record a rerere resolution in a throwaway branch so rerere.autoupdate
  // auto-stages CHANGELOG.md on the worker's merge while git merge still exits 1.
  await git("checkout", "-b", "record-rerere", base);
  await assert.rejects(git("merge", "--no-ff", "--no-edit", patchSha));
  await writeFile(
    join(repo, "CHANGELOG.md"),
    "## [Unreleased]\n- main update\n- patch one\n"
  );
  await git("add", "CHANGELOG.md");
  await git("commit", "--no-edit");
  await git("checkout", "main");

  const record = join(paths.root, "commands");
  await writeFile(
    join(bin, "pnpm"),
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CHECK_RECORD"\ncase "$*" in *typecheck:prepush*) exit 17;; esac\n',
    { mode: 0o755 }
  );
  const root = join(paths.root, "state/nimbalyst-update/mod-queue/rerere-req");
  const request = {
    id: "rerere-req",
    repo,
    worktree: join(paths.root, "rerere-worktree"),
    staged: paths.staged + "-unused",
    appsDirectory: paths.root,
    selection: {
      base,
      patches: [{ branch: "MD/patch-one", sha: patchSha, note: "patch one" }],
    },
  };
  await writeJson(join(root, "request.json"), request);
  await assert.rejects(
    run(
      process.execPath,
      [
        fileURLToPath(new URL("../local-mods/worker.mjs", import.meta.url)),
        "build",
        join(root, "request.json"),
      ],
      {
        env: {
          ...process.env,
          PATH: bin + ":" + process.env.PATH,
          CHECK_RECORD: record,
        },
      }
    ),
    /failed/
  );
  // Proof that the git merge succeeded past rerere.autoupdate and reached pnpm install + typecheck:prepush
  const recordedCommands = await readFile(record, "utf8");
  assert.match(recordedCommands, /install --frozen-lockfile/);
  assert.match(recordedCommands, /run typecheck:prepush/);
});
