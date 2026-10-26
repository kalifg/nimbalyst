/**
 * Queries behind cross-project linking: the pickers that attach a task or a
 * session to a PR or a task, and finding the project that owns a GitHub remote.
 *
 * Picker search has to run in SQL over every accessible project: a capped
 * "most recently updated" list filtered in the renderer cannot find an older
 * item, however exactly its title is typed.
 */

import { sameWorkspaceIdentity } from '../utils/workspaceIdentity';

type LinkDatabase = {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

/** Whether the calling project may see items and sessions stored under `workspacePath`. */
export type CanAccessWorkspace = (workspacePath: string) => boolean;

export interface LinkSearchOptions {
  query?: string;
  excludeIds?: readonly string[];
  limit?: number;
}

export const DEFAULT_LINK_SEARCH_LIMIT = 20;
const MAX_LINK_SEARCH_LIMIT = 100;

/** Rows of this type are the PRs themselves; linking a PR to one is meaningless. */
const PULL_REQUEST_TRACKER_TYPE = 'github-pr';

function clampLimit(limit: number | undefined): number {
  if (!Number.isInteger(limit) || (limit as number) <= 0) return DEFAULT_LINK_SEARCH_LIMIT;
  return Math.min(limit as number, MAX_LINK_SEARCH_LIMIT);
}

function containsPattern(query: string): string {
  return `%${query.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function projectName(workspacePath: string): string {
  return workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? workspacePath;
}

class SqlParams {
  readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

async function accessibleWorkspaces(
  db: LinkDatabase,
  sql: string,
  canAccess: CanAccessWorkspace,
): Promise<string[]> {
  const { rows } = await db.query<{ workspace: string | null }>(sql);
  return rows
    .map((row) => row.workspace)
    .filter((workspace): workspace is string => Boolean(workspace) && canAccess(workspace as string));
}

interface SearchPlan {
  table: string;
  columns: string;
  workspaceColumn: string;
  orderColumn: string;
  conditions: string[];
  matchColumns: string[];
}

async function runLinkSearch<T>(
  db: LinkDatabase,
  canAccess: CanAccessWorkspace,
  options: LinkSearchOptions,
  plan: SearchPlan,
): Promise<T[]> {
  const workspaces = await accessibleWorkspaces(
    db,
    `SELECT DISTINCT ${plan.workspaceColumn} AS workspace FROM ${plan.table}`,
    canAccess,
  );
  if (workspaces.length === 0) return [];

  const params = new SqlParams();
  const where = [`${plan.workspaceColumn} = ANY(${params.add(workspaces)})`, ...plan.conditions];

  const excludeIds = (options.excludeIds ?? []).filter(Boolean);
  if (excludeIds.length > 0) where.push(`NOT (id = ANY(${params.add(excludeIds)}))`);

  const query = options.query?.trim().toLowerCase();
  if (query) {
    const pattern = params.add(containsPattern(query));
    const matches = plan.matchColumns.map((column) => `LOWER(${column}) LIKE ${pattern} ESCAPE '\\'`);
    const namedProjects = workspaces.filter((workspace) => projectName(workspace).toLowerCase().includes(query));
    if (namedProjects.length > 0) {
      matches.push(`${plan.workspaceColumn} = ANY(${params.add(namedProjects)})`);
    }
    where.push(`(${matches.join(' OR ')})`);
  }

  const limit = params.add(clampLimit(options.limit));
  const { rows } = await db.query<T>(
    `SELECT ${plan.columns} FROM ${plan.table}
     WHERE ${where.join(' AND ')}
     ORDER BY ${plan.orderColumn} DESC
     LIMIT ${limit}`,
    params.values,
  );
  return rows;
}

/**
 * Tracker rows a picker may link, most recently updated first. Matches the
 * title, the issue key, or the name of the project the item lives in.
 */
export function searchLinkableTrackerRows<T = Record<string, unknown>>(
  db: LinkDatabase,
  canAccess: CanAccessWorkspace,
  options: LinkSearchOptions = {},
): Promise<T[]> {
  return runLinkSearch<T>(db, canAccess, options, {
    table: 'tracker_items',
    columns: '*',
    workspaceColumn: 'workspace',
    orderColumn: 'updated',
    conditions: [
      'COALESCE(archived, FALSE) = FALSE',
      'deleted_at IS NULL',
      `type <> '${PULL_REQUEST_TRACKER_TYPE}'`,
    ],
    matchColumns: ['title', 'issue_key'],
  });
}

export const LINKABLE_SESSION_COLUMNS = `id, title, provider, model, session_type, workspace_id, worktree_id,
       parent_session_id, created_at, updated_at, is_archived, is_pinned, metadata`;

/**
 * Unarchived sessions a picker may link, most recently updated first. Matches
 * the title, provider, session id, or project name. Workstream containers are
 * groupings, not work, so they are never offered.
 */
export function searchLinkableSessionRows<T = Record<string, unknown>>(
  db: LinkDatabase,
  canAccess: CanAccessWorkspace,
  options: LinkSearchOptions = {},
): Promise<T[]> {
  return runLinkSearch<T>(db, canAccess, options, {
    table: 'ai_sessions',
    columns: LINKABLE_SESSION_COLUMNS,
    workspaceColumn: 'workspace_id',
    orderColumn: 'updated_at',
    conditions: [
      '(is_archived = FALSE OR is_archived IS NULL)',
      "(session_type IS NULL OR session_type != 'workstream')",
    ],
    matchColumns: ['title', 'provider', 'id'],
  });
}

/**
 * The project whose PR list holds `remote`, preferring the caller's own and
 * then the one fetched most recently. Null when no usable project has ever
 * listed that repository's PRs.
 */
export async function resolveWorkspaceForRemote(
  db: LinkDatabase,
  callerWorkspacePath: string,
  remote: string,
  isUsable: CanAccessWorkspace,
): Promise<string | null> {
  const { rows } = await db.query<{ workspace_id: string | null }>(
    `SELECT workspace_id, MAX(fetched_at) AS last_fetched
     FROM pull_requests
     WHERE LOWER(remote) = $1
     GROUP BY workspace_id
     ORDER BY last_fetched DESC`,
    [remote.trim().toLowerCase()],
  );
  const candidates = rows
    .map((row) => row.workspace_id)
    .filter((workspace): workspace is string => Boolean(workspace) && isUsable(workspace as string));
  return candidates.find((workspace) => sameWorkspaceIdentity(workspace, callerWorkspacePath))
    ?? candidates[0]
    ?? null;
}
