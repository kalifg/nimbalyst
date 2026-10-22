import type {
  LocalMod,
  ModQueue,
  ModSelection,
} from "../../packages/electron/src/shared/localMods";
export function identity(value: unknown): string;
export function createSelection(
  queue: { base: string; installed: LocalMod[]; available: LocalMod[] },
  selected: string[]
): ModSelection;
export function readQueue(
  repo: string,
  manifest: string,
  installed: ModSelection
): Promise<ModQueue>;
export function writeJson(path: string, value: unknown): Promise<void>;
export function hashBundle(root: string): Promise<string>;
export function validateBundle(
  path: string,
  selection: ModSelection
): Promise<string>;
export function verifyManifest(
  actual: ModSelection,
  expected: ModSelection
): void;
export function run(
  command: string,
  args: string[],
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    log?: (text: string) => void;
  }
): Promise<string>;
