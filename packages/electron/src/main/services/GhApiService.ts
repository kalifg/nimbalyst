/**
 * GhApiService - Single source of truth for every GitHub call from Nimbalyst.
 *
 * All requests are routed through `gh api ...` subprocesses, which means
 * Nimbalyst never sees or stores a GitHub credential — `gh` handles auth,
 * rate-limit headers, host routing (GitHub Enterprise), and ETag caching
 * via its `--cache <seconds>` flag.
 *
 * Methods accept a `workspaceId` so cached rows persist scoped to a project,
 * and a `Remote` (owner/repo string) which is opaque to this service.
 */

import { spawn } from 'child_process';
import { createHash } from 'node:crypto';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import log from 'electron-log/main';
import type {
  PullRequestRow,
  PullRequestFileRow,
  PullRequestCommitRow,
  PullRequestCheckRow,
  PullRequestsStore,
  Reviewer,
} from './PullRequestsStore';
import type {
  GithubIssueCommentRow,
  GithubIssueEventRow,
  GithubIssueRow,
  GithubIssuesStore,
} from './GithubIssuesStore';
import {
  createGhIssueApi,
  type GhIssueApi,
  type GithubIssueListOptions,
} from './GhApiService.issues';
import {
  GhApiError,
  buildApiArgs,
  getGhApiEndpoint,
  getGhApiMethod,
  parsePagedJson,
} from './ghApiHelpers';

export {
  GH_WORKFLOW_SCOPE_REFRESH_COMMAND,
  GhApiError,
  buildApiArgs,
  getGhApiEndpoint,
  getWorkflowScopeRecoveryMessage,
  parsePagedJson,
} from './ghApiHelpers';

const logger = log.scope('GhApiService');

const SPAWN_TIMEOUT_MS = 30_000;
const DEFAULT_CACHE_LIST_SECONDS = 60;
const DEFAULT_CACHE_DETAIL_SECONDS = 30;
/** Page size for paginated REST fetches (`per_page=N`) and GraphQL `first:N`. */
const API_PAGE_SIZE = 100;
const PULL_REQUEST_ACTIVITY_BATCH_SIZE = 50;
const PULL_REQUEST_ACTIVITY_CONCURRENCY = 3;
const PULL_REQUEST_DETAIL_CONCURRENCY = 5;

/**
 * GraphQL query for a PR's inline review threads. Extracted and exported so the
 * `first:` page-size interpolation is covered by a unit test — it must produce
 * a template literal (`first:100`), not the literal text `${API_PAGE_SIZE}`.
 */
export function buildReviewThreadsQuery(pageSize: number = API_PAGE_SIZE): string {
  return (
    `query($owner:String!,$name:String!,$number:Int!){` +
    `repository(owner:$owner,name:$name){pullRequest(number:$number){` +
    `reviewThreads(first:${pageSize}){nodes{id isResolved isOutdated path line ` +
    `comments(first:${pageSize}){nodes{id author{login} body createdAt url}}} ` +
    `pageInfo{hasNextPage}}}}}`
  );
}

interface PullRequestActivityNode {
  __typename: 'PullRequestCommit' | 'IssueComment' | 'PullRequestReview';
  commit?: {
    committedDate?: string | null;
    pushedDate?: string | null;
  };
  createdAt?: string | null;
  submittedAt?: string | null;
  updatedAt?: string | null;
}

export interface PullRequestActivityPayload {
  number: number;
  createdAt: string;
  /** GitHub's aggregate timestamp; intentionally not used as meaningful activity. */
  updatedAt?: string;
  timelineItems?: {
    nodes?: PullRequestActivityNode[] | null;
  } | null;
}

/**
 * GitHub's aggregate PR `updatedAt` changes when the base branch is updated,
 * which can stamp every open PR with the same time. Query the most recent
 * human/head activity separately so the list remains useful after that churn.
 */
export function buildPullRequestActivityQuery(numbers: number[]): string {
  const uniqueNumbers = Array.from(new Set(numbers.filter((number) => Number.isInteger(number) && number > 0)));
  const pullRequests = uniqueNumbers
    .map(
      (number, index) =>
        `pr${index}:pullRequest(number:${number}){number createdAt ` +
        `timelineItems(last:1,itemTypes:[PULL_REQUEST_COMMIT,ISSUE_COMMENT,PULL_REQUEST_REVIEW]){` +
        `nodes{__typename ... on PullRequestCommit{commit{committedDate pushedDate}} ` +
        `... on IssueComment{createdAt updatedAt} ` +
        `... on PullRequestReview{submittedAt updatedAt}}}}`,
    )
    .join(' ');
  return `query($owner:String!,$name:String!){` + `repository(owner:$owner,name:$name){${pullRequests}}}`;
}

function parseActivityTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Return the latest commit/comment/review time, never the aggregate PR updatedAt. */
export function derivePullRequestActivityAt(payload: PullRequestActivityPayload): number {
  const timestamps = [parseActivityTimestamp(payload.createdAt)];
  for (const node of payload.timelineItems?.nodes ?? []) {
    timestamps.push(
      parseActivityTimestamp(node.commit?.committedDate),
      parseActivityTimestamp(node.commit?.pushedDate),
      parseActivityTimestamp(node.createdAt),
      parseActivityTimestamp(node.submittedAt),
      parseActivityTimestamp(node.updatedAt),
    );
  }
  const valid = timestamps.filter((value): value is number => value != null);
  return valid.length > 0 ? Math.max(...valid) : 0;
}

