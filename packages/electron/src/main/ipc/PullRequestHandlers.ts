/**
 * PullRequestHandlers - IPC handlers for the integrated PR review panel.
 *
 * Covers:
 *   * `gh` CLI status probes (`pr:gh-status`, `pr:gh-refresh-status`)
 *   * Git remote detection (`pr:detect-remote`)
 *   * PR cache reads + GitHub fetches via `gh api`:
 *     `pr:list`, `pr:get`, `pr:files`, `pr:file-contents`,
 *     `pr:commits`, `pr:checks`, `pr:conversation`, `pr:refresh`
 *
 * All GitHub authentication is delegated to the `gh` CLI; Nimbalyst never
 * holds a GitHub token.
 */

import { BrowserWindow } from 'electron';
import fs from 'node:fs';
import { createGit } from '../services/gitClient';
import log from 'electron-log/main';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { ghCliDetector, type GhCliStatus } from '../services/GhCliDetector';
import {
  type ListFilters,
  type TimelineEntry,
  type MergeMethod,
  type ReviewThreadsResult,
} from '../services/GhApiService';
import { computePrPermissions, type PrPermissions } from '../services/prPermissions';
import { GitStatusService } from '../services/GitStatusService';
import { GitWorktreeService } from '../services/GitWorktreeService';
import { createWorktreeStore, type Worktree } from '../services/WorktreeStore';
import { gitOperationLock } from '../services/GitOperationLock';
import { gitRefWatcher } from '../file/GitRefWatcher';
import { getDatabase } from '../database/initialize';
import {
  getEffectiveGhAccount,
  getPrReviewDefaultGhAccount,
  setPrReviewDefaultGhAccount,
  getPrReviewGhAccountOverride,
  savePrReviewGhAccountOverride,
} from '../utils/store';
import {
  getGithubApiService as getService,
  getGithubPollScheduler as getScheduler,
  getGithubPullRequestsStore as getStore,
  stopGithubPollScheduler,
} from '../services/GithubServices';
import { applyPrMergeToTrackers } from '../services/PrTrackerLifecycle';
import { canAccessProjectSessions } from '../services/sessionAccessPolicy';
import { sameWorkspaceIdentity } from '../utils/workspaceIdentity';
import {
  resolveWorkspaceForRemote,
  searchLinkableSessionRows,
  searchLinkableTrackerRows,
  type LinkSearchOptions,
} from '../services/crossProjectLinks';
import {
  linkPullRequestToSession,
  linkPullRequestToTrackerItem,
  notifySessionLinkedTrackerChanged,
  parsePullRequestReference,
  readLinkedPullRequests,
  readLinkedTrackerItemIds,
  rowToTrackerItem,
  unlinkPullRequestFromSession,
  unlinkPullRequestFromTrackerItem,
} from '../mcp/tools/trackerToolHandlers';
import {
  trackerItemToRecord,
  type TrackerRecord,
} from '@nimbalyst/runtime/core/TrackerRecord';
import {
  getRecordPrReferences,
  type PrReference,
} from '@nimbalyst/runtime/plugins/TrackerPlugin/prReferences';
import type { SessionMeta } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import {
  getGithubPrOverlayService,
  type GithubPrOverlayInput,
  type GithubPrOverlayResult,
} from '../services/GithubPrOverlayService';
import { findPrReviewSessionIds } from '../services/prReviewSessionRecovery';
import type {
  PullRequestRow,
  PullRequestFileRow,
  PullRequestCommitRow,
  PullRequestCheckRow,
} from '../services/PullRequestsStore';
import { errorResponse, ghErrorResponse, type IPCResponse } from './githubIpcErrors';

const logger = log.scope('PullRequestHandlers');

const gitStatusService = new GitStatusService();
const gitWorktreeService = new GitWorktreeService();

/** Broadcast that a workspace's worktree list changed (e.g. a PR worktree was created). */
function emitWorktreeListChanged(workspacePath: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('git:status-changed', { workspacePath });
    }
  }
}

/** Broadcast that a workspace's PR list changed (e.g. a PR was merged). */
function emitPrListUpdated(workspacePath: string, remote: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('pr:list-updated', { workspacePath, remote });
    }
  }
}


