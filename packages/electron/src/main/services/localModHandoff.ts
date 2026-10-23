// A synchronous lease spans the final activity check and graceful app exit.
let leased = false;
let inFlight = 0;
export function assertLocalModWorkAllowed(): void {
  if (leased)
    throw new Error(
      "Nimbalyst is installing an approved local update. Try again after restart."
    );
}
export function withLocalModWork<A extends unknown[], R>(
  work: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
  return async (...args) => {
    assertLocalModWorkAllowed();
    inFlight++;
    try {
      return await work(...args);
    } finally {
      inFlight--;
    }
  };
}
export function acquireLocalModHandoff(): (() => void) | null {
  if (leased || inFlight > 0) return null;
  leased = true;
  return () => {
    leased = false;
  };
}
export function localModWorkInFlight(): number {
  return inFlight;
}
/**
 * Claude CLI terminals report their turns through session state, so the agent
 * check covers them. Shells that never report command state stay blockers.
 */
export function countLocalModTerminals(
  terminals: Iterable<{
    isCommandRunning?: boolean;
    shell: { provider?: string };
  }>
): { busy: number; untracked: number } {
  let busy = 0,
    untracked = 0;
  for (const terminal of terminals) {
    if (terminal.shell.provider === "claude-code-cli") continue;
    if (terminal.isCommandRunning === true) busy++;
    else if (terminal.isCommandRunning === undefined) untracked++;
  }
  return { busy, untracked };
}
