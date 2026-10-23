import {
  access,
  mkdir,
  readFile,
  rm,
  appendFile,
  writeFile,
  utimes,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  run,
  writeJson,
  validateBundle,
  installBundle,
  verifyManifest,
  acquireLock,
} from "./core.mjs";

const [mode, requestPath] = process.argv.slice(2);
const request = JSON.parse(await readFile(requestPath, "utf8"));
const root = dirname(requestPath),
  statusPath = join(root, "status.json");
const logPath = join(root, "update.log");
const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());
let logWrites = Promise.resolve();
const log = (text) => {
  logWrites = logWrites.then(() => appendFile(logPath, text));
};
let diagnostic = { stage: mode === "build" ? "compose" : "install" };
const cmd = async (command, args, cwd = request.worktree, extraEnv = {}) => {
  log(`\n$ ${[command, ...args].join(" ")}\n`);
  try {
    return await run(command, args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      signal: controller.signal,
      log,
    });
  } catch (error) {
    error.command = [command, ...args];
    throw error;
  }
};
const status = (phase, extra = {}) =>
  writeJson(statusPath, { phase, ...extra });
let lock,
  ownsLock = false,
  updateLock,
  ownsUpdateLock = false,
  heartbeat;
try {
  if (!["build", "install"].includes(mode))
    throw new Error("Unknown local update operation.");
  const lockDirectory = join(request.appsDirectory, ".Nimbalyst.mod-queue");
  await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
  lock = join(lockDirectory, "lock");
  await acquireLock(lock, request.id);
  ownsLock = true;
  updateLock = join(dirname(dirname(root)), "lock");
  await acquireLock(updateLock, request.id);
  ownsUpdateLock = true;
  await writeFile(join(updateLock, "mod-queue-owner"), request.id);
  heartbeat = setInterval(() => {
    void utimes(updateLock, new Date(), new Date());
  }, 60_000);
  if (mode === "build") {
    await status("rebuilding");
    await cmd(
      "git",
      [
        "-C",
        request.repo,
        "worktree",
        "add",
        "--detach",
        request.worktree,
        request.selection.base,
      ],
      request.repo
    );
    for (const patch of request.selection.patches) {
      diagnostic = { stage: "compose", mod: patch };
      log(`\nMerging ${patch.branch} at ${patch.sha}\n`);
      try {
        await cmd("git", ["merge", "--no-ff", "--no-edit", patch.sha]);
      } catch (error) {
        let unresolved = await cmd("git", [
          "diff",
          "--name-only",
          "--diff-filter=U",
        ]);
        if (unresolved === "CHANGELOG.md") {
          const paths = ["ours", "base", "theirs"].map((name) =>
            join(root, name)
          );
          for (const [i, stage] of [2, 1, 3].entries()) {
            const content = await run(
              "git",
              ["show", `:${stage}:CHANGELOG.md`],
              {
                cwd: request.worktree,
                signal: controller.signal,
              }
            );
            await writeFile(paths[i], content + "\n");
          }
          const merged = await run(
            "git",
            ["merge-file", "--union", "-p", ...paths],
            { cwd: request.worktree, signal: controller.signal }
          );
          await writeFile(
            join(request.worktree, "CHANGELOG.md"),
            merged + "\n"
          );
          await cmd("git", ["add", "CHANGELOG.md"]);
          unresolved = await cmd("git", [
            "diff",
            "--name-only",
            "--diff-filter=U",
          ]);
        }
        if (unresolved !== "") {
          error.conflicts = unresolved.split("\n").filter(Boolean);
          await cmd("git", ["merge", "--abort"]).catch(() => {});
          throw error;
        }
        await cmd("git", ["-c", "core.editor=true", "commit", "--no-edit"]);
      }
    }
    diagnostic = { stage: "dependencies" };
    await cmd("pnpm", ["install", "--frozen-lockfile"]);
    await status("validating");
    diagnostic = { stage: "typecheck" };
    await cmd("pnpm", ["run", "typecheck:prepush"]);
    diagnostic = { stage: "script checks" };
    await cmd("pnpm", ["run", "test:prepush-gate"]);
    diagnostic = { stage: "tests" };
    await cmd("pnpm", [
      "run",
      "test:prepush",
      "--changed",
      request.selection.base,
      "--maxWorkers=50%",
    ]);
    const manifestPath = join(root, "build-patches.json");
    await writeJson(manifestPath, request.selection);
    await status("rebuilding");
    diagnostic = { stage: "package" };
    await cmd(
      "pnpm",
      ["run", "build:mac:local"],
      join(request.worktree, "packages/electron"),
      { NIMBALYST_BUILD_PATCHES_FILE: manifestPath }
    );
    await status("validating");
    diagnostic = { stage: "verify artifact" };
    const arch = process.arch;
    const built = join(
      request.worktree,
      `packages/electron/release/${
        arch === "arm64" ? "mac-arm64" : "mac"
      }/Nimbalyst.app`
    );
    await validateBundle(built, request.selection);
    await mkdir(dirname(request.staged), { recursive: true, mode: 0o700 });
    await cmd("/usr/bin/ditto", [built, request.staged]);
    const artifact = await validateBundle(request.staged, request.selection);
    await status("ready", { artifact });
  } else {
    const consentPath = join(root, "install-consent.json");
    const authorized = async () => {
      if (controller.signal.aborted) return false;
      try {
        const c = JSON.parse(await readFile(consentPath, "utf8"));
        return (
          c.id === request.id &&
          c.token === request.installToken &&
          c.artifact === request.artifact &&
          c.expiresAt > Date.now()
        );
      } catch {
        return false;
      }
    };
    const waitForExit = async () => {
      await status("installing", { handoffReady: true });
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        if (!(await authorized()))
          throw new Error("Restart permission was revoked.");
        try {
          process.kill(request.parentPid, 0);
        } catch (error) {
          if (error.code === "ESRCH") return;
          throw error;
        }
        await delay(200);
      }
      throw new Error(
        "Nimbalyst did not close safely; the current app was preserved."
      );
    };
    const launch = async (app, recovery = false) => {
      await status("restarting", { recovery });
      const receiptPath = join(root, "launch-ok.json");
      await rm(receiptPath, { force: true });
      await run("/usr/bin/open", [
        "-n",
        app,
        "--args",
        "--local-mods-receipt",
        requestPath,
        ...(recovery ? ["--local-mods-recovery"] : []),
      ]);
      let supportsReceipt = true;
      try {
        await access(join(app, "Contents/Resources/local-mods/worker.mjs"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        supportsReceipt = false;
      }
      if (recovery && !supportsReceipt) {
        await delay(20_000);
        verifyManifest(
          JSON.parse(
            await readFile(
              join(app, "Contents/Resources/build-patches.json"),
              "utf8"
            )
          ),
          request.previousManifest
        );
        const pids = (
          await run("/usr/bin/pgrep", ["-x", "Nimbalyst"]).catch(() => "")
        )
          .split("\n")
          .filter(Boolean);
        for (const pid of pids)
          if (
            (await run("/bin/ps", ["-p", pid, "-o", "comm="]).catch(
              () => ""
            )) === join(app, "Contents/MacOS/Nimbalyst")
          )
            return true;
        return false;
      }
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        try {
          const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
          if (receipt.id === request.id && receipt.recovery === recovery) {
            verifyManifest(
              JSON.parse(
                await readFile(
                  join(app, "Contents/Resources/build-patches.json"),
                  "utf8"
                )
              ),
              recovery ? request.previousManifest : request.selection
            );
            return true;
          }
        } catch {
          /* A receipt is only accepted after boot completes. */
        }
        await delay(500);
      }
      // Never move the bundle out from underneath an unverified running app.
      // Ask it to quit gracefully and observe exit before permitting rollback.
      const pids = (
        await run("/usr/bin/pgrep", ["-x", "Nimbalyst"]).catch(() => "")
      )
        .split("\n")
        .filter(Boolean);
      for (const pid of pids) {
        const command = await run("/bin/ps", ["-p", pid, "-o", "comm="]).catch(
          () => ""
        );
        if (command !== join(app, "Contents/MacOS/Nimbalyst")) continue;
        process.kill(Number(pid), "SIGTERM");
        for (let i = 0; i < 180; i++) {
          try {
            process.kill(Number(pid), 0);
          } catch {
            break;
          }
          await delay(1000);
        }
        try {
          process.kill(Number(pid), 0);
          throw new Error(
            "Unverified app is still running; recovery needs attention."
          );
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
      return false;
    };
    await status("installing");
    await installBundle({
      app: request.app,
      staged: request.staged,
      previous: request.previous,
      expectedHash: request.artifact,
      authorized,
      waitForExit,
      launch,
    });
    await rm(consentPath, { force: true });
    await status("current", { artifact: request.artifact });
  }
} catch (error) {
  log("\n" + String(error.stack || error) + "\n");
  await status("failed", {
    error: error.message,
    operation: mode,
    failure: {
      ...diagnostic,
      error: error.message,
      conflicts: error.conflicts || [],
      command: error.command,
    },
  });
  if (mode === "install") {
    try {
      process.kill(request.parentPid, 0);
    } catch {
      await run("/usr/bin/open", [request.app]).catch(() => {});
    }
  }
  process.exitCode = 1;
} finally {
  try {
    await logWrites;
  } finally {
    clearInterval(heartbeat);
    if (ownsUpdateLock) await rm(updateLock, { recursive: true });
    if (ownsLock) await rm(lock, { recursive: true });
  }
}