/**
 * The `gh` executable to spawn. Honors `NIMBALYST_GH_PATH` so E2E tests can
 * point at a stub and users can pin a non-standard install location; falls
 * back to resolving `gh` on PATH.
 */
function ghCommand(): string {
  return process.env.NIMBALYST_GH_PATH || 'gh';
}

export type Remote = string; // "owner/repo"

export interface ListFilters {
  state?: 'open' | 'closed' | 'all';
  awaitingMyReview?: boolean;
  createdByMe?: boolean;
  withConflicts?: boolean;
  search?: string;
  /** Read available rows without waiting for GitHub. */
  cacheOnly?: boolean;
  /** Reuse a recently completed poll instead of issuing another request. */
  preferCached?: boolean;
}

export interface TimelineEntry {
  id: string;
  type: 'issue_comment' | 'review' | 'review_comment';
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  body: string;
  state?: string;
  createdAt: number;
  url: string | null;
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';

export interface RepoPermissions {
  admin: boolean;
  maintain: boolean;
  push: boolean;
  triage: boolean;
  pull: boolean;
}

/**
 * Everything the renderer needs to decide which PR action buttons to show,
 * all derived from `gh` (the authenticated user's repo permissions + the
 * repo's allowed merge methods). No button is shown that the user's access
 * doesn't permit.
 */
export interface RepoCapabilities {
  viewerLogin: string | null;
  permissions: RepoPermissions;
  allowSquashMerge: boolean;
  allowMergeCommit: boolean;
  allowRebaseMerge: boolean;
  deleteBranchOnMerge: boolean;
}

export interface MergeResult {
  sha: string | null;
  merged: boolean;
  message?: string;
}

export interface ReviewThreadComment {
  id: string;
  authorLogin: string | null;
  body: string;
  createdAt: number;
  url: string | null;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  comments: ReviewThreadComment[];
}

export interface ReviewThreadsResult {
  threads: ReviewThread[];
  /** True when the PR has more than the fetched page of threads. */
  truncated: boolean;
}

interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/**
 * Common-install-location PATH for spawning `gh`. Mirrors GhCliDetector —
 * Electron's child-process PATH on macOS/Linux GUI launches frequently
 * omits `/usr/local/bin` and `/opt/homebrew/bin`.
 */
function getEnhancedPath(): string {
  const currentPath = process.env.PATH || '';
  const additionalPaths: string[] = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    additionalPaths.push(path.join(appData, 'npm'));
    additionalPaths.push(path.join(os.homedir(), 'AppData', 'Roaming', 'npm'));
    additionalPaths.push(path.join(os.homedir(), '.local', 'bin'));
    additionalPaths.push('C:\\Program Files\\GitHub CLI');
  } else {
    additionalPaths.push(path.join(os.homedir(), '.local', 'bin'));
    additionalPaths.push(path.join(os.homedir(), '.npm-global', 'bin'));
    additionalPaths.push('/usr/local/bin');
    additionalPaths.push('/opt/homebrew/bin');
  }
  const separator = process.platform === 'win32' ? ';' : ':';
  return [...additionalPaths, currentPath].join(separator);
}

async function spawnGhApi(args: string[], token?: string): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: getEnhancedPath(),
      NO_COLOR: '1',
      // By default gh resolves auth itself (active account). When a project
      // pins a specific account, we pass that account's token (fetched from
      // gh's own keyring) for this one spawn only — never persisted by us.
    };
    if (token) {
      env.GH_TOKEN = token;
    }

    const child = spawn(ghCommand(), args, {
      timeout: SPAWN_TIMEOUT_MS,
      shell: false,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Decode across chunk boundaries, not per chunk: a multi-byte character
    // straddling two `data` events would otherwise be replaced by U+FFFD,
    // mojibaking any PR title or body containing non-ASCII text.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (data: Buffer) => {
      stdout += outDecoder.write(data);
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr += errDecoder.write(data);
    });

    child.on('close', (code) => {
      resolve({
        stdout: stdout + outDecoder.end(),
        stderr: stderr + errDecoder.end(),
        exitCode: code,
      });
    });

    child.on('error', (error) => {
      logger.warn('gh spawn error', { message: error.message });
      resolve({ stdout: stdout + outDecoder.end(), stderr: error.message, exitCode: null });
    });
  });
}

interface GhPullPayload {
  id?: number;
  number: number;
  state: 'open' | 'closed';
  title: string;
  body?: string | null;
  draft?: boolean;
  user?: { login?: string; avatar_url?: string } | null;
  head: { ref: string; sha: string };
  base: { ref: string };
  mergeable?: boolean | null;
  mergeable_state?: string;
  comments?: number;
  review_comments?: number;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  merged?: boolean;
  // The pulls *list* endpoint omits `merged` but sets `merged_at` on merged
  // PRs; the single-PR endpoint sets `merged`. Treat either as merged.
  merged_at?: string | null;
  requested_reviewers?: Array<{ login: string }>;
  labels?: Array<{ name: string }>;
  created_at: string;
  updated_at: string;
  html_url?: string;
}

interface GhFilePayload {
  filename: string;
  status: string;
  additions?: number;
  deletions?: number;
  patch?: string;
  previous_filename?: string;
}

interface GhCommitPayload {
  sha: string;
  commit: {
    message: string;
    author?: { name?: string; date?: string };
  };
  author?: { login?: string } | null;
  // Present only on the single-commit endpoint, not the PR commits list.
  stats?: { additions?: number; deletions?: number };
}

