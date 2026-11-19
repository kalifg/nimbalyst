// @vitest-environment node
import { afterEach, beforeEach, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ClaudeCodeSource } from "../ClaudeCodeSource";
import { MultiRootSource } from "../MultiRootSource";
import { encodeWorkspaceDir } from "../../ClaudeCodeSessionScanner";

let base: string;
let source: MultiRootSource;
const cwd = "/workspace/proj";
const defaultRoot = () => path.join(base, "default");
const workRoot = () => path.join(base, "work");

async function writeSession(root: string, sessionId: string, workspace = cwd) {
  const file = path.join(root, encodeWorkspaceDir(workspace), `${sessionId}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const entry = {
    type: "user",
    sessionId,
    uuid: `u-${sessionId}`,
    cwd: workspace,
    timestamp: "2026-09-14T10:00:00.000Z",
    message: { role: "user", content: "hello" },
  };
  await fs.writeFile(file, JSON.stringify(entry) + "\n");
  return file;
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "multi-root-"));
  source = new MultiRootSource("claude-code", [
    { accountId: "default", source: new ClaudeCodeSource({ rootDir: defaultRoot() }) },
    { accountId: "work", source: new ClaudeCodeSource({ rootDir: workRoot() }) },
  ]);
});
afterEach(async () => {
  await source.dispose();
  await fs.rm(base, { recursive: true, force: true });
});

it("shows a project's sessions from every account, tagged with the account that holds them", async () => {
  await writeSession(defaultRoot(), "global-one");
  await writeSession(workRoot(), "work-one");
  await writeSession(workRoot(), "other-project", "/workspace/elsewhere");

  const refs = await source.discover(cwd);

  expect(refs.map(ref => [ref.externalId, ref.accountId]).sort()).toEqual([
    ["global-one", "default"],
    ["work-one", "work"],
  ]);
});

it("pages through every root for a manual import, then stops", async () => {
  await writeSession(defaultRoot(), "global-one");
  await writeSession(workRoot(), "work-one");

  const seen: string[] = [];
  let hasMore = true;
  let pages = 0;
  while (hasMore && pages++ < 10) {
    const page = await source.discoverPage(cwd);
    seen.push(...page.sessions.map(ref => `${ref.externalId}@${ref.accountId}`));
    hasMore = page.hasMore;
  }

  expect(hasMore).toBe(false);
  expect(seen.sort()).toEqual(["global-one@default", "work-one@work"]);
});

it("reads and identifies a session through the root that owns its file", async () => {
  const file = await writeSession(workRoot(), "work-one");

  const identified = await source.identify(file, [cwd]);
  expect(identified).toMatchObject({ externalId: "work-one", accountId: "work", filePath: file });

  const read = await source.readSince(identified!, null);
  expect(read.messages).toHaveLength(1);
});

it("ignores a file outside every root", async () => {
  const stray = await writeSession(path.join(base, "stray"), "stray-one");
  expect(await source.identify(stray, [cwd])).toBeNull();
});

it("watches the roots of every account", () => {
  const watched = source.watchRoots([cwd]);
  expect(watched).toEqual(expect.arrayContaining([
    path.join(defaultRoot(), encodeWorkspaceDir(cwd)),
    path.join(workRoot(), encodeWorkspaceDir(cwd)),
  ]));
});
