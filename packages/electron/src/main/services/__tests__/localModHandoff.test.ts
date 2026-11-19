// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  acquireLocalModHandoff,
  countLocalModTerminals,
  withLocalModWork,
} from "../localModHandoff";

describe("local update handoff", () => {
  it("cannot acquire while work is starting; blocks new work under lease and releases on cancel", async () => {
    let settle!: () => void;
    const starting = withLocalModWork(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        })
    )();
    expect(acquireLocalModHandoff()).toBeNull();
    settle();
    await starting;
    const release = acquireLocalModHandoff();
    expect(release).not.toBeNull();
    const work = withLocalModWork(async () => "accepted");
    await expect(work()).rejects.toThrow("installing");
    release!();
    await expect(work()).resolves.toBe("accepted");
  });
  it("Claude CLI terminals never block; idle shells don't; running and unreporting shells do", () => {
    expect(
      countLocalModTerminals([
        { shell: { provider: "claude-code-cli" } },
        { isCommandRunning: true, shell: { provider: "claude-code-cli" } },
        { isCommandRunning: false, shell: {} },
        { isCommandRunning: true, shell: {} },
        { shell: {} },
      ])
    ).toEqual({ busy: 1, untracked: 1 });
  });
});
