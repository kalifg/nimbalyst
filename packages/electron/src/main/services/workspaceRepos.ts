/**
 * Repository resolution for multi-root workspaces.
 *
 * The codebase historically equated "workspace path" with "the git repo". Once
 * a workspace can span several roots that stops holding: a root may be its own
 * repo, may be no repo at all, or may be a container holding several repos.
 * Everything git-related resolves through here instead of assuming the root.
 *
 * Two questions, deliberately answered by different mechanisms:
 *
 * - "Which repo owns THIS file?" -- `resolveRepoForFile`, exact, per file, via
 *   the existing `findGitRootForFile` walk. This is what status, diff, blame,
 *   and commit grouping need, and it handles submodules and nested repos for
 *   free because it walks up from the file.
 * - "Which repos does this workspace contain?" -- `listWorkspaceRepos`, a
 *   bounded scan used only to populate pickers and register ref watchers. It is
 *   lazy and cached because it touches the filesystem.
 */

import { existsSync, readdirSync, realpathSync } from 'fs';
import { isAbsolute, join, resolve as resolvePath } from 'path';
import * as storeModule from '../utils/store';
import { getAttachedFolders, getWorkspaceRoots } from '../utils/store';
import { readProjectAdditionalDirectoriesSync, resolveProjectPath } from '../utils/workspaceDetection';
import { findGitRootForFile } from './GitStatusService';
import { isPathInWorkspace } from '../../shared/pathUtils';
import { logger } from '../utils/logger';

/**
 * Discovered repos per root. Repos do not appear or vanish during a session in
 * any way we need to react to, and the scan is a `readdirSync` per root, so a
 * plain memo is enough. Cleared on attach/detach and by tests.
 */
const reposByRoot = new Map<string, string[]>();

/** Test-only, and called on attach/detach so a new root is scanned once. */
export function clearWorkspaceRepoCache(rootPath?: string): void {
  if (rootPath) {
    reposByRoot.delete(rootPath);
  } else {
    reposByRoot.clear();
  }
}

function isRepo(dir: string): boolean {
  try {
    return existsSync(join(dir, '.git'));
  } catch {
    return false;
  }
}

/**
 * Repos directly under a root.
 *
 * A root that is itself a repo answers with just itself: its nested repos and
 * submodules are reached per file by `resolveRepoForFile`, and listing them
 * here would put every submodule in the repo picker. A root that is NOT a repo
 * is treated as a container and scanned one level down -- deep enough for the
 * "folder full of checkouts" case, shallow enough that attaching a large
 * directory does not walk it.
 */
function scanRootForRepos(rootPath: string): string[] {
  if (isRepo(rootPath)) {
    return [rootPath];
  }

  try {
    return readdirSync(rootPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => join(rootPath, entry.name))
      .filter(isRepo);
  } catch (error) {
    logger.main.warn('[workspaceRepos] Could not scan root for repos:', rootPath, error);
    return [];
  }
}

/** Repos under one root, cached. */
export function listReposForRoot(rootPath: string): string[] {
  let repos = reposByRoot.get(rootPath);
  if (!repos) {
    repos = scanRootForRepos(rootPath);
    reposByRoot.set(rootPath, repos);
  }
  return repos;
}

/**
 * Every repo this workspace spans, in root order, deduplicated. Empty when no
 * root is or contains a repo -- a perfectly valid workspace, and callers must
 * handle it rather than assuming index 0 exists.
 */
export function listWorkspaceRepos(workspacePath: string): string[] {
  const seen = new Set<string>();
  const repos: string[] = [];
  for (const rootPath of getWorkspaceRoots(workspacePath)) {
    for (const repo of listReposForRoot(rootPath)) {
      if (!seen.has(repo)) {
        seen.add(repo);
        repos.push(repo);
      }
    }
  }
  return repos;
}

/**
 * Every path a workspace-wide git scan has to visit: each root, plus each repo
 * discovered under it.
 *
 * A root that is itself a repo contributes only itself. A CONTAINER root -- one
 * that holds `checkouts/a` and `checkouts/b` -- is not a repo, so asking git
 * about the root returns nothing; its discovered repos have to be visited
 * individually or attached folders get no status at all. The roots stay in the
 * list so a repo created after the discovery cache warmed (`git init` mid
 * session) still answers.
 */
export function listRepoScanPaths(workspacePath: string): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const rootPath of getWorkspaceRoots(workspacePath)) {
    for (const candidate of [rootPath, ...listReposForRoot(rootPath)]) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        paths.push(candidate);
      }
    }
  }
  return paths;
}