function parseSessionMetadata(raw: unknown): Record<string, any> {
  if (typeof raw !== 'string') return (raw as Record<string, any>) || {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function toEpochMs(value: unknown): number {
  return value instanceof Date ? value.getTime() : new Date(value as string).getTime();
}

function sessionRowToMeta(row: any): SessionMeta {
  const metadata = parseSessionMetadata(row.metadata);
  const linkedTrackerIds = readLinkedTrackerItemIds(metadata);
  const linkedPrs = readLinkedPullRequests(metadata);
  return {
    id: row.id,
    title: row.title || 'Untitled Session',
    provider: row.provider || 'claude-code',
    model: row.model || undefined,
    sessionType: row.session_type || 'session',
    createdAt: toEpochMs(row.created_at),
    updatedAt: toEpochMs(row.updated_at),
    workspaceId: row.workspace_id,
    worktreeId: row.worktree_id || null,
    parentSessionId: row.parent_session_id || null,
    childCount: 0,
    uncommittedCount: 0,
    messageCount: 0,
    isArchived: Boolean(row.is_archived),
    isPinned: Boolean(row.is_pinned),
    phase: metadata.phase || undefined,
    tags: Array.isArray(metadata.tags) ? metadata.tags : undefined,
    linkedTrackerItemIds: linkedTrackerIds.length > 0 ? linkedTrackerIds : undefined,
    linkedPullRequests: linkedPrs.length > 0 ? linkedPrs : undefined,
  };
}

type LinkSearchPayload = { workspacePath: string } & LinkSearchOptions;

/** Resolve the PR's web URL from cache, falling back to a constructed github.com URL. */
function resolvePrUrl(cached: PullRequestRow | null, remote: string, number: number): string {
  const raw = cached?.raw as { html_url?: unknown } | undefined;
  if (raw && typeof raw.html_url === 'string') return raw.html_url;
  return `https://github.com/${remote}/pull/${number}`;
}

export function registerPullRequestHandlers(): void {
  // ----- gh CLI status -----------------------------------------

  safeHandle('pr:gh-status', async (): Promise<IPCResponse<GhCliStatus>> => {
    try {
      const status = await ghCliDetector.getStatus();
      return { success: true, data: status };
    } catch (error: unknown) {
      logger.error('pr:gh-status failed', error);
      return errorResponse(error);
    }
  });

  safeHandle('pr:gh-refresh-status', async (): Promise<IPCResponse<GhCliStatus>> => {
    try {
      ghCliDetector.clearCache();
      const status = await ghCliDetector.getStatus();
      return { success: true, data: status };
    } catch (error: unknown) {
      logger.error('pr:gh-refresh-status failed', error);
      return errorResponse(error);
    }
  });

  // ----- gh account selection (per-project) ------------------

  safeHandle(
    'pr:gh-accounts',
    async (): Promise<IPCResponse<Array<{ login: string; host: string; active: boolean }>>> => {
      try {
        const accounts = await ghCliDetector.listAccounts();
        return { success: true, data: accounts };
      } catch (error: unknown) {
        logger.error('pr:gh-accounts failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:get-account-config',
    async (
      _event,
      workspacePath?: string,
    ): Promise<
      IPCResponse<{ defaultAccount: string | null; override: string | null; effective: string | null }>
    > => {
      try {
        return {
          success: true,
          data: {
            defaultAccount: getPrReviewDefaultGhAccount() ?? null,
            override: workspacePath ? getPrReviewGhAccountOverride(workspacePath) ?? null : null,
            effective: getEffectiveGhAccount(workspacePath) ?? null,
          },
        };
      } catch (error: unknown) {
        logger.error('pr:get-account-config failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:set-default-account',
    async (_event, login: string | null): Promise<IPCResponse<{ ok: boolean }>> => {
      try {
        setPrReviewDefaultGhAccount(login ?? undefined);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:set-default-account failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:set-account-override',
    async (
      _event,
      workspacePath: string,
      login: string | null,
    ): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        savePrReviewGhAccountOverride(workspacePath, login ?? undefined);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:set-account-override failed', error);
        return errorResponse(error);
      }
    },
  );

  // ----- Remote detection --------------------------------------

  safeHandle(
    'pr:detect-remote',
    async (
      _event,
      workspacePath: string,
    ): Promise<IPCResponse<{ remote: string; host: string } | null>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        const result = await gitStatusService.parseGitHubRemote(workspacePath);
        return { success: true, data: result };
      } catch (error: unknown) {
        logger.error('pr:detect-remote failed', error);
        return errorResponse(error);
      }
    },
  );

  // ----- PR fetch via `gh api` ---------------------------------

  safeHandle(
    'pr:list',
    async (
      _event,
      workspaceId: string,
      remote: string,
      filters: ListFilters = {},
    ): Promise<IPCResponse<PullRequestRow[]>> => {
      if (!workspaceId || !remote) {
        return { success: false, error: 'workspaceId and remote required' };
      }
      try {
        const rows = await getService().listPullRequests(workspaceId, remote, filters);
        return { success: true, data: rows };
      } catch (error: unknown) {
        logger.error('pr:list failed', { remote, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:get',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
    ): Promise<IPCResponse<PullRequestRow>> => {
      if (!workspaceId || !remote || !number) {
        return { success: false, error: 'workspaceId, remote, number required' };
      }
      try {
        const row = await getService().getPullRequest(workspaceId, remote, number);
        return { success: true, data: row };
      } catch (error: unknown) {
        logger.error('pr:get failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:files',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
    ): Promise<IPCResponse<PullRequestFileRow[]>> => {
      if (!workspaceId || !remote || !number) {
        return { success: false, error: 'workspaceId, remote, number required' };
      }
      try {
        const files = await getService().getPullRequestFiles(workspaceId, remote, number);
        return { success: true, data: files };
      } catch (error: unknown) {
        logger.error('pr:files failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:file-contents',
    async (
      _event,
      workspaceId: string,
      remote: string,
      ref: string,
      path: string,
    ): Promise<IPCResponse<{ content: string }>> => {
      if (!workspaceId || !remote || !ref || !path) {
        return { success: false, error: 'workspaceId, remote, ref, path required' };
      }
      try {
        const content = await getService().getFileContents(workspaceId, remote, ref, path);
        return { success: true, data: { content } };
      } catch (error: unknown) {
        logger.error('pr:file-contents failed', { remote, ref, path, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:commits',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
    ): Promise<IPCResponse<PullRequestCommitRow[]>> => {
      if (!workspaceId || !remote || !number) {
        return { success: false, error: 'workspaceId, remote, number required' };
      }
      try {
        const commits = await getService().getPullRequestCommits(workspaceId, remote, number);
        return { success: true, data: commits };
      } catch (error: unknown) {
        logger.error('pr:commits failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:checks',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
    ): Promise<IPCResponse<PullRequestCheckRow[]>> => {
      if (!workspaceId || !remote || !number) {
        return { success: false, error: 'workspaceId, remote, number required' };
      }
      try {
        const checks = await getService().getPullRequestChecks(workspaceId, remote, number);
        return { success: true, data: checks };
      } catch (error: unknown) {
        logger.error('pr:checks failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:conversation',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
      noCache = false,
    ): Promise<IPCResponse<TimelineEntry[]>> => {
      if (!workspaceId || !remote || !number) {
        return { success: false, error: 'workspaceId, remote, number required' };
      }
      try {
        const timeline = await getService().getConversation(workspaceId, remote, number, { noCache });
        return { success: true, data: timeline };
      } catch (error: unknown) {
        logger.error('pr:conversation failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:review-threads',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
    ): Promise<IPCResponse<ReviewThreadsResult>> => {
      if (!workspaceId || !remote || !number) {
        return { success: false, error: 'workspaceId, remote, number required' };
      }
      try {
        const data = await getService().getReviewThreads(workspaceId, remote, number);
        return { success: true, data };
      } catch (error: unknown) {
        logger.error('pr:review-threads failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:refresh',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number?: number,
    ): Promise<IPCResponse<{ fetchedAt: number }>> => {
      if (!workspaceId || !remote) {
        return { success: false, error: 'workspaceId and remote required' };
      }
      try {
        const service = getService();
        if (number) {
          await service.getPullRequest(workspaceId, remote, number);
        } else {
          await service.listPullRequests(workspaceId, remote, { state: 'open' });
        }
        return { success: true, data: { fetchedAt: Date.now() } };
      } catch (error: unknown) {
        logger.error('pr:refresh failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  // ----- Review / merge actions + access control ------------

  safeHandle(
    'pr:permissions',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
    ): Promise<IPCResponse<PrPermissions>> => {
      if (!workspaceId || !remote || !number) {
        return { success: false, error: 'workspaceId, remote, number required' };
      }
      try {
        const service = getService();
        const caps = await service.getRepoCapabilities(workspaceId, remote);

        // Read PR state from cache; fall back to a fetch if not cached yet.
        let pr = await getStore().getByNumber(workspaceId, remote, number);
        if (!pr) {
          pr = await service.getPullRequest(workspaceId, remote, number);
        }
        const raw = pr.raw as { mergeable_state?: unknown } | undefined;
        const mergeableState =
          raw && typeof raw.mergeable_state === 'string' ? raw.mergeable_state : null;
        const mergeable =
          pr.mergeable === 'mergeable' ? true : pr.mergeable === 'conflicting' ? false : null;

        const data = computePrPermissions(caps, {
          state: pr.state,
          isDraft: pr.isDraft,
          authorLogin: pr.authorLogin,
          mergeable,
          mergeableState,
        });
        return { success: true, data };
      } catch (error: unknown) {
        logger.error('pr:permissions failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:approve',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
      body?: string,
    ): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspaceId || !remote || !number) {
        return { success: false, error: 'workspaceId, remote, number required' };
      }
      try {
        const service = getService();
        await service.approvePullRequest(workspaceId, remote, number, body);
        // Refresh detail (cache-bypass) so the new review shows up; surface to
        // other windows.
        await service.getPullRequest(workspaceId, remote, number, { noCache: true });
        emitPrListUpdated(workspaceId, remote);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:approve failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:comment',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
      body: string,
    ): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspaceId || !remote || !number || !body?.trim()) {
        return { success: false, error: 'workspaceId, remote, number, body required' };
      }
      try {
        const service = getService();
        await service.commentOnPullRequest(workspaceId, remote, number, body.trim());
        emitPrListUpdated(workspaceId, remote);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:comment failed', { remote, number, error });
        return ghErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:merge',
    async (
      _event,
      workspaceId: string,
      remote: string,
      number: number,
      method: MergeMethod,
      commitTitle?: string,
      commitMessage?: string,
    ): Promise<IPCResponse<{ merged: boolean; sha: string | null }>> => {
      if (!workspaceId || !remote || !number || !method) {
        return { success: false, error: 'workspaceId, remote, number, method required' };
      }
      try {
        const service = getService();
        const result = await service.mergePullRequest(workspaceId, remote, number, method, {
          commitTitle,
          commitMessage,
        });
        // Re-fetch (cache-bypass) so the PR flips to merged in the cache + UI.
        await service.getPullRequest(workspaceId, remote, number, { noCache: true });
        emitPrListUpdated(workspaceId, remote);
        if (result.merged) {
          // Tracker lifecycle: prMergedStatus-role transition / merge comment
          // on referencing items. Best-effort — a tracker failure must not
          // turn a successful merge into an error.
          applyPrMergeToTrackers(workspaceId, remote, number).catch((err) => {
            logger.error('pr:merge tracker lifecycle failed', { remote, number, error: err });
          });
        }
        return { success: true, data: { merged: result.merged, sha: result.sha } };
      } catch (error: unknown) {
        logger.error('pr:merge failed', { remote, number, method, error });
        return ghErrorResponse(error);
      }
    },
  );

  // ----- Worktree from PR --------------------------------------

  safeHandle(
    'pr:open-worktree',
    async (
      _event,
      workspacePath: string,
      remote: string,
      number: number,
    ): Promise<IPCResponse<Worktree>> => {
      if (!workspacePath || !remote || !number) {
        return { success: false, error: 'workspacePath, remote, number required' };
      }
      try {
        const db = getDatabase();
        if (!db) {
          throw new Error('Database not initialized');
        }
        const worktreeStore = createWorktreeStore(db);

        // Idempotent: reuse an existing worktree bound to this PR if its dir
        // still exists on disk.
        const existing = await worktreeStore.findByPullRequest(workspacePath, remote, number);
        if (existing && fs.existsSync(existing.path)) {
          logger.info('Reusing existing PR worktree', { id: existing.id, number });
          return { success: true, data: existing };
        }

        // Fetch the PR head into a unique local branch. Done in its own lock,
        // released before createWorktree acquires its own (avoids re-entrancy).
        const branchName = await gitOperationLock.withLock(
          workspacePath,
          'pr-fetch',
          async () => {
            const git = createGit(workspacePath);
            const local = await git.branchLocal();
            let candidate = `pr-${number}`;
            let suffix = 2;
            while (local.all.includes(candidate)) {
              candidate = `pr-${number}-${suffix}`;
              suffix += 1;
            }
            await git.fetch('origin', `pull/${number}/head:${candidate}`);
            return candidate;
          },
        );

        // Create the worktree on a branch based off the fetched PR head, then
        // persist + start the ref watcher (mirrors worktree:create).
        const worktree = await gitWorktreeService.createWorktree(workspacePath, {
          name: `pr-${number}`,
          baseBranch: branchName,
        });
        await worktreeStore.create(worktree);
        gitRefWatcher.start(worktree.path, undefined, workspacePath).catch((err) => {
          logger.error('Failed to start GitRefWatcher for PR worktree:', err);
        });

        // Link the worktree to the PR for idempotency + future badge display.
        const cached = await getStore().getByNumber(workspacePath, remote, number);
        const prUrl = resolvePrUrl(cached, remote, number);
        await worktreeStore.linkPullRequest(worktree.id, {
          prNumber: number,
          prRemote: remote,
          prUrl,
        });

        emitWorktreeListChanged(workspacePath);

        const linked = await worktreeStore.get(worktree.id);
        return { success: true, data: linked ?? worktree };
      } catch (error: unknown) {
        logger.error('pr:open-worktree failed', { remote, number, error });
        return errorResponse(error);
      }
    },
  );

  // ----- Poll scheduler ----------------------------------------

  safeHandle(
    'pr:start-polling',
    async (
      _event,
      workspacePath: string,
      workspaceId: string,
      remote: string,
    ): Promise<IPCResponse<{ started: boolean }>> => {
      if (!workspacePath || !workspaceId || !remote) {
        return { success: false, error: 'workspacePath, workspaceId, remote required' };
      }
      try {
        getScheduler().start(workspacePath, workspaceId, remote);
        return { success: true, data: { started: true } };
      } catch (error: unknown) {
        logger.error('pr:start-polling failed', { workspacePath, remote, error });
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:stop-polling',
    async (_event, workspacePath: string): Promise<IPCResponse<{ stopped: boolean }>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        getScheduler().stop(workspacePath);
        return { success: true, data: { stopped: true } };
      } catch (error: unknown) {
        logger.error('pr:stop-polling failed', { workspacePath, error });
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:poll-now',
    async (_event, workspacePath: string): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        await getScheduler().pollNow(workspacePath);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:poll-now failed', { workspacePath, error });
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:overlay-get-or-create',
    async (
      _event,
      workspacePath: string,
      input: Omit<GithubPrOverlayInput, 'workspacePath'>,
    ): Promise<IPCResponse<GithubPrOverlayResult>> => {
      if (!workspacePath || !input || typeof input !== 'object') {
        return { success: false, error: 'workspacePath and input required' };
      }
      try {
        const result = await getGithubPrOverlayService().getOrCreate({ ...input, workspacePath });
        return { success: true, data: result };
      } catch (error: unknown) {
        logger.error('pr:overlay-get-or-create failed', { workspacePath, error });
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:find-review-sessions',
    async (
      _event,
      workspacePath: string,
      remote: string,
      number: number,
    ): Promise<IPCResponse<string[]>> => {
      if (!workspacePath || !remote || !number) {
        return { success: false, error: 'workspacePath, remote, number required' };
      }
      try {
        const db = getDatabase();
        const ids = await findPrReviewSessionIds(db, db.getEngine(), workspacePath, remote.toLowerCase(), number);
        return { success: true, data: ids };
      } catch (error: unknown) {
        logger.error('pr:find-review-sessions failed', { workspacePath, remote, number, error });
        return errorResponse(error);
      }
    },
  );

  safeOn('pr:focus', (_event, payload: { workspacePath: string; focused: boolean } | undefined) => {
    if (!payload || typeof payload.workspacePath !== 'string') {
      logger.warn('pr:focus received invalid payload', { payload });
      return;
    }
    try {
      getScheduler().setFocus(payload.workspacePath, Boolean(payload.focused));
    } catch (error: unknown) {
      logger.warn('pr:focus failed', error);
    }
  });

  // ----- Cross-project Task <-> PR <-> Session context & linking -----

  safeHandle(
    'pr:get-cross-project-context',
    async (
      _event,
      payload: { workspacePath: string; remote: string; prNumber: number },
    ): Promise<
      IPCResponse<{
        referencingItems: TrackerRecord[];
        linkedSessions: SessionMeta[];
      }>
    > => {
      if (!payload?.workspacePath || !payload?.remote || !payload?.prNumber) {
        return { success: false, error: 'workspacePath, remote, prNumber required' };
      }
      try {
        const db = getDatabase();
        if (!db) {
          throw new Error('Database not initialized');
        }
        const wantedRemote = payload.remote.trim().toLowerCase();
        const prNumber = Number(payload.prNumber);
        // 1. Query tracker items across accessible projects
        const trackerRowsResult = await db.query<any>(
          `SELECT * FROM tracker_items WHERE COALESCE(archived, FALSE) = FALSE AND deleted_at IS NULL ORDER BY updated DESC LIMIT 1000`,
        );

        const referencingItems: TrackerRecord[] = [];
        const referencingItemIds = new Set<string>();

        for (const row of trackerRowsResult.rows ?? []) {
          const rowWs = row.workspace as string | undefined;
          const isSameWs = rowWs ? sameWorkspaceIdentity(rowWs, payload.workspacePath) : false;
          const isAccessible =
            isSameWs || (rowWs ? canAccessProjectSessions(payload.workspacePath, rowWs) : false);
          if (!isAccessible) continue;

          const item = rowToTrackerItem(row);
          const record = trackerItemToRecord(item);
          const refs = getRecordPrReferences(record);
          const matchesPr = refs.some(
            (ref: PrReference) => ref.remote === wantedRemote && ref.number === prNumber,
          );
          if (matchesPr) {
            referencingItems.push(record);
            referencingItemIds.add(record.id);
          }
        }

        // 2. Find worktrees bound to this PR across accessible workspaces
        const worktreeIdsForPr = new Set<string>();
        try {
          const wtResult = await db.query<any>(
            `SELECT id, workspace_path, pr_remote, pr_number FROM worktrees WHERE pr_number = $1`,
            [prNumber],
          );
          for (const wt of wtResult.rows ?? []) {
            if (typeof wt.pr_remote === 'string' && wt.pr_remote.toLowerCase() === wantedRemote) {
              const wtWs = wt.workspace_path as string | undefined;
              if (
                !wtWs ||
                sameWorkspaceIdentity(wtWs, payload.workspacePath) ||
                canAccessProjectSessions(payload.workspacePath, wtWs)
              ) {
                worktreeIdsForPr.add(wt.id);
              }
            }
          }
        } catch {
          // Non-fatal if worktrees table columns differ
        }

        // 3. Query sessions across accessible projects
        const sessionRowsResult = await db.query<any>(
          `SELECT id, title, provider, model, session_type, workspace_id, worktree_id,
                  parent_session_id, created_at, updated_at, is_archived, is_pinned, metadata
           FROM ai_sessions
           WHERE session_type IS NULL OR session_type != 'workstream'
           ORDER BY updated_at DESC
           LIMIT 500`,
        );

        const linkedSessions: SessionMeta[] = [];

        for (const row of sessionRowsResult.rows ?? []) {
          const session = sessionRowToMeta(row);
          const isLinkedToPrDirectly = (session.linkedPullRequests ?? []).some(
            (pr) => pr.remote === wantedRemote && pr.number === prNumber,
          );
          const isLinkedViaTracker = (session.linkedTrackerItemIds ?? []).some((id) =>
            referencingItemIds.has(id),
          );
          const isLinkedViaWorktree = Boolean(
            row.worktree_id && worktreeIdsForPr.has(row.worktree_id),
          );
          if (isLinkedToPrDirectly || isLinkedViaTracker || isLinkedViaWorktree) {
            linkedSessions.push(session);
          }
        }

        return {
          success: true,
          data: {
            referencingItems,
            linkedSessions,
          },
        };
      } catch (error: unknown) {
        logger.error('pr:get-cross-project-context failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:link-tracker-item',
    async (
      _event,
      payload: {
        workspacePath: string;
        itemId: string;
        remote: string;
        number: number;
        url?: string;
      },
    ): Promise<IPCResponse<{ linked: boolean; item?: TrackerRecord }>> => {
      if (!payload?.workspacePath || !payload?.itemId || !payload?.remote || !payload?.number) {
        return { success: false, error: 'workspacePath, itemId, remote, number required' };
      }
      try {
        const db = getDatabase();
        if (!db) throw new Error('Database not initialized');
        const prRef = parsePullRequestReference({
          remote: payload.remote,
          number: payload.number,
          url: payload.url,
        });
        if (!prRef) {
          return { success: false, error: 'Invalid pull request reference' };
        }
        const rowRes = await db.query<any>(
          `SELECT * FROM tracker_items WHERE (id = $1 OR issue_key = $1) AND deleted_at IS NULL`,
          [payload.itemId],
        );
        const row = (rowRes.rows ?? []).find(
          (r: any) =>
            !r.workspace ||
            sameWorkspaceIdentity(r.workspace, payload.workspacePath) ||
            canAccessProjectSessions(payload.workspacePath, r.workspace),
        );
        if (!row) {
          return { success: false, error: `Tracker item not found: ${payload.itemId}` };
        }
        const linked = await linkPullRequestToTrackerItem(row.id, prRef);
        const updatedRes = await db.query<any>(
          `SELECT * FROM tracker_items WHERE id = $1`,
          [row.id],
        );
        const updatedRow = updatedRes.rows[0] ?? row;
        const updatedItem = rowToTrackerItem(updatedRow);
        const updatedRecord = trackerItemToRecord(updatedItem);

        // Notify owning window and any other open window
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send('document-service:tracker-items-changed', {
              added: [],
              updated: [updatedItem],
              removed: [],
              timestamp: new Date(),
            });
          }
        }
        return { success: true, data: { linked, item: updatedRecord } };
      } catch (error: unknown) {
        logger.error('pr:link-tracker-item failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:unlink-tracker-item',
    async (
      _event,
      payload: {
        workspacePath: string;
        itemId: string;
        remote: string;
        number: number;
      },
    ): Promise<IPCResponse<{ unlinked: boolean }>> => {
      if (!payload?.workspacePath || !payload?.itemId || !payload?.remote || !payload?.number) {
        return { success: false, error: 'workspacePath, itemId, remote, number required' };
      }
      try {
        const db = getDatabase();
        if (!db) throw new Error('Database not initialized');
        const rowRes = await db.query<any>(
          `SELECT * FROM tracker_items WHERE (id = $1 OR issue_key = $1) AND deleted_at IS NULL`,
          [payload.itemId],
        );
        const row = (rowRes.rows ?? []).find(
          (r: any) =>
            !r.workspace ||
            sameWorkspaceIdentity(r.workspace, payload.workspacePath) ||
            canAccessProjectSessions(payload.workspacePath, r.workspace),
        );
        if (!row) {
          return { success: false, error: `Tracker item not found: ${payload.itemId}` };
        }
        const unlinked = await unlinkPullRequestFromTrackerItem(row.id, {
          remote: payload.remote,
          number: payload.number,
        });
        const updatedRes = await db.query<any>(
          `SELECT * FROM tracker_items WHERE id = $1`,
          [row.id],
        );
        if (updatedRes.rows[0]) {
          const updatedItem = rowToTrackerItem(updatedRes.rows[0]);
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) {
              win.webContents.send('document-service:tracker-items-changed', {
                added: [],
                updated: [updatedItem],
                removed: [],
                timestamp: new Date(),
              });
            }
          }
        }
        return { success: true, data: { unlinked } };
      } catch (error: unknown) {
        logger.error('pr:unlink-tracker-item failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:link-session',
    async (
      _event,
      payload: {
        workspacePath: string;
        sessionId: string;
        remote: string;
        number: number;
        url?: string;
      },
    ): Promise<IPCResponse<{ linked: boolean }>> => {
      if (!payload?.workspacePath || !payload?.sessionId || !payload?.remote || !payload?.number) {
        return { success: false, error: 'workspacePath, sessionId, remote, number required' };
      }
      try {
        const db = getDatabase();
        if (!db) throw new Error('Database not initialized');
        const prRef = parsePullRequestReference({
          remote: payload.remote,
          number: payload.number,
          url: payload.url,
        });
        if (!prRef) {
          return { success: false, error: 'Invalid pull request reference' };
        }
        const sessionRes = await db.query<any>(
          `SELECT workspace_id FROM ai_sessions WHERE id = $1`,
          [payload.sessionId],
        );
        if (sessionRes.rows.length === 0) {
          return { success: false, error: `Session not found: ${payload.sessionId}` };
        }
        const sessionWs = sessionRes.rows[0]?.workspace_id as string | undefined;
        if (
          sessionWs &&
          !sameWorkspaceIdentity(sessionWs, payload.workspacePath) &&
          !canAccessProjectSessions(payload.workspacePath, sessionWs)
        ) {
          return {
            success: false,
            error: `Cross-project session access is not enabled between "${payload.workspacePath}" and "${sessionWs}".`,
          };
        }
        const linked = await linkPullRequestToSession(payload.sessionId, prRef);
        const afterRes = await db.query<any>(
          `SELECT metadata FROM ai_sessions WHERE id = $1`,
          [payload.sessionId],
        );
        const linkedIds = readLinkedTrackerItemIds(afterRes.rows[0]?.metadata);
        const linkedPrs = readLinkedPullRequests(afterRes.rows[0]?.metadata);
        await notifySessionLinkedTrackerChanged(payload.sessionId, linkedIds, linkedPrs);
        return { success: true, data: { linked } };
      } catch (error: unknown) {
        logger.error('pr:link-session failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:unlink-session',
    async (
      _event,
      payload: {
        workspacePath: string;
        sessionId: string;
        remote: string;
        number: number;
      },
    ): Promise<IPCResponse<{ unlinked: boolean }>> => {
      if (!payload?.workspacePath || !payload?.sessionId || !payload?.remote || !payload?.number) {
        return { success: false, error: 'workspacePath, sessionId, remote, number required' };
      }
      try {
        const db = getDatabase();
        if (!db) throw new Error('Database not initialized');
        const unlinked = await unlinkPullRequestFromSession(payload.sessionId, {
          remote: payload.remote,
          number: payload.number,
        });
        const afterRes = await db.query<any>(
          `SELECT metadata FROM ai_sessions WHERE id = $1`,
          [payload.sessionId],
        );
        if (afterRes.rows.length > 0) {
          const linkedIds = readLinkedTrackerItemIds(afterRes.rows[0]?.metadata);
          const linkedPrs = readLinkedPullRequests(afterRes.rows[0]?.metadata);
          await notifySessionLinkedTrackerChanged(payload.sessionId, linkedIds, linkedPrs);
        }
        return { success: true, data: { unlinked } };
      } catch (error: unknown) {
        logger.error('pr:unlink-session failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:resolve-workspace-for-remote',
    async (
      _event,
      payload: { workspacePath: string; remote: string },
    ): Promise<IPCResponse<{ workspacePath: string | null }>> => {
      if (!payload?.workspacePath || !payload?.remote) {
        return { success: false, error: 'workspacePath and remote required' };
      }
      try {
        const db = getDatabase();
        if (!db) throw new Error('Database not initialized');
        const workspacePath = await resolveWorkspaceForRemote(
          db,
          payload.workspacePath,
          payload.remote,
          (candidate) =>
            fs.existsSync(candidate) && canAccessProjectSessions(payload.workspacePath, candidate),
        );
        return { success: true, data: { workspacePath } };
      } catch (error: unknown) {
        logger.error('pr:resolve-workspace-for-remote failed', error);
        return errorResponse(error);
      }
    },
  );

  // ----- Link pickers: search every accessible project -----

  safeHandle(
    'links:search-tracker-items',
    async (_event, payload: LinkSearchPayload): Promise<IPCResponse<TrackerRecord[]>> => {
      if (!payload?.workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        const db = getDatabase();
        if (!db) throw new Error('Database not initialized');
        const rows = await searchLinkableTrackerRows<any>(
          db,
          (candidate) => canAccessProjectSessions(payload.workspacePath, candidate),
          payload,
        );
        return { success: true, data: rows.map((row) => trackerItemToRecord(rowToTrackerItem(row))) };
      } catch (error: unknown) {
        logger.error('links:search-tracker-items failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'links:search-sessions',
    async (_event, payload: LinkSearchPayload): Promise<IPCResponse<SessionMeta[]>> => {
      if (!payload?.workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        const db = getDatabase();
        if (!db) throw new Error('Database not initialized');
        const rows = await searchLinkableSessionRows<any>(
          db,
          (candidate) => canAccessProjectSessions(payload.workspacePath, candidate),
          payload,
        );
        return { success: true, data: rows.map(sessionRowToMeta) };
      } catch (error: unknown) {
        logger.error('links:search-sessions failed', error);
        return errorResponse(error);
      }
    },
  );
}

/**
 * Tear down the poll scheduler. Called from main `app.on('will-quit', ...)`
 * to clear all timers before the process exits.
 */
export function stopPullRequestPollScheduler(): void {
  stopGithubPollScheduler();
}
