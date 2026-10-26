import { store } from '@nimbalyst/runtime/store';
import { buildPrUrl } from '@nimbalyst/runtime/plugins/TrackerPlugin/prReferences';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { prNavigateRequestAtom } from '../atoms/pullRequests';
import { selectTrackerItemInProject } from '../atoms/trackers';
import { setWindowModeAtom } from '../atoms/windowMode';
import { activateProject } from '../listeners/workspaceActivationListeners';
import { navigateToNotificationSession } from './sessionNotificationNavigation';

export type ProjectNavigationTarget =
  | { kind: 'pull-request'; remote: string; prNumber: number }
  | { kind: 'tracker-item'; itemId: string }
  | { kind: 'session'; sessionId: string; title?: string };

function projectName(workspacePath: string): string {
  return workspacePath.split(/[\\/]/).filter(Boolean).pop() || workspacePath;
}

/**
 * Show a PR, task, or session that lives in another project: switch this
 * window's rail to that project, then select the target there.
 */
export async function openInProject(
  workspacePath: string,
  target: ProjectNavigationTarget,
): Promise<boolean> {
  if (target.kind === 'session') {
    return navigateToNotificationSession({
      sessionId: target.sessionId,
      workspacePath,
      sourceLabel: target.title || `Session ${target.sessionId.slice(0, 8)}`,
    });
  }

  if (!(await activateProject(store, workspacePath))) {
    errorNotificationService.showWarning(
      `Could not open ${projectName(workspacePath)}`,
      'Nimbalyst could not switch to that project. Close a project from the rail, then retry.',
    );
    return false;
  }

  if (target.kind === 'pull-request') {
    store.set(setWindowModeAtom, 'pr-review');
    store.set(prNavigateRequestAtom, {
      remote: target.remote,
      prNumber: target.prNumber,
      version: Date.now(),
    });
  } else {
    store.set(setWindowModeAtom, 'tracker');
    selectTrackerItemInProject(workspacePath, target.itemId);
  }
  return true;
}

/**
 * Open a PR from a repository other than the current project's in the project
 * whose PR list holds it. GitHub is the fallback when no accessible project
 * has listed that repository.
 */
export async function openPullRequestInOwningProject(
  callerWorkspacePath: string,
  remote: string,
  prNumber: number,
): Promise<void> {
  let owner: string | null = null;
  try {
    const res = await window.electronAPI.invoke('pr:resolve-workspace-for-remote', {
      workspacePath: callerWorkspacePath,
      remote,
    });
    owner = res?.success ? (res.data?.workspacePath ?? null) : null;
    if (!res?.success) console.error('[openInProject] resolve-workspace-for-remote failed:', res?.error);
  } catch (error) {
    console.error('[openInProject] resolve-workspace-for-remote threw:', error);
  }

  if (!owner) {
    window.open(buildPrUrl(remote.toLowerCase(), prNumber), '_blank');
    return;
  }
  await openInProject(owner, { kind: 'pull-request', remote, prNumber });
}
