import * as path from "node:path";
import type {
  ExternalCursor,
  ExternalDiscoverOptions,
  ExternalDiscoveryPage,
  ExternalProviderId,
  ExternalReadOptions,
  ExternalReadResult,
  ExternalSessionRef,
  ExternalSessionSource,
} from "./types";

export interface AccountRoot {
  accountId: string;
  source: ExternalSessionSource;
}

/**
 * One provider's sessions across the log directories of every account, so a
 * project shows its sessions whichever login ran them. Each ref carries the
 * account that holds it, and reads go to the directory that owns the file.
 */
export class MultiRootSource implements ExternalSessionSource {
  private readonly pageIndex = new Map<string, number>();

  constructor(
    readonly providerId: ExternalProviderId,
    private readonly roots: readonly AccountRoot[]
  ) {}

  watchRoots(workspaces: string[]): string[] {
    return [...new Set(this.roots.flatMap(({ source }) => source.watchRoots(workspaces)))];
  }

  async discover(
    workspacePath: string,
    options?: ExternalDiscoverOptions
  ): Promise<ExternalSessionRef[]> {
    const refs: ExternalSessionRef[] = [];
    for (const root of this.roots)
      refs.push(...(await root.source.discover(workspacePath, options)).map(ref => this.tag(root, ref)));
    return refs;
  }

  async identify(
    filePath: string,
    workspacePaths: string[]
  ): Promise<ExternalSessionRef | null> {
    const owner = this.ownerOf(filePath);
    const ref = owner && (await owner.source.identify(filePath, workspacePaths));
    return owner && ref ? this.tag(owner, ref) : null;
  }

  async discoverPage(workspacePath?: string): Promise<ExternalDiscoveryPage> {
    const key = workspacePath ?? "*";
    const index = this.pageIndex.get(key) ?? 0;
    const root = this.roots[index];
    const page = await root.source.discoverPage(workspacePath);
    const sessions = page.sessions.map(ref => this.tag(root, ref));
    const hasMore = page.hasMore || index + 1 < this.roots.length;
    if (page.hasMore) return { sessions, hasMore };
    if (hasMore) this.pageIndex.set(key, index + 1);
    else this.pageIndex.delete(key);
    return { sessions, hasMore };
  }

  readSince(
    ref: ExternalSessionRef,
    cursor: ExternalCursor | null,
    options?: ExternalReadOptions
  ): Promise<ExternalReadResult> {
    const owner = this.ownerOf(ref.filePath);
    if (!owner) throw new Error("External session is outside every account directory");
    return owner.source.readSince(ref, cursor, options);
  }

  async dispose(): Promise<void> {
    await Promise.all(this.roots.map(({ source }) => source.dispose()));
  }

  private tag({ accountId }: AccountRoot, ref: ExternalSessionRef): ExternalSessionRef {
    return { ...ref, accountId };
  }

  private ownerOf(filePath: string): AccountRoot | undefined {
    return this.roots.find(({ source }) => {
      if (!source.root) return false;
      const relative = path.relative(source.root, filePath);
      return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
    });
  }
}
