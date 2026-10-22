// @vitest-environment node
import { describe, it, expect } from "vitest";
import { acquireLocalModHandoff, withLocalModWork } from "../localModHandoff";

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
});
