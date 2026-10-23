import { useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import type { LinkedPullRequest } from '@nimbalyst/tracker-core';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { trackerItemsArrayAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import { buildPrUrl, getRecordPrReferences } from '@nimbalyst/runtime/plugins/TrackerPlugin/prReferences';
import { sessionRegistryAtom } from '../../store/atoms/sessions';
import { navigateToPullRequest, prRemoteAtom } from '../../store/atoms/pullRequests';

/** PR navigation for the session in view, including manually linked trackers. */
export function SessionPullRequestLinks({ sessionId }: { sessionId: string }) {
  const linksAtom = useMemo(() => atom((get) => {
    const registry = get(sessionRegistryAtom);
    const session = registry.get(sessionId);
    const references = new Map<string, LinkedPullRequest>();
    const add = (ref: LinkedPullRequest) => {
      const remote = ref.remote.toLowerCase();
      references.set(`${remote}#${ref.number}`, { remote, number: ref.number });
    };
    for (const ref of session?.linkedPullRequests ?? []) add(ref);
    const linkedIds = new Set(session?.linkedTrackerItemIds ?? []);
    for (const item of get(trackerItemsArrayAtom)) {
      if (item.system.linkedSessions?.includes(sessionId) || linkedIds.has(item.id) ||
        (item.system.documentPath && linkedIds.has(`file:${item.system.documentPath}`))) {
        for (const ref of getRecordPrReferences(item)) add(ref);
      }
    }
    return { references: Array.from(references.values()), workspaceId: session?.workspaceId };
  }), [sessionId]);
  const { references, workspaceId } = useAtomValue(linksAtom);
  const prRemote = useAtomValue(prRemoteAtom);
  if (!references.length) return null;

  return (
    <div className="session-pull-request-links flex items-center gap-1 shrink-0">
      {references.map(ref => (
        <button
          key={`${ref.remote}#${ref.number}`}
          type="button"
          className="session-open-pr inline-flex items-center gap-1 px-1.5 py-px rounded text-[10px] text-nim-muted bg-nim-secondary hover:text-nim"
          data-testid="session-open-pr"
          title={`Open ${ref.remote}#${ref.number}`}
          onClick={() => {
            if (prRemote && prRemote.workspacePath === workspaceId && prRemote.remote.toLowerCase() === ref.remote) {
              navigateToPullRequest(ref.remote, ref.number);
            } else {
              void window.electronAPI.openExternal(buildPrUrl(ref.remote, ref.number));
            }
          }}
        >
          <MaterialSymbol icon="merge" size={12} />
          PR #{ref.number}
        </button>
      ))}
    </div>
  );
}
