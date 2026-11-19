/**
 * TrackerPanel - Collapsible panel showing tracker items linked to the workstream.
 *
 * Aggregates linkedTrackerItemIds from all sessions in the workstream and
 * displays them as clickable rows. Clicking navigates to the item in Tracker mode.
 * Collapse state is persisted at the project level via agentModeLayoutAtom.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { TrackerRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import { trackerItemByIdAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import {
  defaultTrackerTypeColor,
  defaultTrackerTypeIcon,
} from '@nimbalyst/tracker-schema';
import { TrackerSwatchBadge } from '@nimbalyst/collab-client/trackers-ui';
import { sessionRegistryAtom, workstreamSessionsAtom } from '../../store/atoms/sessions';
import { trackerPanelCollapsedAtom, toggleTrackerPanelCollapsedAtom } from '../../store/atoms/agentMode';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import { setTrackerModeLayoutAtom } from '../../store/atoms/trackers';
import { prRemoteAtom, navigateToPullRequest } from '../../store/atoms/pullRequests';
import { openInProject } from '../../store/actions/openInProject';
import { getRecordPrReferences } from '@nimbalyst/runtime/plugins/TrackerPlugin/prReferences';

interface TrackerPanelProps {
  /** The workstream ID - tracker items from all child sessions will be shown */
  workstreamId: string;
}

