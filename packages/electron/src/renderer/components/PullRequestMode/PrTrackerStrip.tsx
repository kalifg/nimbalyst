/**
 * PrTrackerStrip — the tracker/session context row in the PR detail header.
 *
 * Shows, for the selected PR: each referencing tracker item (issue-key chip →
 * tracker mode, editable status pill using the item's own schema options),
 * the linked review sessions (session chips → the PR chat pane), the primary
 * item's notes one-liner, and a "Link tracker item" picker for connecting any
 * existing item (of any type) to this PR via system.linkedPullRequests.
 */

import type { JSX } from 'react';
import { useMemo, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol, ProviderIcon, SessionReferenceChip } from '@nimbalyst/runtime';
import type { TrackerRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import { globalRegistry, getRoleField } from '@nimbalyst/runtime/plugins/TrackerPlugin/models';
import {
  getRecordTitle,
  getRecordStatus,
  getStatusOptions,
  resolveRoleFieldName,
} from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerRecordAccessors';
import { trackerItemsArrayAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import {
  getRecordPrReferences,
  buildPrUrl,
  type PrReference,
} from '@nimbalyst/runtime/plugins/TrackerPlugin/prReferences';
import type { LinkedPullRequest } from '@nimbalyst/runtime/core/TrackerRecord';
import { FloatingPortal, useFloatingMenu } from '../../hooks/useFloatingMenu';
import { dispatchOpenSessionInTab } from '../../store/actions/sessionHistoryActions';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import { prRemoteAtom } from '../../store/atoms/pullRequests';
import { sessionRegistryAtom, type SessionMeta } from '../../store/atoms/sessions';
import { statusOptionFor, trackerColorStyle } from './PrTrackerBadge';
import { compareTrackerUpdatedAtDesc } from './prTrackerSort';
import type { PrTrackerContext } from './usePrTrackerContext';

interface PrTrackerStripProps {
  remote: string;
  prNumber: number;
  /**
   * Tracker items + linked sessions for this PR. Owned by PullRequestMode so
   * the strip and the chat pane resolve the same sessions exactly once.
   */
  context: PrTrackerContext;
  /** PR state, for surfacing externally merged/closed PRs with active items. */
  prState?: 'open' | 'merged' | 'closed';
  /**
   * Opens a linked session — the PR pane loads it into its own chat sidebar so
   * the review stays next to the diff. Without it, sessions open in Agent mode.
   */
  onOpenSession?: (sessionId: string) => void;
}

function navigateToTrackerItem(itemId: string): void {
  window.dispatchEvent(
    new CustomEvent('nimbalyst:navigate-tracker-item', { detail: { itemId } })
  );
}

async function updateItemFields(record: TrackerRecord, updates: Record<string, unknown>): Promise<void> {
  const tracker = globalRegistry.get(record.primaryType);
  await window.electronAPI.documentService.updateTrackerItem({
    itemId: record.id,
    updates,
    sharing: tracker?.sharing ?? 'personal',
    draftByDefault: tracker?.draftByDefault ?? false,
  });
}

/** Editable status pill: the item's own workflowStatus options in a menu. */
function StatusPill({ record }: { record: TrackerRecord }): JSX.Element | null {
  const menu = useFloatingMenu({ placement: 'bottom-start' });
  const [busy, setBusy] = useState(false);
  const option = statusOptionFor(record);
  const options = getStatusOptions(record.primaryType);
  if (!option) return null;
  const style = trackerColorStyle(option.color);

  const setStatus = async (value: string) => {
    menu.setIsOpen(false);
    if (value === option.value || busy) return;
    setBusy(true);
    try {
      const statusFieldName = resolveRoleFieldName(record.primaryType, 'workflowStatus');
      await updateItemFields(record, { [statusFieldName]: value });
    } catch (err) {
      console.error('[PrTrackerStrip] Failed to update status:', err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        ref={menu.refs.setReference}
        {...menu.getReferenceProps()}
        type="button"
        data-testid="pr-tracker-status-pill"
        disabled={busy || options.length === 0}
        onClick={() => menu.setIsOpen(!menu.isOpen)}
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium transition-[filter] hover:brightness-125 disabled:opacity-60"
        style={style}
        title="Change review status"
      >
        {option.icon && <MaterialSymbol icon={option.icon} size={12} />}
        {option.label}
        {options.length > 0 && <MaterialSymbol icon="arrow_drop_down" size={14} />}
      </button>
      {menu.isOpen && (
        <FloatingPortal>
          <div
            ref={menu.refs.setFloating}
            style={menu.floatingStyles}
            {...menu.getFloatingProps()}
            className="z-50 min-w-[160px] bg-nim-secondary border border-nim rounded-md shadow-lg py-1"
          >
            {options.map((opt) => (
              <button
                key={opt.value}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                  opt.value === option.value
                    ? 'text-nim bg-nim-active'
                    : 'text-nim-muted hover:bg-nim-tertiary hover:text-nim'
                }`}
                onClick={() => void setStatus(opt.value)}
              >
                {opt.icon && (
                  <MaterialSymbol icon={opt.icon} size={13} style={{ color: opt.color }} />
                )}
                {opt.label}
              </button>
            ))}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}

/** Linked sessions beyond this many collapse into a "+N" popover. */
const MAX_INLINE_SESSION_CHIPS = 2;

/**
 * Linked sessions as the standard session chips (live title, phase dot,
 * provider glyph), with a popover for the overflow when several are linked.
 */
function LinkedSessions({
  sessions,
  workspacePath,
  onOpen,
}: {
  sessions: SessionMeta[];
  workspacePath?: string | null;
  onOpen: (sessionId: string, sessionWorkspaceId?: string) => void;
}): JSX.Element | null {
  const menu = useFloatingMenu({ placement: 'bottom-start' });
  const localRegistry = useAtomValue(sessionRegistryAtom);
  if (sessions.length === 0) return null;

  const inline = sessions.slice(0, MAX_INLINE_SESSION_CHIPS);
  const overflow = sessions.slice(MAX_INLINE_SESSION_CHIPS);

  return (
    <span className="pr-linked-sessions inline-flex items-center gap-1" data-testid="pr-linked-sessions">
      {inline.map((session) => {
        const isCrossProject = Boolean(
          session.workspaceId && workspacePath && session.workspaceId !== workspacePath,
        );
        if (!isCrossProject) {
          return (
            <SessionReferenceChip
              key={session.id}
              sessionId={session.id}
              variant="compact"
              onOpen={(id) => onOpen(id, session.workspaceId)}
            />
          );
        }
        const projectName = session.workspaceId?.split('/').filter(Boolean).pop();
        return (
          <button
            key={session.id}
            type="button"
            onClick={() => onOpen(session.id, session.workspaceId)}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] text-nim-muted hover:text-nim bg-nim-tertiary/60 hover:bg-nim-tertiary border border-nim rounded transition-colors max-w-[220px]"
            title={
              projectName
                ? `${session.title} (${projectName})`
                : session.title
            }
          >
            <ProviderIcon provider={session.provider || 'claude'} size={12} className="shrink-0" />
            <span className="truncate">{session.title}</span>
            {projectName && (
              <span className="text-[10px] text-nim-faint shrink-0">({projectName})</span>
            )}
          </button>
        );
      })}
      {overflow.length > 0 && (
        <>
          <button
            ref={menu.refs.setReference}
            {...menu.getReferenceProps()}
            type="button"
            data-testid="pr-open-session"
            className="flex items-center gap-1 px-2 py-0.5 text-[11px] text-nim-muted hover:text-nim border border-nim rounded transition-colors"
            onClick={() => menu.setIsOpen(!menu.isOpen)}
            title={`${overflow.length} more linked ${overflow.length === 1 ? 'session' : 'sessions'}`}
          >
            +{overflow.length}
            <MaterialSymbol icon="arrow_drop_down" size={14} />
          </button>
          {menu.isOpen && (
            <FloatingPortal>
              <div
                ref={menu.refs.setFloating}
                style={menu.floatingStyles}
                {...menu.getFloatingProps()}
                className="z-50 min-w-[260px] max-w-[380px] bg-nim-secondary border border-nim rounded-md shadow-lg py-1"
              >
                {overflow.map((session) => {
                  const projectName =
                    session.workspaceId && workspacePath && session.workspaceId !== workspacePath
                      ? session.workspaceId.split('/').filter(Boolean).pop()
                      : null;
                  return (
                    <button
                      key={session.id}
                      className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-nim-muted hover:bg-nim-tertiary hover:text-nim transition-colors"
                      onClick={() => {
                        menu.setIsOpen(false);
                        onOpen(session.id, session.workspaceId);
                      }}
                    >
                      <ProviderIcon provider={session.provider || 'claude'} size={13} className="shrink-0" />
                      <span className="truncate">{session.title}</span>
                      {projectName && (
                        <span className="ml-auto text-[10px] text-nim-faint shrink-0">{projectName}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </FloatingPortal>
          )}
        </>
      )}
    </span>
  );
}

/** Search picker linking any existing tracker item (local or cross-project) to this PR. */
function LinkTrackerItemButton({
  remote,
  prNumber,
  alreadyLinkedIds,
  workspacePath,
  extraItems,
  onLinked,
}: {
  remote: string;
  prNumber: number;
  alreadyLinkedIds: Set<string>;
  workspacePath?: string | null;
  extraItems?: TrackerRecord[];
  onLinked?: () => void;
}): JSX.Element {
  const menu = useFloatingMenu({ placement: 'bottom-end' });
  const [query, setQuery] = useState('');
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const allItems = useAtomValue(trackerItemsArrayAtom);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    const byId = new Map<string, TrackerRecord>();
    for (const item of allItems) {
      if (!item.archived && !alreadyLinkedIds.has(item.id)) {
        byId.set(item.id, item);
      }
    }
    for (const item of extraItems ?? []) {
      if (!item.archived && !alreadyLinkedIds.has(item.id) && !byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
    return Array.from(byId.values())
      .filter((item) => {
        if (!q) return true;
        const proj = item.system.workspace?.split('/').filter(Boolean).pop()?.toLowerCase() ?? '';
        return (
          getRecordTitle(item).toLowerCase().includes(q) ||
          item.issueKey?.toLowerCase().includes(q) ||
          proj.includes(q)
        );
      })
      .sort(compareTrackerUpdatedAtDesc)
      .slice(0, 10);
  }, [allItems, extraItems, alreadyLinkedIds, query]);

  const linkItem = async (record: TrackerRecord) => {
    if (linkingId) return;
    setLinkingId(record.id);
    try {
      const existing: LinkedPullRequest[] = (record.system.linkedPullRequests ?? []).filter(
        (ref) => !(ref.remote === remote.toLowerCase() && ref.number === prNumber),
      );
      const linkedPullRequests: LinkedPullRequest[] = [
        ...existing,
        { remote: remote.toLowerCase(), number: prNumber, url: buildPrUrl(remote.toLowerCase(), prNumber) },
      ];
      await updateItemFields(record, { linkedPullRequests });
      onLinked?.();
      menu.setIsOpen(false);
      setQuery('');
    } catch (err) {
      console.error('[PrTrackerStrip] Failed to link tracker item:', err);
    } finally {
      setLinkingId(null);
    }
  };

  return (
    <>
      <button
        ref={menu.refs.setReference}
        {...menu.getReferenceProps()}
        type="button"
        data-testid="pr-link-tracker-item"
        className="flex items-center gap-1 px-2 py-0.5 text-[11px] text-nim-faint hover:text-nim rounded transition-colors"
        onClick={() => menu.setIsOpen(!menu.isOpen)}
        title="Link a tracker item to this PR"
      >
        <MaterialSymbol icon="add_link" size={13} />
        Link tracker item
      </button>
      {menu.isOpen && (
        <FloatingPortal>
          <div
            ref={menu.refs.setFloating}
            style={menu.floatingStyles}
            {...menu.getFloatingProps()}
            className="z-50 w-[320px] bg-nim-secondary border border-nim rounded-md shadow-lg p-2"
          >
            <input
              autoFocus
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search items by title, key, or project"
              className="nim-input w-full h-7 text-xs mb-1"
              data-testid="pr-link-tracker-search"
            />
            {candidates.length === 0 ? (
              <div className="px-2 py-2 text-xs text-nim-faint">No matching items</div>
            ) : (
              candidates.map((item) => {
                const isOtherProject = Boolean(
                  item.system.workspace && workspacePath && item.system.workspace !== workspacePath,
                );
                const projectName = isOtherProject
                  ? item.system.workspace.split('/').filter(Boolean).pop()
                  : null;
                return (
                  <button
                    key={item.id}
                    disabled={linkingId != null}
                    className="w-full flex items-center gap-2 px-2 py-1.5 text-left text-xs text-nim-muted hover:bg-nim-tertiary hover:text-nim rounded transition-colors disabled:opacity-50"
                    onClick={() => void linkItem(item)}
                  >
                    {item.issueKey && (
                      <span className="font-mono text-[10px] text-nim-faint shrink-0">{item.issueKey}</span>
                    )}
                    <span className="truncate">{getRecordTitle(item)}</span>
                    <span className="ml-auto flex items-center gap-1 text-[10px] text-nim-faint shrink-0">
                      {projectName && <span className="px-1 rounded bg-nim-tertiary">{projectName}</span>}
                      <span>{item.primaryType}</span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}

/** Search picker linking any existing session (local or cross-project) directly to this PR. */
function LinkSessionButton({
  remote,
  prNumber,
  workspacePath,
  linkableSessions,
  onLinked,
}: {
  remote: string;
  prNumber: number;
  workspacePath?: string | null;
  linkableSessions: SessionMeta[];
  onLinked?: () => void;
}): JSX.Element | null {
  const menu = useFloatingMenu({ placement: 'bottom-end' });
  const [query, setQuery] = useState('');
  const [linkingId, setLinkingId] = useState<string | null>(null);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return linkableSessions
      .filter((s) => {
        if (!q) return true;
        const proj = s.workspaceId?.split('/').filter(Boolean).pop()?.toLowerCase() ?? '';
        return (s.title || '').toLowerCase().includes(q) || proj.includes(q);
      })
      .slice(0, 10);
  }, [linkableSessions, query]);

  if (!workspacePath) return null;

  const linkSession = async (session: SessionMeta) => {
    if (linkingId) return;
    setLinkingId(session.id);
    try {
      await window.electronAPI?.invoke('pr:link-session', {
        workspacePath,
        sessionId: session.id,
        remote: remote.toLowerCase(),
        number: prNumber,
        url: buildPrUrl(remote.toLowerCase(), prNumber),
      });
      onLinked?.();
      menu.setIsOpen(false);
      setQuery('');
    } catch (err) {
      console.error('[PrTrackerStrip] Failed to link session to PR:', err);
    } finally {
      setLinkingId(null);
    }
  };

  return (
    <>
      <button
        ref={menu.refs.setReference}
        {...menu.getReferenceProps()}
        type="button"
        data-testid="pr-link-session"
        className="flex items-center gap-1 px-2 py-0.5 text-[11px] text-nim-faint hover:text-nim rounded transition-colors"
        onClick={() => menu.setIsOpen(!menu.isOpen)}
        title="Link an AI session to this PR"
      >
        <MaterialSymbol icon="chat_add_on" size={13} />
        Link session
      </button>
      {menu.isOpen && (
        <FloatingPortal>
          <div
            ref={menu.refs.setFloating}
            style={menu.floatingStyles}
            {...menu.getFloatingProps()}
            className="z-50 w-[320px] bg-nim-secondary border border-nim rounded-md shadow-lg p-2"
          >
            <input
              autoFocus
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search sessions by title or project"
              className="nim-input w-full h-7 text-xs mb-1"
              data-testid="pr-link-session-search"
            />
            {candidates.length === 0 ? (
              <div className="px-2 py-2 text-xs text-nim-faint">No matching sessions</div>
            ) : (
              candidates.map((session) => {
                const isOtherProject = Boolean(
                  session.workspaceId && workspacePath && session.workspaceId !== workspacePath,
                );
                const projectName = isOtherProject
                  ? session.workspaceId?.split('/').filter(Boolean).pop()
                  : null;
                return (
                  <button
                    key={session.id}
                    disabled={linkingId != null}
                    className="w-full flex items-center gap-2 px-2 py-1.5 text-left text-xs text-nim-muted hover:bg-nim-tertiary hover:text-nim rounded transition-colors disabled:opacity-50"
                    onClick={() => void linkSession(session)}
                  >
                    <ProviderIcon provider={session.provider || 'claude'} size={12} className="shrink-0" />
                    <span className="truncate">{session.title || 'Untitled Session'}</span>
                    {projectName && (
                      <span className="ml-auto px-1 rounded bg-nim-tertiary text-[10px] text-nim-faint shrink-0">
                        {projectName}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}

/**
 * Surfaced (never auto-applied) hint for a PR that reached a terminal state
 * outside this view: offers the item's declared prMergedStatus as a one-click
 * action. Types without the role show nothing — no semantics invented.
 */
function StaleItemHint({ record }: { record: TrackerRecord }): JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const model = globalRegistry.get(record.primaryType);
  const mergedStatus = model ? getRoleField(model, 'prMergedStatus') : undefined;
  if (!mergedStatus || getRecordStatus(record) === mergedStatus) return null;
  const option = getStatusOptions(record.primaryType).find((o) => o.value === mergedStatus);

  const apply = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const statusFieldName = resolveRoleFieldName(record.primaryType, 'workflowStatus');
      await updateItemFields(record, { [statusFieldName]: mergedStatus });
    } catch (err) {
      console.error('[PrTrackerStrip] Failed to apply merged status:', err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      data-testid="pr-tracker-stale-hint"
      disabled={busy}
      onClick={() => void apply()}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium text-nim-warning bg-nim-warning/10 hover:bg-nim-warning/20 transition-colors disabled:opacity-60"
      title={`This PR is merged but ${record.issueKey ?? 'the tracker item'} is still ${getRecordStatus(record)} — click to set ${option?.label ?? mergedStatus}`}
    >
      <MaterialSymbol icon="warning" size={12} />
      PR merged — set {option?.label ?? mergedStatus}?
    </button>
  );
}

export function PrTrackerStrip({
  remote,
  prNumber,
  context,
  prState,
  onOpenSession,
}: PrTrackerStripProps): JSX.Element {
  const { items, primary, sessions, linkableItems, linkableSessions, refreshContext } = context;
  const alreadyLinkedIds = useMemo(() => new Set(items.map((i) => i.id)), [items]);
  const setWindowMode = useSetAtom(setWindowModeAtom);
  const workspacePath = useAtomValue(prRemoteAtom)?.workspacePath ?? null;

  const openSession = (sessionId: string, sessionWorkspaceId?: string) => {
    if (sessionWorkspaceId && workspacePath && sessionWorkspaceId !== workspacePath) {
      void window.electronAPI?.invoke('workspace:open', sessionWorkspaceId);
      return;
    }
    if (onOpenSession) {
      onOpenSession(sessionId);
      return;
    }
    void dispatchOpenSessionInTab(sessionId).then(() => setWindowMode('agent'));
  };

  const openTrackerItem = (item: TrackerRecord) => {
    if (item.system.workspace && workspacePath && item.system.workspace !== workspacePath) {
      void window.electronAPI?.invoke('workspace:open', item.system.workspace);
      return;
    }
    navigateToTrackerItem(item.id);
  };

  const notes = typeof primary?.fields.notes === 'string' ? primary.fields.notes : '';

  return (
    <div className="pr-tracker-strip px-4 pb-1" data-testid="pr-tracker-strip">
      <div className="flex items-center gap-2 flex-wrap min-w-0">
        {items.map((item) => {
          const isOtherProject = Boolean(
            item.system.workspace && workspacePath && item.system.workspace !== workspacePath,
          );
          const projectName = isOtherProject
            ? item.system.workspace.split('/').filter(Boolean).pop()
            : null;
          const displayRef = item.issueKey || getRecordTitle(item);
          return (
            <span key={item.id} className="inline-flex items-center gap-1 min-w-0">
              <button
                type="button"
                data-testid="pr-tracker-chip"
                className="font-mono text-[11px] text-nim-muted hover:text-nim hover:underline transition-colors truncate max-w-[200px]"
                onClick={() => openTrackerItem(item)}
                title={
                  projectName
                    ? `Open ${displayRef} in ${projectName}`
                    : `Open ${displayRef} in tracker`
                }
              >
                {displayRef}
                {projectName ? ` (${projectName})` : ''}
              </button>
              <StatusPill record={item} />
              {prState === 'merged' && <StaleItemHint record={item} />}
            </span>
          );
        })}
        <LinkedSessions sessions={sessions} workspacePath={workspacePath} onOpen={openSession} />
        <LinkTrackerItemButton
          remote={remote}
          prNumber={prNumber}
          alreadyLinkedIds={alreadyLinkedIds}
          workspacePath={workspacePath}
          extraItems={linkableItems}
          onLinked={refreshContext}
        />
        <LinkSessionButton
          remote={remote}
          prNumber={prNumber}
          workspacePath={workspacePath}
          linkableSessions={linkableSessions ?? []}
          onLinked={refreshContext}
        />
      </div>
      {notes && (
        <div
          className="mt-1 text-[11px] text-nim-faint truncate select-text"
          data-testid="pr-tracker-notes"
          title={notes}
        >
          {notes}
        </div>
      )}
    </div>
  );
}
