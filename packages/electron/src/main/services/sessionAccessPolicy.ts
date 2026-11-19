/**
 * Cross-project access policy.
 *
 * Decides whether an AI session running in `callerWorkspacePath` may discover,
 * read, create, or control sessions, tracker items, and PR links in
 * `targetWorkspacePath`. Every local project may reach every other one; this is
 * the single place to reintroduce restrictions if they are ever needed.
 */

import * as path from 'path';

function normalizeDir(p: string): string {
  return path.normalize(path.resolve(p)).replace(/\/+$/, '');
}

export function canAccessProjectSessions(
  callerWorkspacePath: string | null | undefined,
  targetWorkspacePath: string | null | undefined,
): boolean {
  return Boolean(callerWorkspacePath && targetWorkspacePath);
}

/**
 * Validate and resolve an optional `workspacePath` parameter supplied to a
 * session or tracker tool (`create_session`, `spawn_session`, `list_worktrees`,
 * `list_recent_sessions`, `tracker_*`).
 *
 * Returns the caller's workspace when `requestedWorkspacePath` is omitted, or
 * the normalized target workspace. Throws if access is not permitted.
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
      `Cross-project access denied: workspace "${callerWorkspacePath}" may not access "${target}".`,
    );
  }
  return target;
}