export const TrackerPanel: React.FC<TrackerPanelProps> = React.memo(({
  workstreamId,
}) => {
  const isCollapsed = useAtomValue(trackerPanelCollapsedAtom);
  const toggleCollapsed = useSetAtom(toggleTrackerPanelCollapsedAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);
  const setTrackerLayout = useSetAtom(setTrackerModeLayoutAtom);

  // Aggregate linked tracker item IDs across all sessions in the workstream
  const sessionRegistry = useAtomValue(sessionRegistryAtom);
  const workstreamSessions = useAtomValue(workstreamSessionsAtom(workstreamId));

  const linkedItemIds = useMemo(() => {
    const ids = new Set<string>();
    const parentMeta = sessionRegistry.get(workstreamId);
    if (parentMeta?.linkedTrackerItemIds) {
      for (const id of parentMeta.linkedTrackerItemIds) {
        if (!id.startsWith('file:')) ids.add(id);
      }
    }
    for (const sessionId of workstreamSessions) {
      const meta = sessionRegistry.get(sessionId);
      if (meta?.linkedTrackerItemIds) {
        for (const id of meta.linkedTrackerItemIds) {
          if (!id.startsWith('file:')) ids.add(id);
        }
      }
    }
    return Array.from(ids);
  }, [sessionRegistry, workstreamId, workstreamSessions]);

  const linkedPullRequests = useMemo(() => {
    const prs = new Map<string, { remote: string; number: number; url?: string }>();
    const collect = (list?: Array<{ remote: string; number: number; url?: string }>) => {
      if (!Array.isArray(list)) return;
      for (const pr of list) {
        if (!pr?.remote || !pr?.number) continue;
        const remote = pr.remote.toLowerCase();
        const key = `${remote}#${pr.number}`;
        if (!prs.has(key)) {
          prs.set(key, { remote, number: pr.number, url: pr.url });
        }
      }
    };
    const parentMeta = sessionRegistry.get(workstreamId);
    collect(parentMeta?.linkedPullRequests);
    for (const sessionId of workstreamSessions) {
      collect(sessionRegistry.get(sessionId)?.linkedPullRequests);
    }
    return Array.from(prs.values());
  }, [sessionRegistry, workstreamId, workstreamSessions]);

  const prRemote = useAtomValue(prRemoteAtom);

  const handleToggle = useCallback(() => {
    toggleCollapsed();
  }, [toggleCollapsed]);

  const handleNavigate = useCallback((itemId: string) => {
    window.dispatchEvent(
      new CustomEvent('nimbalyst:navigate-tracker-item', { detail: { itemId } })
    );
  }, []);

  if (linkedItemIds.length === 0 && linkedPullRequests.length === 0) {
    return null;
  }

  return (
    <div className="tracker-panel border-t border-[var(--nim-border)] bg-[var(--nim-bg-secondary)]">
      {/* Header */}
      <button
        className="tracker-panel-header w-full flex items-center gap-2 px-3 py-2 bg-transparent border-none cursor-pointer text-left hover:bg-[var(--nim-bg-hover)]"
        onClick={handleToggle}
        data-testid="tracker-panel-header"
      >
        <MaterialSymbol
          icon={isCollapsed ? 'chevron_right' : 'expand_more'}
          size={16}
          className="text-[var(--nim-text-muted)] shrink-0"
        />
        <MaterialSymbol
          icon="widgets"
          size={16}
          className="text-[var(--nim-text-muted)] shrink-0"
        />
        <span className="tracker-panel-title text-xs font-medium text-[var(--nim-text)]">
          Trackers
        </span>
        <span className="tracker-panel-count ml-auto text-[11px] text-[var(--nim-text-muted)] font-mono">
          {linkedItemIds.length + linkedPullRequests.length}
        </span>
      </button>

      {/* Content */}
      {!isCollapsed && (
        <div className="tracker-panel-content px-2 pb-2 max-h-[200px] overflow-y-auto">
          <div className="flex flex-col gap-0.5">
            {linkedItemIds.map((itemId) => (
              <TrackerItemRow
                key={itemId}
                itemId={itemId}
                onNavigate={handleNavigate}
              />
            ))}
            {linkedPullRequests.map((pr) => {
              const isSameRepo = Boolean(
                prRemote && prRemote.remote.toLowerCase() === pr.remote,
              );
              const label = isSameRepo ? `PR #${pr.number}` : `${pr.remote}#${pr.number}`;
              return (
                <button
                  key={`pr:${pr.remote}#${pr.number}`}
                  type="button"
                  data-testid="tracker-panel-pr-row"
                  onClick={() => navigateToPullRequest(pr.remote, pr.number)}
                  className="tracker-item-row w-full flex items-center gap-2 px-2 py-1.5 rounded bg-transparent border-none cursor-pointer text-left hover:bg-[var(--nim-bg-hover)] transition-colors"
                  title={`Open ${pr.remote}#${pr.number}`}
                >
                  <MaterialSymbol
                    icon="merge"
                    size={14}
                    className="shrink-0 text-[var(--nim-text-muted)]"
                  />
                  <span className="flex-1 text-xs font-mono text-[var(--nim-text)] truncate">
                    {label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
});

TrackerPanel.displayName = 'TrackerPanel';

interface TrackerItemRowProps {
  itemId: string;
  onNavigate: (itemId: string) => void;
}

const TrackerItemRow: React.FC<TrackerItemRowProps> = React.memo(({ itemId, onNavigate }) => {
  const localItem = useAtomValue(trackerItemByIdAtom(itemId));
  const [remoteItem, setRemoteItem] = useState<TrackerRecord | null>(null);
  const [remoteWorkspacePath, setRemoteWorkspacePath] = useState<string | null>(null);
  const prRemote = useAtomValue(prRemoteAtom);

  useEffect(() => {
    if (localItem) {
      setRemoteItem(null);
      setRemoteWorkspacePath(null);
      return;
    }
    let cancelled = false;
    window.electronAPI
      ?.invoke?.('tracker:get-item-by-id', { itemId })
      .then((res: { success?: boolean; item?: TrackerRecord | null; workspacePath?: string | null } | null) => {
        if (!cancelled && res?.success && res.item) {
          setRemoteItem(res.item);
          setRemoteWorkspacePath(res.workspacePath ?? null);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [itemId, localItem]);

  const item = localItem ?? remoteItem;

  const handleClick = useCallback(() => {
    if (!localItem && remoteWorkspacePath) {
      void openInProject(remoteWorkspacePath, { kind: 'tracker-item', itemId });
      return;
    }
    onNavigate(itemId);
  }, [localItem, onNavigate, itemId, remoteWorkspacePath]);

  // PR jump when the item references a PR (same-repo or cross-project).
  const prReference = useMemo(() => {
    if (!item) return null;
    const refs = getRecordPrReferences(item);
    if (refs.length === 0) return null;
    if (prRemote) {
      const wanted = prRemote.remote.toLowerCase();
      const sameRepo = refs.find((ref) => ref.remote === wanted);
      if (sameRepo) return sameRepo;
    }
    return refs[0] ?? null;
  }, [item, prRemote]);

  if (!item) return null;

  // Both helpers carry their own fallback, so this panel no longer keeps a
  // private map that drifts from Tracker Mode -- `task` had a different icon
  // and `feature` a different accent in the two surfaces.
  const color = defaultTrackerTypeColor(item.primaryType);
  const icon = defaultTrackerTypeIcon(item.primaryType);
  const title = (item.fields.title as string) || 'Untitled';
  const status = item.fields.status as string;
  const remoteProjectName =
    !localItem && remoteWorkspacePath
      ? remoteWorkspacePath.split(/[/\\]/).filter(Boolean).pop()
      : null;

  return (
    <button
      className="tracker-item-row w-full flex items-center gap-2 px-2 py-1.5 rounded bg-transparent border-none cursor-pointer text-left hover:bg-[var(--nim-bg-hover)] transition-colors"
      onClick={handleClick}
      title={`${item.primaryType}: ${title}${remoteProjectName ? ` (${remoteProjectName})` : ''}`}
      data-testid="tracker-item-row"
    >
      <MaterialSymbol
        icon={icon}
        size={14}
        className="shrink-0"
        style={{ color }}
      />
      <span className="flex-1 text-xs text-[var(--nim-text)] truncate">
        {title}
      </span>
      {remoteProjectName && (
        <span className="shrink-0 text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text-muted)]">
          {remoteProjectName}
        </span>
      )}
      {prReference && (
        <span
          role="button"
          tabIndex={-1}
          className="shrink-0 inline-flex items-center text-[var(--nim-text-muted)] hover:text-[var(--nim-text)]"
          title={`Open #${prReference.number} in the PRs view`}
          data-testid="tracker-item-open-pr"
          onClick={(e) => {
            e.stopPropagation();
            navigateToPullRequest(prReference.remote, prReference.number);
          }}
        >
          <MaterialSymbol icon="merge" size={14} />
        </span>
      )}
      {status && <TrackerSwatchBadge label={status} color={color} className="shrink-0" />}
    </button>
  );
});

TrackerItemRow.displayName = 'TrackerItemRow';
