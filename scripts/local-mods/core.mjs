import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  mkdir,
  writeFile,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { spawn } from "node:child_process";

export const identity = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sorted = (patches) =>
  [...patches].sort((a, b) => a.branch.localeCompare(b.branch));
export function verifyManifest(actual, expected) {
  const canonical = (m) => ({
    base: m.base,
    patches: sorted(m.patches).map(({ branch, sha }) => ({ branch, sha })),
  });
  if (identity(canonical(actual)) !== identity(canonical(expected)))
    throw new Error(
      "Built/installed mod revisions do not match the approved selection."
    );
}
export function createSelection(queue, selected) {
  if (
    !Array.isArray(selected) ||
    selected.length > 200 ||
    new Set(selected).size !== selected.length
  )
    throw new Error("Invalid or duplicate mod selection.");
  const result = new Map(queue.installed.map((p) => [p.branch, p]));
  for (const branch of selected) {
    const patch = queue.available.find((p) => p.branch === branch);
    if (patch) result.set(branch, patch);
    else if (queue.removals?.some((p) => p.branch === branch))
      result.delete(branch);
    else
      throw new Error(
        "Selected mod is no longer available. Refresh and review again."
      );
  }
  return { base: queue.base, patches: sorted(result.values()) };
}
const LIVE = ["open", "carried", "local"];
const UNINSTALLED = "uninstalled-";
/**
 * Moves one registry row out of builds (`local` -> `uninstalled-local`) or
 * back in, keeping the prior status so its revision source is restored too.
 */
export async function setModMembership(manifestPath, branch, include) {
  if (!/^MD\/[a-zA-Z0-9_./-]+$/.test(branch))
    throw new Error("Invalid mod branch.");
  const path = await realpath(manifestPath);
  const lines = (await readFile(path, "utf8")).split("\n");
  const rows = lines.flatMap((line, i) =>
    !line.startsWith("#") && line.split("\t")[0] === branch ? [i] : []
  );
  if (rows.length !== 1)
    throw new Error(`${branch} is not listed once in the mod registry.`);
  const fields = lines[rows[0]].split("\t");
  const status = fields[3] ?? "";
  if (include) {
    const previous = status.startsWith(UNINSTALLED)
      ? status.slice(UNINSTALLED.length)
      : "";
    if (!LIVE.includes(previous))
      throw new Error(`${branch} is not uninstalled.`);
    fields[3] = previous;
  } else {
    if (!LIVE.includes(status))
      throw new Error(`${branch} is already not in builds.`);
    fields[3] = UNINSTALLED + status;
  }
  lines[rows[0]] = fields.join("\t");
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, lines.join("\n"), {
    mode: (await lstat(path)).mode & 0o777,
  });
  await rename(temp, path);
}
/**
 * "stale" only when the recorded worker process is verifiably gone; a lock
 * without an owner record (e.g. the companion updater's) stays "held".
 */
export async function lockStatus(path) {
  try {
    await access(path);
  } catch (error) {
    if (error.code === "ENOENT") return "free";
    throw error;
  }
  let owner;
  try {
    owner = JSON.parse(await readFile(join(path, "owner.json"), "utf8"));
  } catch {
    return "held";
  }
  if (!Number.isInteger(owner?.pid)) return "held";
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    return error.code === "ESRCH" ? "stale" : "held";
  }
  const command = await run("/bin/ps", ["-p", String(owner.pid), "-o", "command="]).catch(
    () => ""
  );
  return command.includes("local-mods/worker.mjs") ? "held" : "stale";
}
export async function acquireLock(path, id) {
  try {
    await mkdir(path);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if ((await lockStatus(path)) !== "stale")
      throw new Error(
        `Another local build or install is running (lock ${path}). Wait for it to finish.`
      );
    // Kept aside rather than deleted so a misjudged lock can be inspected.
    await rename(path, `${path}.stale-${Date.now()}-${process.pid}`);
    await mkdir(path);
  }
  await writeFile(
    join(path, "owner.json"),
    JSON.stringify({ pid: process.pid, id })
  );
}
export async function writeJson(path, value) {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const temp = path + ".tmp";
  await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temp, path);
}
const nodeFs = { access, lstat, readdir, readFile, readlink, createReadStream };
/**
 * Electron's main process must pass `original-fs`: its patched `fs` treats
 * `app.asar` as a directory, so hashes differ from the Node worker's or fail.
 */
