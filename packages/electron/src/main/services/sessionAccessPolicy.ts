/**
 * Cross-project session access policy.
 *
 * Determines whether an AI session running in `callerWorkspacePath` is allowed
 * to discover, read, create, or control sessions in `targetWorkspacePath`.
 *
 * Access is granted when ANY of the following hold:
 * 1. `callerWorkspacePath` and `targetWorkspacePath` resolve to the same workspace identity.
 * 2. The caller project's `crossProjectSessionAccess.mode` is `'all'`, or is `'inherit'`
 *    while the application-level `defaultCrossProjectSessionMode` is `'all-projects'`.
 * 3. The effective mode is `'root-groups-and-allowlist'` / `'selected'`, and:
 *    - Both projects belong to the same `WorkspaceRootGroup` (e.g. `~/src/ChessCom`)
 *      with `allowCrossProjectSessions !== false`, OR
 *    - `targetWorkspacePath` is in the caller project's `allowedWorkspacePaths`, OR
 *    - `targetWorkspacePath` is inside one of the caller project's `allowedRootPaths`.
 */

import * as path from 'path';
import * as storeModule from '../utils/store';
import { sameWorkspaceIdentity } from '../utils/workspaceIdentity';
import { resolveProjectPath } from '../utils/workspaceDetection';

function normalizeDir(p: string): string {
  return path.normalize(path.resolve(p)).replace(/\/+$/, '');
}

