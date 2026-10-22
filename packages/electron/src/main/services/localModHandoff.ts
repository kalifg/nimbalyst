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