interface GhCheckRunsPayload {
  check_runs?: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    details_url?: string;
    started_at?: string | null;
    completed_at?: string | null;
  }>;
}

interface GhCommitStatusPayload {
  state?: 'success' | 'failure' | 'pending' | 'error';
  statuses?: Array<{
    context: string;
    state: 'success' | 'failure' | 'pending' | 'error';
    target_url?: string;
    updated_at?: string;
  }>;
}

interface GhCommentPayload {
  id: number;
  body?: string;
  user?: { login?: string; avatar_url?: string } | null;
  created_at: string;
  html_url?: string;
}

interface GhReviewPayload {
  id: number;
  state?: string;
  body?: string;
  user?: { login?: string; avatar_url?: string } | null;
  submitted_at?: string;
  html_url?: string;
}

interface GhContentsPayload {
  content?: string;
  encoding?: string;
  type?: string;
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof GhApiError && /Not Found|HTTP 404/i.test(error.stderr);
}

function mapPullToRow(
  workspaceId: string,
  remote: Remote,
  payload: GhPullPayload,
  activityAt?: number,
): PullRequestRow {
  const isMerged = payload.merged === true || Boolean(payload.merged_at);
  const state: PullRequestRow['state'] = isMerged
    ? 'merged'
    : payload.state === 'closed'
      ? 'closed'
      : 'open';
  const mergeable: PullRequestRow['mergeable'] =
    payload.mergeable_state === 'dirty'
      ? 'conflicting'
      : payload.mergeable === true
        ? 'mergeable'
        : payload.mergeable === false
          ? 'conflicting'
          : 'unknown';
  const reviewers: Reviewer[] = (payload.requested_reviewers ?? []).map((r) => ({
    login: r.login,
    state: 'requested',
  }));
  const labels = (payload.labels ?? []).map((l) => l.name);
  const now = Date.now();
  return {
    id: makePrId(workspaceId, remote, payload.number),
    workspaceId,
    remote,
    number: payload.number,
    title: payload.title,
    body: payload.body ?? null,
    state,
    isDraft: Boolean(payload.draft),
    authorLogin: payload.user?.login ?? null,
    authorAvatarUrl: payload.user?.avatar_url ?? null,
    headRef: payload.head.ref,
    headSha: payload.head.sha,
    baseRef: payload.base.ref,
    mergeable,
    commentsCount: payload.comments ?? 0,
    reviewCommentsCount: payload.review_comments ?? 0,
    additions: payload.additions ?? 0,
    deletions: payload.deletions ?? 0,
    changedFiles: payload.changed_files ?? 0,
    ciStatus: null, // populated by getPullRequestChecks
    reviewers,
    labels,
    raw: payload,
    etag: null,
    createdAt: new Date(payload.created_at).getTime(),
    updatedAt: activityAt && activityAt > 0 ? activityAt : new Date(payload.updated_at).getTime(),
    fetchedAt: now,
  };
}

function mapFileToRow(prId: string, payload: GhFilePayload): PullRequestFileRow {
  const status = (() => {
    switch (payload.status) {
      case 'added':
      case 'removed':
      case 'modified':
      case 'renamed':
        return payload.status as PullRequestFileRow['status'];
      default:
        return 'modified';
    }
  })();
  return {
    prId,
    path: payload.filename,
    status,
    additions: payload.additions ?? 0,
    deletions: payload.deletions ?? 0,
    patch: payload.patch ?? null,
    previousPath: payload.previous_filename ?? null,
    fetchedAt: Date.now(),
  };
}

function mapCommitToRow(prId: string, payload: GhCommitPayload): PullRequestCommitRow {
  return {
    prId,
    sha: payload.sha,
    message: payload.commit.message,
    authorLogin: payload.author?.login ?? payload.commit.author?.name ?? null,
    authoredAt: payload.commit.author?.date
      ? new Date(payload.commit.author.date).getTime()
      : Date.now(),
    additions: payload.stats?.additions ?? 0,
    deletions: payload.stats?.deletions ?? 0,
  };
}

function makePrId(workspaceId: string, remote: Remote, number: number): string {
  return `pr_${createHash('sha256').update(JSON.stringify([workspaceId, remote, number])).digest('hex')}`;
}

// Cap per-commit stat fetches so a giant PR doesn't spawn hundreds of `gh`
// processes. Commits beyond the cap show 0/0.
const COMMIT_STATS_CAP = 100;
const COMMIT_STATS_CONCURRENCY = 5;

/** Run async `task` over `items` with bounded concurrency, preserving order. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await task(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

// Per-login token cache. Tokens come from gh's keyring via `gh auth token
// --user <login>`; we hold them in memory only, briefly, to avoid spawning a
// resolver process on every api call. Never persisted to disk.
const TOKEN_CACHE_TTL_MS = 5 * 60_000;
const tokenCache = new Map<string, { token: string; at: number }>();

/**
 * Resolve a specific gh account's token from gh's own keyring. Returns null if
 * gh can't produce one (account not logged in, gh missing). The token never
 * leaves the process — it's passed to a child gh spawn's env only.
 */