export function isPathInsideRoot(childPath: string, rootPath: string): boolean {
  if (!childPath || !rootPath) return false;
  const normChild = normalizeDir(childPath);
  const normRoot = normalizeDir(rootPath);
  if (normChild === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normChild.startsWith(prefix);
}

/**
 * True if `callerWorkspacePath` has any cross-project session/tracker access
 * enabled (via a Workspace Root Group, explicit project/root allowlist, or
 * unrestricted mode). When false, `canAccessProjectSessions` can only ever
 * match `callerWorkspacePath` itself, so callers can skip cross-workspace
 * fallback queries.
 */
export function hasCrossProjectAccessConfigured(
  callerWorkspacePath: string | null | undefined,
): boolean {
  if (!callerWorkspacePath) return false;
  const callerProject = resolveProjectPath(callerWorkspacePath);

  let projectAccess: storeModule.CrossProjectSessionAccess = {
    mode: 'inherit',
    allowedWorkspacePaths: [],
    allowedRootPaths: [],
  };
  let defaultMode: storeModule.DefaultCrossProjectSessionMode = 'root-groups-and-allowlist';
  let rootGroups: storeModule.WorkspaceRootGroup[] = [];

  try {
    if (typeof storeModule.getProjectCrossProjectSessionAccess === 'function') {
      projectAccess = storeModule.getProjectCrossProjectSessionAccess(callerProject);
    }
  } catch {
    // Partial mock in unit test
  }
  try {
    if (typeof storeModule.getDefaultCrossProjectSessionMode === 'function') {
      defaultMode = storeModule.getDefaultCrossProjectSessionMode();
    }
  } catch {
    // Partial mock in unit test
  }
  try {
    if (typeof storeModule.getWorkspaceRootGroups === 'function') {
      rootGroups = storeModule.getWorkspaceRootGroups();
    }
  } catch {
    // Partial mock in unit test
  }

  if (projectAccess.mode === 'isolated') return false;
  if (projectAccess.mode === 'all') return true;
  if (projectAccess.mode === 'inherit') {
    if (defaultMode === 'isolated') return false;
    if (defaultMode === 'all-projects') return true;
  }

  if ((projectAccess.allowedWorkspacePaths?.length ?? 0) > 0) return true;
  if ((projectAccess.allowedRootPaths?.length ?? 0) > 0) return true;

  return rootGroups.some(
    (g) => g.allowCrossProjectSessions !== false && isPathInsideRoot(callerProject, g.path),
  );
}

/**
 * Check whether a session in `callerWorkspacePath` is allowed to read, create,
 * or control sessions in `targetWorkspacePath`.
 */
export function canAccessProjectSessions(
  callerWorkspacePath: string | null | undefined,
  targetWorkspacePath: string | null | undefined,
): boolean {
  if (!callerWorkspacePath || !targetWorkspacePath) {
    return false;
  }

  // Same project (including symlink/worktree/case aliases) is always allowed.
  if (sameWorkspaceIdentity(callerWorkspacePath, targetWorkspacePath)) {
    return true;
  }

  const callerProject = resolveProjectPath(callerWorkspacePath);
  const targetProject = resolveProjectPath(targetWorkspacePath);

  if (sameWorkspaceIdentity(callerProject, targetProject)) {
    return true;
  }

  let projectAccess: storeModule.CrossProjectSessionAccess = {
    mode: 'inherit',
    allowedWorkspacePaths: [],
    allowedRootPaths: [],
  };
  let defaultMode: storeModule.DefaultCrossProjectSessionMode = 'root-groups-and-allowlist';
  let rootGroups: storeModule.WorkspaceRootGroup[] = [];

  try {
    if (typeof storeModule.getProjectCrossProjectSessionAccess === 'function') {
      projectAccess = storeModule.getProjectCrossProjectSessionAccess(callerProject);
    }
  } catch {
    // Partial mock in unit test
  }
  try {
    if (typeof storeModule.getDefaultCrossProjectSessionMode === 'function') {
      defaultMode = storeModule.getDefaultCrossProjectSessionMode();
    }
  } catch {
    // Partial mock in unit test
  }
  try {
    if (typeof storeModule.getWorkspaceRootGroups === 'function') {
      rootGroups = storeModule.getWorkspaceRootGroups();
    }
  } catch {
    // Partial mock in unit test
  }

  if (projectAccess.mode === 'isolated') {
    return false;
  }
  if (projectAccess.mode === 'all') {
    return true;
  }
  if (projectAccess.mode === 'inherit') {
    if (defaultMode === 'isolated') {
      return false;
    }
    if (defaultMode === 'all-projects') {
      return true;
    }
  }

  // Shared Workspace Root Group (e.g. both projects live under ~/src/ChessCom)
  for (const group of rootGroups) {
    if (
      group.allowCrossProjectSessions !== false &&
      isPathInsideRoot(callerProject, group.path) &&
      (isPathInsideRoot(targetProject, group.path) || isPathInsideRoot(targetWorkspacePath, group.path))
    ) {
      return true;
    }
  }

  // Explicit per-project workspace allowlist
  for (const allowedWs of projectAccess.allowedWorkspacePaths ?? []) {
    if (
      sameWorkspaceIdentity(allowedWs, targetProject) ||
      sameWorkspaceIdentity(allowedWs, targetWorkspacePath)
    ) {
      return true;
    }
  }

  // Explicit per-project root directory allowlist
  for (const allowedRoot of projectAccess.allowedRootPaths ?? []) {
    if (
      isPathInsideRoot(targetProject, allowedRoot) ||
      isPathInsideRoot(targetWorkspacePath, allowedRoot)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validate and resolve an optional `workspacePath` parameter supplied to a
 * session tool (`create_session`, `spawn_session`, `list_worktrees`,
 * `list_recent_sessions`).
 *
 * Returns the caller's workspace when `requestedWorkspacePath` is omitted, or
 * the resolved target workspace if authorized. Throws if cross-project access
 * is not permitted.
 */
export function resolveTargetWorkspaceForSessionTool(
  callerWorkspacePath: string,
  requestedWorkspacePath?: string | null,
): string {
  const trimmed = typeof requestedWorkspacePath === 'string' ? requestedWorkspacePath.trim() : '';
  if (!trimmed) {
    return callerWorkspacePath;
  }
  const target = normalizeDir(trimmed);
  if (!canAccessProjectSessions(callerWorkspacePath, target)) {
    throw new Error(
      `Cross-project session access denied: workspace "${callerWorkspacePath}" is not authorized to access sessions in "${target}". ` +
        `Configure a Workspace Root Group or enable Cross-Project Session Access in Settings > Agent Permissions.`,
    );
  }
  return target;
}