/**
 * Extra roots (beyond the primary checkout itself) where this workspace allows
 * git commits: attached folders, enclosing Workspace Root Groups with
 * `allowGitCommits`, global default directories with `allowGitCommits`, and
 * project additional directories that have not disabled git commits.
 */
export function getExtraCommitRootsForWorkspace(workspacePath: string): string[] {
  if (!workspacePath) return [];
  const seen = new Set<string>();
  const roots: string[] = [];
  const addRoot = (candidate: string | undefined | null) => {
    if (!candidate || typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    roots.push(trimmed);
  };

  try {
    if (typeof getAttachedFolders === 'function') {
      for (const attached of getAttachedFolders(workspacePath)) {
        addRoot(attached);
      }
    }
  } catch {
    // Ignore partial-mock errors in isolated unit tests
  }

  const projectPath = resolveProjectPath(workspacePath);

  try {
    if (typeof storeModule.findEnclosingWorkspaceRootGroups === 'function') {
      for (const group of storeModule.findEnclosingWorkspaceRootGroups(projectPath)) {
        if (group.allowGitCommits !== false) {
          addRoot(group.path);
        }
      }
    }
  } catch {
    // Ignore store access or partial-mock errors in isolated unit tests
  }

  try {
    if (typeof storeModule.getGlobalDefaultDirectories === 'function') {
      for (const dir of storeModule.getGlobalDefaultDirectories()) {
        if (dir.allowGitCommits !== false) {
          addRoot(dir.path);
        }
      }
    }
  } catch {
    // Ignore store access or partial-mock errors in isolated unit tests
  }

  try {
    let disabledList: string[] = [];
    try {
      if (typeof storeModule.getProjectCommitDisabledDirectories === 'function') {
        disabledList = storeModule.getProjectCommitDisabledDirectories(projectPath);
      }
    } catch {
      // Ignore partial-mock errors in isolated unit tests
    }
    const disabled = new Set(disabledList);
    for (const dir of readProjectAdditionalDirectoriesSync(projectPath)) {
      if (!disabled.has(dir)) {
        addRoot(dir);
      }
    }
  } catch {
    // Ignore in isolated unit tests
  }

  return roots;
}

/**
 * All roots where git commits are allowed for `workspacePath`: the workspace
 * roots (primary + attached) plus any configured Root Groups, global default
 * commit directories, and project additional directories.
 */
export function getCommitAllowedRoots(workspacePath: string): string[] {
  const roots = getWorkspaceRoots(workspacePath);
  const extra = getExtraCommitRootsForWorkspace(workspacePath);
  if (extra.length === 0) return roots;
  const seen = new Set(roots);
  return [...roots, ...extra.filter((r) => !seen.has(r) && !!seen.add(r))];
}

function tryRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Whether `targetPath` (such as a registered sibling worktree) is inside an
 * explicitly trusted commit root for `workspacePath` (attached folder,
 * Workspace Root Group with `allowGitCommits`, Global Default Directory with
 * `allowGitCommits`, or project `additionalDirectories` with commits enabled).
 */
export function isPathInTrustedCommitRoots(
  workspacePath: string | null | undefined,
  targetPath: string | null | undefined,
  extraRoots?: string[],
): boolean {
  if (!targetPath) return false;
  const roots = [
    ...(workspacePath ? getExtraCommitRootsForWorkspace(workspacePath) : []),
    ...(extraRoots ?? []),
  ];
  if (roots.length === 0) return false;
  const realTarget = tryRealpath(targetPath);
  return roots.some((root) => {
    if (!root) return false;
    if (isPathInWorkspace(targetPath, root)) return true;
    const realRoot = tryRealpath(root);
    if (realRoot && isPathInWorkspace(targetPath, realRoot)) return true;
    if (realTarget && isPathInWorkspace(realTarget, root)) return true;
    if (realTarget && realRoot && isPathInWorkspace(realTarget, realRoot)) return true;
    return false;
  });
}

/**
 * The roots a resolution should consider.
 *
 * `extraRoots` exists for the worktree case. Attached folders and project
 * permissions are stored under the primary workspace's key, so a worktree
 * caller supplies the parent workspace's extra commit roots here.
 */
function rootsFor(workspacePath: string, extraRoots?: string[]): string[] {
  const roots = getCommitAllowedRoots(workspacePath);
  if (!extraRoots?.length) return roots;
  const seen = new Set(roots);
  return [...roots, ...extraRoots.filter((root) => !seen.has(root) && !!seen.add(root))];
}

/**
 * Extra roots that a commit against `commitPath` should still consider.
 *
 * A worktree session commits against the worktree, not the workspace, and
 * attached folders / project permissions are stored under the workspace's key.
 * Returns the parent workspace's extra commit roots in that case and nothing at
 * all for an ordinary session, where `getCommitAllowedRoots` already includes
 * them.
 */
export function resolveExtraCommitRoots(
  commitPath: string,
  sessionWorkspacePath?: string | null,
): string[] {
  if (!sessionWorkspacePath) return [];
  if (resolvePath(sessionWorkspacePath) === resolvePath(commitPath)) return [];
  return getExtraCommitRootsForWorkspace(sessionWorkspacePath);
}

/**
 * The repo that owns `filePath`, or null when the file is in no repo (or in no
 * root of this workspace).
 *
 * Resolves within the file's own root, so a file in an attached folder is never
 * attributed to the primary root's repo.
 */
export function resolveRepoForFile(
  workspacePath: string,
  filePath: string,
  extraRoots?: string[],
): string | null {
  const roots = rootsFor(workspacePath, extraRoots);

  // Deepest containing root first: a root nested inside another root bounds the
  // walk more tightly, which is what its own `.git` deserves.
  const owningRoots = roots
    .filter((root) => isPathInWorkspace(filePath, root))
    .sort((a, b) => b.length - a.length);

  for (const root of owningRoots) {
    const repo = findGitRootForFile(filePath, root);
    if (repo) return repo;
  }
  return null;
}

/**
 * The repo a workspace-level git action should default to: the primary root's
 * repo when it has one, otherwise the first repo found in root order.
 *
 * Returns null for a workspace with no repos at all.
 */
export function resolveDefaultRepo(workspacePath: string): string | null {
  return listWorkspaceRepos(workspacePath)[0] ?? null;
}

/**
 * The single repo a commit proposal targets, or the groups it wrongly spans.
 *
 * One proposal is one commit in one repo. A list spanning repos would put N
 * commits behind a single approval, all sharing one message, with only the
 * first hash ever shown -- the exact shape that hid multi-repo commits for a
 * release. Callers reject that and let the agent make one call per group.
 *
 * Files in no repo do not make a proposal cross-repo: they are reported as
 * uncommittable after the commit, which is already correct.
 */
export function scopeProposalToRepo(
  workspacePath: string,
  filePaths: string[],
  extraRoots?: string[],
):
  | { ok: true; repoPath: string | null }
  | { ok: false; groups: Array<{ repoPath: string; files: string[] }> } {
  const absolute = filePaths.map((filePath) =>
    isAbsolute(filePath) ? filePath : resolvePath(workspacePath, filePath),
  );
  const groups = groupFilesByRepo(workspacePath, absolute, extraRoots);
  groups.delete(null);

  const repoPaths = [...groups.keys()].filter((repo): repo is string => repo !== null);
  if (repoPaths.length <= 1) {
    return { ok: true, repoPath: repoPaths[0] ?? null };
  }
  return {
    ok: false,
    groups: repoPaths.map((repoPath) => ({ repoPath, files: groups.get(repoPath)! })),
  };
}

/**
 * Group file paths by the workspace ROOT that owns them, primary root first.
 *
 * This is the coarser sibling of `groupFilesByRepo`, for the several services
 * whose repo walk is bounded by the path they are handed -- ask them about the
 * primary root alone and a file in an attached folder resolves to no repo at
 * all. Anything the roots do not contain stays with the primary root, which is
 * also where a relative path resolves.
 */
export function groupFilesByRoot(
  workspacePath: string,
  filePaths: string[],
): Map<string, string[]> {
  const roots = getCommitAllowedRoots(workspacePath);
  const groups = new Map<string, string[]>();

  for (const filePath of filePaths) {
    // Deepest containing root wins (including workspacePath itself when the
    // file is inside the primary root, so an enclosing Root Group like
    // ~/src/ChessCom does not steal files that belong to workspacePath).
    // Relative or unmatched paths fall back to the primary root.
    const owningRoot = roots
      .filter((root) => isPathInWorkspace(filePath, root))
      .sort((a, b) => b.length - a.length)[0] ?? workspacePath;

    const existing = groups.get(owningRoot);
    if (existing) existing.push(filePath);
    else groups.set(owningRoot, [filePath]);
  }
  return groups;
}

/**
 * Group file paths by the repo that owns them, in root order. Files in no repo
 * land under the `null` key so callers can report them rather than silently
 * dropping them.
 */
export function groupFilesByRepo(
  workspacePath: string,
  filePaths: string[],
  extraRoots?: string[],
): Map<string | null, string[]> {
  const groups = new Map<string | null, string[]>();
  for (const filePath of filePaths) {
    const repo = resolveRepoForFile(workspacePath, filePath, extraRoots);
    const existing = groups.get(repo);
    if (existing) {
      existing.push(filePath);
    } else {
      groups.set(repo, [filePath]);
    }
  }
  return groups;
}