async function resolveGhToken(login: string): Promise<string | null> {
  const cached = tokenCache.get(login);
  if (cached && Date.now() - cached.at < TOKEN_CACHE_TTL_MS) {
    return cached.token;
  }
  return new Promise((resolve) => {
    try {
      const env = { ...process.env, PATH: getEnhancedPath(), NO_COLOR: '1' };
      const child = spawn(ghCommand(), ['auth', 'token', '--user', login], {
        timeout: SPAWN_TIMEOUT_MS,
        shell: false,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout?.on('data', (d) => { out += d.toString(); });
      child.on('close', (code) => {
        const token = out.trim();
        if (code === 0 && token) {
          tokenCache.set(login, { token, at: Date.now() });
          resolve(token);
        } else {
          resolve(null);
        }
      });
      child.on('error', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

/** Resolves the gh account login Nimbalyst should use for a workspace's calls. */
export type GhAccountResolver = (workspaceId: string) => string | undefined;

export class GhApiService {
  private readonly issueApi: GhIssueApi | null;
  private readonly pendingLists = new Map<string, Promise<PullRequestRow[]>>();
  private readonly completedLists = new Map<string, {
    rows: PullRequestRow[]; at: number; workspaceId: string; remote: string;
  }>();

  constructor(
    private readonly store: PullRequestsStore,
    private readonly accountResolver?: GhAccountResolver,
    issuesStore?: GithubIssuesStore,
  ) {
    this.issueApi = issuesStore
      ? createGhIssueApi({
          store: issuesStore,
          request: (args, workspacePath) => this.ghApi(args, workspacePath),
        })
      : null;
  }

  private requireIssueApi(): GhIssueApi {
    if (!this.issueApi) {
      throw new Error('GithubIssuesStore not configured');
    }
    return this.issueApi;
  }

  /** Resolve the per-workspace account's token (cached), or undefined to let gh pick the active account. */
  private async tokenFor(workspaceId?: string): Promise<string | undefined> {
    if (!workspaceId || !this.accountResolver) return undefined;
    const login = this.accountResolver(workspaceId);
    if (!login) return undefined;
    return (await resolveGhToken(login)) ?? undefined;
  }

  /**
   * One choke point. 30s spawn timeout. shell: false. When `workspaceId` maps
   * to a pinned account, that account's token is injected for this spawn only.
   * Non-zero exit -> typed GhApiError carrying stderr.
   */
  private async ghApi(args: string[], workspaceId?: string): Promise<string> {
    const t0 = Date.now();
    const token = await this.tokenFor(workspaceId);
    const result = await spawnGhApi(args, token);
    const dur = Date.now() - t0;
    const endpoint = getGhApiEndpoint(args);
    const method = getGhApiMethod(args);
    if (result.exitCode !== 0) {
      logger.warn('gh api failed', { method, endpoint, exitCode: result.exitCode });
      throw new GhApiError(
        `gh api ${endpoint} failed`,
        result.stderr,
        result.exitCode,
      );
    }
    if (dur > 2000) {
      logger.info('gh api slow', { method, endpoint, durationMs: dur });
    }
    return result.stdout;
  }

  async listIssues(
    workspacePath: string,
    remote: Remote,
    options: GithubIssueListOptions = {},
  ): Promise<GithubIssueRow[]> {
    return this.requireIssueApi().listIssues(workspacePath, remote, options);
  }

  async getIssue(
    workspacePath: string,
    remote: Remote,
    number: number,
  ): Promise<GithubIssueRow> {
    return this.requireIssueApi().getIssue(workspacePath, remote, number);
  }

  async getIssueComments(
    workspacePath: string,
    remote: Remote,
    number: number,
  ): Promise<GithubIssueCommentRow[]> {
    return this.requireIssueApi().getIssueComments(workspacePath, remote, number);
  }

  async getIssueTimeline(
    workspacePath: string,
    remote: Remote,
    number: number,
  ): Promise<GithubIssueEventRow[]> {
    return this.requireIssueApi().getIssueTimeline(workspacePath, remote, number);
  }

  async commentOnIssue(
    workspacePath: string,
    remote: Remote,
    number: number,
    body: string,
  ): Promise<GithubIssueCommentRow> {
    return this.requireIssueApi().commentOnIssue(workspacePath, remote, number, body);
  }

  async setIssueState(
    workspacePath: string,
    remote: Remote,
    number: number,
    state: 'open' | 'closed',
  ): Promise<GithubIssueRow> {
    return this.requireIssueApi().setIssueState(workspacePath, remote, number, state);
  }

  async getIssuePollCursor(workspacePath: string, remote: Remote): Promise<number | null> {
    return this.requireIssueApi().getPollCursor(workspacePath, remote);
  }

  async setIssuePollCursor(
    workspacePath: string,
    remote: Remote,
    cursor: number,
  ): Promise<void> {
    await this.requireIssueApi().setPollCursor(workspacePath, remote, cursor);
  }

  private async getPullRequestActivityTimes(
    workspaceId: string,
    remote: Remote,
    numbers: number[],
    cacheSeconds: number,
  ): Promise<Map<number, number>> {
    const separator = remote.indexOf('/');
    if (separator <= 0 || separator === remote.length - 1) {
      throw new Error(`Invalid GitHub remote: ${remote}`);
    }
    const owner = remote.slice(0, separator);
    const name = remote.slice(separator + 1);
    const activityByNumber = new Map<number, number>();

    const batches: number[][] = [];
    for (let offset = 0; offset < numbers.length; offset += PULL_REQUEST_ACTIVITY_BATCH_SIZE) {
      batches.push(numbers.slice(offset, offset + PULL_REQUEST_ACTIVITY_BATCH_SIZE));
    }
    await mapWithConcurrency(batches, PULL_REQUEST_ACTIVITY_CONCURRENCY, async (batch) => {
      const args = [
        'api',
        'graphql',
        '-f',
        `query=${buildPullRequestActivityQuery(batch)}`,
        '-F',
        `owner=${owner}`,
        '-F',
        `name=${name}`,
      ];
      if (cacheSeconds > 0) {
        args.push('--cache', `${cacheSeconds}s`);
      }

      const stdout = await this.ghApi(args, workspaceId);
      const result = JSON.parse(stdout.trim()) as {
        data?: {
          repository?: Record<string, PullRequestActivityPayload | null> | null;
        };
        errors?: Array<{ message?: string }>;
      };
      if (!result.data?.repository) {
        const message = result.errors
          ?.map((error) => error.message)
          .filter(Boolean)
          .join('; ');
        throw new Error(message || 'GitHub returned no pull request activity data');
      }
      for (const payload of Object.values(result.data.repository)) {
        if (!payload) continue;
        activityByNumber.set(payload.number, derivePullRequestActivityAt(payload));
      }
    });

    return activityByNumber;
  }

  async listPullRequests(
    workspaceId: string,
    remote: Remote,
    filters: ListFilters = {},
  ): Promise<PullRequestRow[]> {
    const key = JSON.stringify([
      workspaceId, remote, this.accountResolver?.(workspaceId) ?? null,
      filters.state ?? 'open', Boolean(filters.awaitingMyReview),
      Boolean(filters.createdByMe), Boolean(filters.withConflicts), filters.search ?? '',
    ]);
    const cached = this.completedLists.get(key);
    if (cached && (filters.cacheOnly || (filters.preferCached && Date.now() - cached.at < DEFAULT_CACHE_LIST_SECONDS * 1000))) {
      return cached.rows;
    }
    if (filters.cacheOnly) {
      // Search membership (including team review requests) cannot safely be
      // inferred from requested_reviewers on the general PR list.
      if (filters.awaitingMyReview) return [];
      const rows = await this.store.list(workspaceId, { remote, state: filters.state ?? 'open' });
      return this.filterPullRequests(rows, filters);
    }
    const pending = this.pendingLists.get(key);
    if (pending) return pending;
    const request = this.fetchPullRequests(workspaceId, remote, filters);
    this.pendingLists.set(key, request);
    try {
      const rows = await request;
      const now = Date.now();
      for (const [entryKey, value] of this.completedLists) {
        if (now - value.at >= DEFAULT_CACHE_LIST_SECONDS * 1000) this.completedLists.delete(entryKey);
      }
      this.completedLists.set(key, { rows, at: now, workspaceId, remote });
      return rows;
    } finally {
      this.pendingLists.delete(key);
    }
  }

  private filterPullRequests(rows: PullRequestRow[], filters: ListFilters): PullRequestRow[] {
    const needle = filters.search?.toLowerCase();
    return rows.filter(row =>
      (!filters.withConflicts || row.mergeable === 'conflicting') &&
      (!needle || row.title.toLowerCase().includes(needle) || String(row.number).includes(needle)),
    );
  }

  private async fetchPullRequests(
    workspaceId: string,
    remote: Remote,
    filters: ListFilters,
  ): Promise<PullRequestRow[]> {
    const state = filters.state ?? 'open';

    // awaitingMyReview uses the search endpoint; otherwise list endpoint.
    let payloads: GhPullPayload[];
    if (filters.awaitingMyReview) {
      const query = `is:pr+is:open+review-requested:@me+repo:${remote}`;
      const stdout = await this.ghApi(
        buildApiArgs(`search/issues?q=${query}&per_page=${API_PAGE_SIZE}`, {
          cacheSeconds: DEFAULT_CACHE_LIST_SECONDS,
          paginate: true,
        }),
      workspaceId,);
      const pages = parsePagedJson<{ items?: Array<{ number: number }> }>(stdout);
      const numbers = [...new Set(pages.flatMap(page => (page.items ?? []).map(item => item.number)))];
      payloads = await mapWithConcurrency(numbers, PULL_REQUEST_DETAIL_CONCURRENCY, async (num) => {
        const detail = await this.ghApi(
          buildApiArgs(`repos/${remote}/pulls/${num}`, {
            cacheSeconds: DEFAULT_CACHE_LIST_SECONDS,
          }),
        workspaceId,);
        return JSON.parse(detail.trim()) as GhPullPayload;
      });
    } else {
      const params = new URLSearchParams({
        state,
        per_page: '50',
        sort: 'updated',
        direction: 'desc',
      });
      const stdout = await this.ghApi(
        buildApiArgs(`repos/${remote}/pulls?${params.toString()}`, {
          cacheSeconds: DEFAULT_CACHE_LIST_SECONDS,
          paginate: true,
        }),
      workspaceId,);
      payloads = parsePagedJson<GhPullPayload>(stdout);
    }

    let activityByNumber = new Map<number, number>();
    try {
      activityByNumber = await this.getPullRequestActivityTimes(
        workspaceId,
        remote,
        payloads.map((payload) => payload.number),
        DEFAULT_CACHE_LIST_SECONDS,
      );
    } catch (error) {
      logger.warn('PR activity fetch failed; preserving cached timestamps when available', { remote, error });
    }
    await Promise.all(
      payloads
        .filter((payload) => !activityByNumber.has(payload.number))
        .map(async (payload) => {
          const cached = await this.store.getByNumber(workspaceId, remote, payload.number);
          if (cached?.updatedAt) {
            activityByNumber.set(payload.number, cached.updatedAt);
          }
        }),
    );

    const rows = payloads.map((payload) =>
      mapPullToRow(workspaceId, remote, payload, activityByNumber.get(payload.number)),
    );
    return this.store.upsertList(this.filterPullRequests(rows, filters));
  }

  async getPullRequest(
    workspaceId: string,
    remote: Remote,
    number: number,
    options: { noCache?: boolean } = {},
  ): Promise<PullRequestRow> {
    const stdout = await this.ghApi(
      buildApiArgs(`repos/${remote}/pulls/${number}`, {
        // After a mutation (merge/approve) we must bypass gh's response cache
        // or we'd re-read the pre-merge state.
        cacheSeconds: options.noCache ? 0 : DEFAULT_CACHE_DETAIL_SECONDS,
      }),
    workspaceId,);
    const payload = JSON.parse(stdout.trim()) as GhPullPayload;
    let activityAt: number | undefined;
    try {
      const activityByNumber = await this.getPullRequestActivityTimes(
        workspaceId,
        remote,
        [number],
        options.noCache ? 0 : DEFAULT_CACHE_DETAIL_SECONDS,
      );
      activityAt = activityByNumber.get(number);
    } catch (error) {
      logger.warn('PR activity fetch failed; preserving cached timestamp when available', {
        remote,
        number,
        error,
      });
      activityAt = (await this.store.getByNumber(workspaceId, remote, number))?.updatedAt;
    }
    const row = mapPullToRow(workspaceId, remote, payload, activityAt);
    row.id = await this.store.upsertOne(row);
    if (options.noCache) {
      // Mutations fetch the new detail before broadcasting list-updated.
      // A recently completed list must not hide that merge/close/reopen.
      for (const [key, value] of this.completedLists) {
        if (value.workspaceId === workspaceId && value.remote === remote) this.completedLists.delete(key);
      }
    }
    return row;
  }

  private async getCachedPullRequest(workspaceId: string, remote: Remote, number: number): Promise<PullRequestRow> {
    return (await this.store.getByNumber(workspaceId, remote, number))
      ?? this.getPullRequest(workspaceId, remote, number);
  }

  async getPullRequestFiles(
    workspaceId: string,
    remote: Remote,
    number: number,
  ): Promise<PullRequestFileRow[]> {
    const stdout = await this.ghApi(
      buildApiArgs(`repos/${remote}/pulls/${number}/files?per_page=${API_PAGE_SIZE}`, {
        cacheSeconds: DEFAULT_CACHE_DETAIL_SECONDS,
        paginate: true,
      }),
    workspaceId,);
    const payloads = parsePagedJson<GhFilePayload>(stdout);
    const { id: prId } = await this.getCachedPullRequest(workspaceId, remote, number);
    const files = payloads.map((p) => mapFileToRow(prId, p));
    await this.store.replaceFiles(prId, files);
    return files;
  }

  async getPullRequestCommits(
    workspaceId: string,
    remote: Remote,
    number: number,
  ): Promise<PullRequestCommitRow[]> {
    const stdout = await this.ghApi(
      buildApiArgs(`repos/${remote}/pulls/${number}/commits?per_page=${API_PAGE_SIZE}`, {
        cacheSeconds: DEFAULT_CACHE_DETAIL_SECONDS,
        paginate: true,
      }),
    workspaceId,);
    const payloads = parsePagedJson<GhCommitPayload>(stdout);
    const { id: prId } = await this.getCachedPullRequest(workspaceId, remote, number);
    const commits = payloads.map((p) => mapCommitToRow(prId, p));

    // The PR commits list omits stats; backfill additions/deletions from the
    // single-commit endpoint (bounded concurrency, capped). Best-effort —
    // a failed stat fetch leaves that commit at 0/0.
    const toEnrich = commits.slice(0, COMMIT_STATS_CAP);
    await mapWithConcurrency(toEnrich, COMMIT_STATS_CONCURRENCY, async (commit) => {
      try {
        const detail = await this.ghApi(
          buildApiArgs(`repos/${remote}/commits/${commit.sha}`, {
            cacheSeconds: DEFAULT_CACHE_DETAIL_SECONDS,
          }),
          workspaceId,
        );
        const payload = JSON.parse(detail.trim()) as GhCommitPayload;
        commit.additions = payload.stats?.additions ?? 0;
        commit.deletions = payload.stats?.deletions ?? 0;
      } catch (error) {
        logger.warn('commit stats fetch failed', { sha: commit.sha, error });
      }
    });

    await this.store.replaceCommits(prId, commits);
    return commits;
  }

  async getPullRequestChecks(
    workspaceId: string,
    remote: Remote,
    number: number,
  ): Promise<PullRequestCheckRow[]> {
    // We need the head sha; cheapest path is to read it from the cached PR.
    const { id: prId, headSha } = await this.getCachedPullRequest(workspaceId, remote, number);
    const out: PullRequestCheckRow[] = [];

    // Modern check-runs endpoint.
    try {
      const stdout = await this.ghApi(
        buildApiArgs(`repos/${remote}/commits/${headSha}/check-runs?per_page=${API_PAGE_SIZE}`, {
          cacheSeconds: DEFAULT_CACHE_DETAIL_SECONDS,
        }),
      workspaceId,);
      const payload = JSON.parse(stdout.trim()) as GhCheckRunsPayload;
      for (const run of payload.check_runs ?? []) {
        out.push({
          prId,
          checkName: run.name,
          status: (run.status as PullRequestCheckRow['status']) ?? 'queued',
          conclusion: (run.conclusion as PullRequestCheckRow['conclusion']) ?? null,
          detailsUrl: run.details_url ?? null,
          startedAt: run.started_at ? new Date(run.started_at).getTime() : null,
          completedAt: run.completed_at ? new Date(run.completed_at).getTime() : null,
          fetchedAt: Date.now(),
        });
      }
    } catch (error) {
      logger.warn('check-runs fetch failed', { error });
    }

    // Legacy combined-status endpoint for older CI integrations.
    try {
      const stdout = await this.ghApi(
        buildApiArgs(`repos/${remote}/commits/${headSha}/status`, {
          cacheSeconds: DEFAULT_CACHE_DETAIL_SECONDS,
        }),
      workspaceId,);
      const payload = JSON.parse(stdout.trim()) as GhCommitStatusPayload;
      for (const status of payload.statuses ?? []) {
        out.push({
          prId,
          checkName: status.context,
          status: 'completed',
          conclusion: (status.state === 'error' ? 'failure' : status.state) as PullRequestCheckRow['conclusion'],
          detailsUrl: status.target_url ?? null,
          startedAt: null,
          completedAt: status.updated_at ? new Date(status.updated_at).getTime() : null,
          fetchedAt: Date.now(),
        });
      }
    } catch (error) {
      logger.warn('combined-status fetch failed', { error });
    }

    await this.store.replaceChecks(prId, out);
    return out;
  }

  async getConversation(
    workspaceId: string,
    remote: Remote,
    number: number,
    options: { noCache?: boolean } = {},
  ): Promise<TimelineEntry[]> {
    const entries: TimelineEntry[] = [];
    const cacheSeconds = options.noCache ? 0 : DEFAULT_CACHE_DETAIL_SECONDS;

    try {
      const stdout = await this.ghApi(
        buildApiArgs(`repos/${remote}/issues/${number}/comments?per_page=${API_PAGE_SIZE}`, {
          cacheSeconds,
          paginate: true,
        }),
      workspaceId,);
      for (const comment of parsePagedJson<GhCommentPayload>(stdout)) {
        entries.push({
          id: `c_${comment.id}`,
          type: 'issue_comment',
          authorLogin: comment.user?.login ?? null,
          authorAvatarUrl: comment.user?.avatar_url ?? null,
          body: comment.body ?? '',
          createdAt: new Date(comment.created_at).getTime(),
          url: comment.html_url ?? null,
        });
      }
    } catch (error) {
      logger.warn('issue comments fetch failed', { error });
    }

    try {
      const stdout = await this.ghApi(
        buildApiArgs(`repos/${remote}/pulls/${number}/reviews?per_page=${API_PAGE_SIZE}`, {
          cacheSeconds,
          paginate: true,
        }),
      workspaceId,);
      for (const review of parsePagedJson<GhReviewPayload>(stdout)) {
        entries.push({
          id: `r_${review.id}`,
          type: 'review',
          authorLogin: review.user?.login ?? null,
          authorAvatarUrl: review.user?.avatar_url ?? null,
          body: review.body ?? '',
          state: review.state,
          createdAt: review.submitted_at ? new Date(review.submitted_at).getTime() : Date.now(),
          url: review.html_url ?? null,
        });
      }
    } catch (error) {
      logger.warn('reviews fetch failed', { error });
    }

    entries.sort((a, b) => a.createdAt - b.createdAt);
    return entries;
  }

  async getFileContents(
    workspaceId: string,
    remote: Remote,
    ref: string,
    path: string,
  ): Promise<string> {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    let stdout: string;
    try {
      stdout = await this.ghApi(
        buildApiArgs(`repos/${remote}/contents/${encoded}?ref=${encodeURIComponent(ref)}`, {
          cacheSeconds: DEFAULT_CACHE_DETAIL_SECONDS,
        }),
        workspaceId,
      );
    } catch (error) {
      // For added/removed/renamed files, one side of the comparison may
      // legitimately not exist at the requested ref. Treat 404 as "empty side"
      // instead of surfacing an error in the PR diff UI.
      if (isNotFoundError(error)) {
        return '';
      }
      throw error;
    }
    const payload = JSON.parse(stdout.trim()) as GhContentsPayload;
    if (payload.type && payload.type !== 'file') {
      return '';
    }
    if (!payload.content) {
      return '';
    }
    const encoding = payload.encoding ?? 'base64';
    if (encoding === 'base64') {
      return Buffer.from(payload.content, 'base64').toString('utf8');
    }
    return payload.content;
  }

  // ----- Review / merge actions + access control -------------------------

  /** The login of the gh account Nimbalyst uses for this workspace's calls. */
  async getViewerLogin(workspaceId: string): Promise<string | null> {
    const stdout = await this.ghApi(
      buildApiArgs('user', { cacheSeconds: 300 }),
      workspaceId,
    );
    const payload = JSON.parse(stdout.trim()) as { login?: string };
    return payload.login ?? null;
  }

  /**
   * Repo-level capabilities for the authenticated user: their effective
   * permissions and the merge methods the repo allows. GitHub only returns
   * the `allow_*` flags to users with write access (null otherwise), which is
   * fine — without `push` the merge buttons are hidden regardless.
   */
  async getRepoCapabilities(workspaceId: string, remote: Remote): Promise<RepoCapabilities> {
    const stdout = await this.ghApi(
      buildApiArgs(`repos/${remote}`, { cacheSeconds: DEFAULT_CACHE_LIST_SECONDS }),
      workspaceId,
    );
    const payload = JSON.parse(stdout.trim()) as {
      permissions?: Partial<RepoPermissions>;
      allow_squash_merge?: boolean | null;
      allow_merge_commit?: boolean | null;
      allow_rebase_merge?: boolean | null;
      delete_branch_on_merge?: boolean | null;
    };
    const perms = payload.permissions ?? {};
    let viewerLogin: string | null = null;
    try {
      viewerLogin = await this.getViewerLogin(workspaceId);
    } catch (error) {
      logger.warn('viewer login fetch failed', { error });
    }
    return {
      viewerLogin,
      permissions: {
        admin: Boolean(perms.admin),
        maintain: Boolean(perms.maintain),
        push: Boolean(perms.push),
        triage: Boolean(perms.triage),
        pull: Boolean(perms.pull),
      },
      allowSquashMerge: payload.allow_squash_merge === true,
      allowMergeCommit: payload.allow_merge_commit === true,
      allowRebaseMerge: payload.allow_rebase_merge === true,
      deleteBranchOnMerge: Boolean(payload.delete_branch_on_merge),
    };
  }

  /** Submit an APPROVE review. Fails (422) on your own PR — GitHub disallows self-approval. */
  async approvePullRequest(
    workspaceId: string,
    remote: Remote,
    number: number,
    body?: string,
  ): Promise<void> {
    const args = [
      'api',
      '-X',
      'POST',
      `repos/${remote}/pulls/${number}/reviews`,
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      'X-GitHub-Api-Version: 2022-11-28',
      '-f',
      'event=APPROVE',
    ];
    if (body && body.trim()) {
      args.push('-f', `body=${body}`);
    }
    await this.ghApi(args, workspaceId);
  }

  async commentOnPullRequest(
    workspaceId: string,
    remote: Remote,
    number: number,
    body: string,
  ): Promise<void> {
    const args = [
      'api',
      '-X',
      'POST',
      `repos/${remote}/issues/${number}/comments`,
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      'X-GitHub-Api-Version: 2022-11-28',
      '-f',
      `body=${body}`,
    ];
    await this.ghApi(args, workspaceId);
  }

  /**
   * Merge the PR with the given method. Optional `commitTitle` / `commitMessage`
   * override the commit subject/body (squash + merge-commit only; GitHub ignores
   * them for rebase). Throws GhApiError on 405/409/422 (carries stderr).
   */
  async mergePullRequest(
    workspaceId: string,
    remote: Remote,
    number: number,
    method: MergeMethod,
    opts: { commitTitle?: string; commitMessage?: string } = {},
  ): Promise<MergeResult> {
    const args = [
      'api',
      '-X',
      'PUT',
      `repos/${remote}/pulls/${number}/merge`,
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      'X-GitHub-Api-Version: 2022-11-28',
      '-f',
      `merge_method=${method}`,
    ];
    if (opts.commitTitle && opts.commitTitle.trim()) {
      args.push('-f', `commit_title=${opts.commitTitle}`);
    }
    if (opts.commitMessage && opts.commitMessage.trim()) {
      args.push('-f', `commit_message=${opts.commitMessage}`);
    }
    const stdout = await this.ghApi(args, workspaceId);
    const payload = JSON.parse(stdout.trim() || '{}') as {
      sha?: string;
      merged?: boolean;
      message?: string;
    };
    return { sha: payload.sha ?? null, merged: Boolean(payload.merged), message: payload.message };
  }

  /**
   * Inline review threads (line-level comments) with their resolution state.
   * REST exposes the comments but not `isResolved`, so this is the one call
   * that goes through `gh api graphql`. Capped at the first 100 threads /
   * 100 comments per thread; `truncated` flags when there are more.
   */
  async getReviewThreads(
    workspaceId: string,
    remote: Remote,
    number: number,
  ): Promise<ReviewThreadsResult> {
    const [owner, name] = remote.split('/');
    const query = buildReviewThreadsQuery();
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-F',
      `owner=${owner}`,
      '-F',
      `name=${name}`,
      '-F',
      `number=${number}`,
    ];
    const stdout = await this.ghApi(args, workspaceId);
    const parsed = JSON.parse(stdout.trim() || '{}') as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: Array<{
                id: string;
                isResolved?: boolean;
                isOutdated?: boolean;
                path?: string | null;
                line?: number | null;
                comments?: {
                  nodes?: Array<{
                    id: string;
                    author?: { login?: string } | null;
                    body?: string;
                    createdAt?: string;
                    url?: string;
                  }>;
                };
              }>;
              pageInfo?: { hasNextPage?: boolean };
            };
          };
        };
      };
    };
    const node = parsed.data?.repository?.pullRequest?.reviewThreads;
    const threads: ReviewThread[] = (node?.nodes ?? []).map((t) => ({
      id: t.id,
      isResolved: Boolean(t.isResolved),
      isOutdated: Boolean(t.isOutdated),
      path: t.path ?? null,
      line: typeof t.line === 'number' ? t.line : null,
      comments: (t.comments?.nodes ?? []).map((c) => ({
        id: c.id,
        authorLogin: c.author?.login ?? null,
        body: c.body ?? '',
        createdAt: c.createdAt ? new Date(c.createdAt).getTime() : 0,
        url: c.url ?? null,
      })),
    }));
    return { threads, truncated: Boolean(node?.pageInfo?.hasNextPage) };
  }
}
