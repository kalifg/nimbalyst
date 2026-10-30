import React, { useCallback, useEffect, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { FloatingPortal } from '@floating-ui/react';
import { trackerItemsMapAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import { store } from '@nimbalyst/runtime/store';
import { refreshSessionListAtom, setSelectedWorkstreamAtom } from '../../store/atoms/sessions';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import { worktreesFeatureAvailableAtom } from '../../store/atoms/appSettings';
import { activeFileRepoPathAtom } from '../../store/atoms/workspaceRepos';
import { activeWorkspacePathAtom } from '../../store/atoms/openProjects';
import { createNewWorktreeSessionActionAtom } from '../../store/actions/sessionHistoryActions';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { useGitRepoProbe } from '../../hooks/useGitRepoProbe';
import { WorktreeBaseBranchPicker } from '../AgenticCoding/WorktreeBaseBranchPicker';
import {
  assertTrackerItemInWorkspace,
  buildTrackerLaunchContext,
  createTrackerWorktreeSession,
  isTrackerLaunchForWorkspace,
  type TrackerLaunchContext,
} from './trackerSessionLaunch';

/**
 * Start an isolated worktree session for a tracker item. `launchWorktree` is
 * undefined where worktrees are unavailable; `branchPicker` must be rendered
 * for the launch to reach the base-branch step.
 */
export function useLaunchTrackerWorktree(workspacePath: string | null | undefined): {
  launchWorktree: ((trackerItemId: string) => void) | undefined;
  branchPicker: React.ReactNode;
} {
  const [pendingLaunch, setPendingLaunch] = useState<TrackerLaunchContext | null>(null);
  const pendingLaunchIsCurrent = isTrackerLaunchForWorkspace(pendingLaunch, workspacePath);
  // Drop a launch started in another project once the rail switches away from it.
  useEffect(() => {
    if (pendingLaunch && !pendingLaunchIsCurrent) setPendingLaunch(null);
  }, [pendingLaunch, pendingLaunchIsCurrent]);

  const isWorktreesFeatureAvailable = useAtomValue(worktreesFeatureAvailableAtom);
  const isGitRepo = useGitRepoProbe(workspacePath ?? undefined);
  // Branch from the repo the worktree will actually be created in -- in a
  // multi-root workspace that is not necessarily the primary root.
  const activeFileRepoPath = useAtomValue(activeFileRepoPathAtom);
  const sourceRepoPath = activeFileRepoPath ?? workspacePath ?? '';

  const createNewWorktreeSession = useSetAtom(createNewWorktreeSessionActionAtom);
  const refreshSessionList = useSetAtom(refreshSessionListAtom);
  const setSelectedWorkstream = useSetAtom(setSelectedWorkstreamAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);

  const launchWorktree = useCallback((trackerItemId: string) => {
    const trackerItem = store.get(trackerItemsMapAtom).get(trackerItemId);
    try {
      assertTrackerItemInWorkspace(trackerItem, workspacePath);
    } catch (err) {
      errorNotificationService.showError('Session not started', (err as Error).message);
      return;
    }
    setPendingLaunch(buildTrackerLaunchContext(trackerItemId, trackerItem));
  }, [workspacePath]);

  const handleCreate = useCallback(async (options: { baseBranch: string; name?: string }) => {
    if (!pendingLaunch?.workspacePath) return;

    try {
      const sessionId = await createTrackerWorktreeSession(
        pendingLaunch,
        store.get(activeWorkspacePathAtom),
        options,
        createNewWorktreeSession,
      );
      if (!sessionId) throw new Error('Worktree session was not created');

      await window.electronAPI.invoke('tracker:link-session', {
        trackerId: pendingLaunch.trackerLinkId,
        sessionId,
      });
      await refreshSessionList();
      setSelectedWorkstream({
        workspacePath: pendingLaunch.workspacePath,
        selection: { type: 'worktree', id: sessionId },
      });
      setWindowMode('agent');
      setPendingLaunch(null);
    } catch (err) {
      console.error('[useLaunchTrackerWorktree] Failed to launch worktree:', err);
      throw err;
    }
  }, [createNewWorktreeSession, pendingLaunch, refreshSessionList, setSelectedWorkstream, setWindowMode]);

  const branchPicker = pendingLaunch && pendingLaunchIsCurrent ? (
    <FloatingPortal>
      <WorktreeBaseBranchPicker
        isOpen
        repoPath={sourceRepoPath}
        workspacePath={workspacePath ?? sourceRepoPath}
        initialName={pendingLaunch.worktreeName}
        onCreate={handleCreate}
        onCancel={() => setPendingLaunch(null)}
      />
    </FloatingPortal>
  ) : null;

  return {
    launchWorktree: isWorktreesFeatureAvailable && isGitRepo !== false ? launchWorktree : undefined,
    branchPicker,
  };
}
