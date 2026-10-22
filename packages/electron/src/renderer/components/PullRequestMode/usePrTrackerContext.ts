/**
 * PR ↔ tracker ↔ session context for the PR view.
 *
 * Resolves, for one PR (or a whole remote), the tracker items referencing it
 * and the sessions attached to those items or to the PR's worktree. All
 * tracker/session resolution is reference-based — no tracker type name is
 * privileged (see prReferences.ts).
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { TrackerRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import { prTrackerReferencesAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/prReferences';
import { sessionRegistryAtom, type SessionMeta } from '../../store/atoms/sessions';
import { resolveLinkedSessions } from '../../utils/resolveLinkedSessions';
import { compareTrackerUpdatedAtDesc } from './prTrackerSort';

/** Referencing tracker items for every PR number of a remote (lowercased key). */
export function usePrTrackerReferences(remote: string | null): Map<number, TrackerRecord[]> {
  return useAtomValue(prTrackerReferencesAtom(remote ?? ''));
}

export interface PrTrackerContext {
  /** Tracker items referencing this PR, most recently updated first (local + accessible cross-project). */
  items: TrackerRecord[];
  /** The primary (most recently updated) referencing item, for badges. */
  primary: TrackerRecord | null;
  /** Sessions linked to any referencing item, bound to the PR's worktree, or linked directly to this PR. */
  sessions: SessionMeta[];
  /** Candidate tracker items (including cross-project accessible items) available to link to this PR. */
  linkableItems?: TrackerRecord[];
  /** Candidate AI sessions (including cross-project accessible sessions) available to link to this PR. */
  linkableSessions?: SessionMeta[];
  /** Trigger an immediate refresh of cross-project context after linking/unlinking. */
  refreshContext?: () => void;
}

export function usePrTrackerContext(
  workspacePath: string,
  remote: string | null,
  prNumber: number,
): PrTrackerContext {
  const references = usePrTrackerReferences(remote);
  const sessionRegistry = useAtomValue(sessionRegistryAtom);
  const localItems = useMemo(() => references.get(prNumber) ?? [], [references, prNumber]);

  const selectionKey = JSON.stringify([workspacePath, remote, prNumber]);
  const [worktree, setWorktree] = useState<{ key: string; id: string | null } | null>(null);
  const worktreeId = worktree?.key === selectionKey ? worktree.id : null;
  const [crossContext, setCrossContext] = useState<{
    key: string;
    referencingItems: TrackerRecord[];
    linkableItems: TrackerRecord[];
    linkedSessions: SessionMeta[];
    linkableSessions: SessionMeta[];
  } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refreshContext = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setWorktree(null);
    if (!remote || !prNumber) return;
    window.electronAPI
      .invoke('worktree:list', workspacePath)
      .then((worktrees: Array<{ id: string; prNumber?: number; prRemote?: string }>) => {
        if (cancelled) return;
        if (Array.isArray(worktrees)) {
          const match = worktrees.find(
            (w) => w.prNumber === prNumber && w.prRemote?.toLowerCase() === remote.toLowerCase(),
          );
          setWorktree({ key: selectionKey, id: match?.id ?? null });
        }
        return window.electronAPI?.invoke('pr:get-cross-project-context', {
          workspacePath,
          remote,
          prNumber,
        });
      })
      .then(
        (
          res:
            | {
                success?: boolean;
                data?: {
                  referencingItems?: TrackerRecord[];
                  linkableItems?: TrackerRecord[];
                  linkedSessions?: SessionMeta[];
                  linkableSessions?: SessionMeta[];
                };
              }
            | undefined,
        ) => {
          if (cancelled || !res?.success || !res.data) return;
          setCrossContext({
            key: selectionKey,
            referencingItems: res.data.referencingItems ?? [],
            linkableItems: res.data.linkableItems ?? [],
            linkedSessions: res.data.linkedSessions ?? [],
            linkableSessions: res.data.linkableSessions ?? [],
          });
        },
      )
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [workspacePath, remote, prNumber, selectionKey, refreshTick]);

  const activeCross = crossContext?.key === selectionKey ? crossContext : null;

  const items = useMemo(() => {
    const byId = new Map<string, TrackerRecord>();
    for (const item of localItems) {
      byId.set(item.id, item);
    }
    for (const item of activeCross?.referencingItems ?? []) {
      if (!byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
    return Array.from(byId.values()).sort(compareTrackerUpdatedAtDesc);
  }, [localItems, activeCross]);

  const sessions = useMemo(() => {
    const byId = new Map<string, SessionMeta>();
    const wantedRemote = remote?.toLowerCase() ?? '';
    for (const item of items) {
      for (const session of resolveLinkedSessions(item, sessionRegistry)) {
        byId.set(session.id, session);
      }
    }
    if (worktreeId) {
      sessionRegistry.forEach((session) => {
        if (session.worktreeId === worktreeId) byId.set(session.id, session);
      });
    }
    if (wantedRemote && prNumber) {
      sessionRegistry.forEach((session) => {
        if (
          session.linkedPullRequests?.some(
            (pr) => pr.remote?.toLowerCase() === wantedRemote && pr.number === prNumber,
          )
        ) {
          byId.set(session.id, session);
        }
      });
    }
    for (const session of activeCross?.linkedSessions ?? []) {
      if (!byId.has(session.id)) {
        byId.set(session.id, session);
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }, [items, sessionRegistry, worktreeId, remote, prNumber, activeCross]);

  const linkableSessions = useMemo(() => {
    const linkedIds = new Set(sessions.map((s) => s.id));
    const byId = new Map<string, SessionMeta>();
    sessionRegistry.forEach((session) => {
      if (!session.isArchived && session.sessionType !== 'workstream' && !linkedIds.has(session.id)) {
        byId.set(session.id, session);
      }
    });
    for (const session of activeCross?.linkableSessions ?? []) {
      if (!session.isArchived && session.sessionType !== 'workstream' && !linkedIds.has(session.id) && !byId.has(session.id)) {
        byId.set(session.id, session);
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }, [sessions, sessionRegistry, activeCross]);

  return {
    items,
    primary: items[0] ?? null,
    sessions,
    linkableItems: activeCross?.linkableItems ?? [],
    linkableSessions,
    refreshContext,
  };
}

/**
 * Session-link presence per tracker item id, for cheap list-row dots.
 * Counts reverse links (session → item); combine with the item's forward
 * linkedSessions when testing presence.
 */
export function useSessionCountsByTrackerItem(): Map<string, number> {
  const sessionRegistry = useAtomValue(sessionRegistryAtom);
  return useMemo(() => {
    const counts = new Map<string, number>();
    sessionRegistry.forEach((session) => {
      for (const ref of session.linkedTrackerItemIds || []) {
        counts.set(ref, (counts.get(ref) || 0) + 1);
      }
    });
    return counts;
  }, [sessionRegistry]);
}
