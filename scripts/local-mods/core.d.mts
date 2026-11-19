import type {
  LocalMod,
  ModQueue,
  ModSelection,
} from "../../packages/electron/src/shared/localMods";
export function identity(value: unknown): string;
export function createSelection(
  queue: {
    base: string;
    installed: LocalMod[];
    available: LocalMod[];
    removals?: LocalMod[];
  },
  selected: string[]
): ModSelection;
export function setModMembership(
  manifest: string,
  branch: string,
  include: boolean
): Promise<void>;
export function readQueue(
  repo: string,
  manifest: string,
  installed: ModSelection
): Promise<ModQueue>;
export function writeJson(path: string, value: unknown): Promise<void>;
export function lockStatus(path: string): Promise<"free" | "held" | "stale">;
export function acquireLock(path: string, id: string): Promise<void>;
export interface BundleFs {
  access(path: string): Promise<void>;
  lstat(path: string): Promise<import("node:fs").Stats>;
  readdir(path: string): Promise<string[]>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  readlink(path: string): Promise<string>;
  createReadStream(path: string): AsyncIterable<Buffer | string>;
}
export function hashBundle(root: string, fs?: BundleFs): Promise<string>;
export function validateBundle(
  path: string,
  selection: ModSelection,
  fs?: BundleFs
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