export async function hashBundle(root, fs = nodeFs) {
  const hash = createHash("sha256");
  async function visit(path) {
    const stat = await fs.lstat(path),
      name = relative(root, path);
    hash.update(
      JSON.stringify([name, stat.mode, stat.isFile() ? stat.size : 0])
    );
    if (stat.isSymbolicLink()) hash.update(await fs.readlink(path));
    else if (stat.isDirectory()) {
      for (const child of (await fs.readdir(path)).sort())
        await visit(join(path, child));
    } else if (stat.isFile()) {
      for await (const chunk of fs.createReadStream(path)) hash.update(chunk);
    } else throw new Error("Unsupported file in built app: " + name);
  }
  await visit(root);
  return hash.digest("hex");
}
export async function run(
  command,
  args,
  { cwd, env, signal, log = () => {} } = {}
) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const abort = () => {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* Already exited. */
      }
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.once("close", () => signal?.removeEventListener("abort", abort));
    const chunks = [];
    let size = 0;
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        log(chunk.toString());
        size += chunk.length;
        if (size < 4 * 1024 * 1024) chunks.push(chunk);
      });
    child.once("error", reject);
    child.once("close", (code, sig) =>
      code === 0
        ? resolve(Buffer.concat(chunks).toString().trim())
        : reject(
            new Error(`${command} failed (${sig || code}). See the update log.`)
          )
    );
  });
}
export async function readQueue(repo, manifestPath, installedManifest) {
  const git = (...args) => run("git", ["-C", repo, ...args]);
  if (!installedManifest?.base || !Array.isArray(installedManifest.patches))
    throw new Error("This app has no local mod manifest.");
  const available = [],
    uninstalled = [],
    registry = new Map();
  for (const line of (await readFile(manifestPath, "utf8")).split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [branch, issue, pr, status = "", note] = line.split("\t");
    registry.set(branch, { status, note });
    const source = status.startsWith(UNINSTALLED)
      ? status.slice(UNINSTALLED.length)
      : status;
    if (!LIVE.includes(source)) continue;
    if (!/^MD\/[a-zA-Z0-9_./-]+$/.test(branch))
      throw new Error("Invalid mod branch in local manifest.");
    (source === status ? available : uninstalled).push({
      branch,
      sha: (source === "local" ? "refs/heads/" : "refs/remotes/fork/") + branch,
      issue: issue === "-" ? null : issue,
      pr: pr === "-" ? null : pr,
      status,
      note: note || branch,
    });
  }
  const revisions = [
    "refs/remotes/origin/main",
    installedManifest.base,
    ...installedManifest.patches.map((p) => p.sha),
    ...available.map((p) => p.sha),
  ];
  if (
    revisions.length > 402 ||
    revisions.some(
      (r) => typeof r !== "string" || r.startsWith("-") || /[\s\0]/.test(r)
    )
  )
    throw new Error("Invalid mod revisions.");
  const resolved = (
    await git("rev-parse", ...revisions.map((r) => r + "^{commit}"))
  ).split("\n");
  if (
    resolved.length !== revisions.length ||
    resolved.some((r) => !/^[a-f0-9]{40}$/.test(r))
  )
    throw new Error("Cannot resolve exact mod revisions.");
  const [base, installedBase] = resolved;
  const installed = installedManifest.patches.map((p, i) => ({
    ...p,
    sha: resolved[i + 2],
  }));
  available.forEach((p, i) => {
    p.sha = resolved[installed.length + i + 2];
  });
  const listed = [...available, ...uninstalled];
  if (new Set(listed.map((p) => p.branch)).size !== listed.length)
    throw new Error("Duplicate mod branch in local manifest.");
  for (const p of uninstalled)
    p.sha = await git("rev-parse", "--verify", "--quiet", p.sha + "^{commit}").catch(
      () => ""
    );
  const snapshot = {
    base,
    installed: sorted(installed),
    available: sorted(available),
  };
  const removals = snapshot.installed
    .filter((p) => !available.some((a) => a.branch === p.branch))
    .map((p) => ({
      ...p,
      status: registry.get(p.branch)?.status,
      note: registry.get(p.branch)?.note || p.note,
    }));
  return {
    ...snapshot,
    id: identity({ ...snapshot, installedBase }),
    installedBase,
    removals,
    uninstalled: sorted(uninstalled),
  };
}
export async function validateBundle(path, selection, fs = nodeFs) {
  for (const name of [
    "Contents/MacOS/Nimbalyst",
    "Contents/Info.plist",
    "Contents/Resources/app.asar",
  ])
    await fs.access(join(path, name));
  verifyManifest(
    JSON.parse(
      await fs.readFile(
        join(path, "Contents/Resources/build-patches.json"),
        "utf8"
      )
    ),
    selection
  );
  return hashBundle(path, fs);
}
export async function installBundle({
  app,
  staged,
  previous,
  expectedHash,
  authorized,
  waitForExit,
  launch,
}) {
  const check = async () => {
    if (!(await authorized()))
      throw new Error("Restart permission was revoked.");
    if ((await hashBundle(staged)) !== expectedHash)
      throw new Error("The verified build changed; installation blocked.");
    if (!(await authorized()))
      throw new Error("Restart permission was revoked.");
  };
  await check();
  await waitForExit();
  await check();
  await access(app);
  try {
    await lstat(previous);
    throw new Error("A previous app already exists at the recovery path.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await rename(app, previous);
  try {
    await rename(staged, app);
  } catch (error) {
    await rename(previous, app);
    throw error;
  }
  try {
    if (await launch(app)) return;
  } catch (error) {
    throw new Error(
      "Unable to confirm the new app has closed safely; previous app retained at " +
        previous +
        ". " +
        error.message
    );
  }
  await rename(app, staged);
  await rename(previous, app);
  let reopened = false;
  try {
    reopened = await launch(app, true);
  } catch {
    /* Report recovery state below. */
  }
  throw new Error(
    "New build failed launch verification; rolled back to the previous app" +
      (reopened ? "." : ", but it could not be reopened.")
  );
}
