// @vitest-environment node
import * as path from "node:path";
import { expect, it } from "vitest";
import { createAccountAwareSources } from "../accountSources";

it("reads each configured account's logs next to the global ones, per provider", () => {
  const sources = createAccountAwareSources([
    { id: "work", provider: "claude-code", label: "Work", configDir: "/accounts/claude-work" },
    { id: "codex-2", provider: "openai-codex", label: "Codex 2", configDir: "/accounts/codex-2" },
  ]);

  expect(sources.map(source => source.providerId)).toEqual(["claude-code", "openai-codex"]);
  const watched = (index: number) => sources[index].watchRoots(["/workspace/proj"]).join("\n");
  expect(watched(0)).toContain(path.join("/accounts/claude-work", "projects"));
  expect(watched(0)).not.toContain("/accounts/codex-2");
  expect(watched(1)).toContain(path.join("/accounts/codex-2", "sessions"));
});
