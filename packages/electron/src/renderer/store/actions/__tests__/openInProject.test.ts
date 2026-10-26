// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { initTrackerPanelLayout, trackerModeLayoutAtom } from '../../atoms/trackers';
import { prNavigateRequestAtom } from '../../atoms/pullRequests';
import { windowModeAtom } from '../../atoms/windowMode';
import { activateProject } from '../../listeners/workspaceActivationListeners';
import { navigateToNotificationSession } from '../sessionNotificationNavigation';
import { errorNotificationService } from '../../../services/ErrorNotificationService';
import { openInProject, openPullRequestInOwningProject } from '../openInProject';

vi.mock('../../listeners/workspaceActivationListeners', () => ({ activateProject: vi.fn() }));
vi.mock('../sessionNotificationNavigation', () => ({ navigateToNotificationSession: vi.fn() }));
vi.mock('../../../services/ErrorNotificationService', () => ({
  errorNotificationService: { showWarning: vi.fn() },
}));

const invoke = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  store.set(windowModeAtom, 'files');
  store.set(prNavigateRequestAtom, null);
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'workspace:get-state') return { trackerModeLayout: { selectedItemId: 'saved-item' } };
    return undefined;
  });
  (window as any).electronAPI = { invoke };
});

describe('openInProject', () => {
  it('keeps the requested task selected through the layout reloads of a project switch', async () => {
    let railInit: Promise<void> = Promise.resolve();
    vi.mocked(activateProject).mockImplementation(async () => {
      railInit = initTrackerPanelLayout('/ws/research');
      return true;
    });

    expect(await openInProject('/ws/research', { kind: 'tracker-item', itemId: 'reply-task' })).toBe(true);
    await railInit;
    await initTrackerPanelLayout('/ws/research');

    expect(store.get(windowModeAtom)).toBe('tracker');
    expect(store.get(trackerModeLayoutAtom).selectedItemId).toBe('reply-task');

    await initTrackerPanelLayout('/ws/gns');
    await initTrackerPanelLayout('/ws/research');
    expect(store.get(trackerModeLayoutAtom).selectedItemId).toBe('saved-item');
  });

  it('opens a PR in the review view of the target project', async () => {
    vi.mocked(activateProject).mockResolvedValue(true);

    await openInProject('/ws/chess', { kind: 'pull-request', remote: 'ChessCom/chess', prNumber: 42 });

    expect(activateProject).toHaveBeenCalledWith(store, '/ws/chess');
    expect(store.get(windowModeAtom)).toBe('pr-review');
    expect(store.get(prNavigateRequestAtom)).toMatchObject({ remote: 'ChessCom/chess', prNumber: 42 });
  });

  it('warns and changes nothing when the project cannot be shown', async () => {
    vi.mocked(activateProject).mockResolvedValue(false);

    expect(await openInProject('/ws/chess', { kind: 'pull-request', remote: 'o/r', prNumber: 1 })).toBe(false);

    expect(errorNotificationService.showWarning).toHaveBeenCalledOnce();
    expect(store.get(windowModeAtom)).toBe('files');
    expect(store.get(prNavigateRequestAtom)).toBeNull();
  });

  it('opens sessions through session navigation, which owns hydration', async () => {
    vi.mocked(navigateToNotificationSession).mockResolvedValue(true);

    await openInProject('/ws/research', { kind: 'session', sessionId: 'abc', title: 'Reply to Ana' });

    expect(navigateToNotificationSession).toHaveBeenCalledWith({
      sessionId: 'abc',
      workspacePath: '/ws/research',
      sourceLabel: 'Reply to Ana',
    });
    expect(activateProject).not.toHaveBeenCalled();
  });
});

describe('openPullRequestInOwningProject', () => {
  it('opens the PR in the project that lists its repository', async () => {
    vi.mocked(activateProject).mockResolvedValue(true);
    invoke.mockImplementation(async (channel: string) =>
      channel === 'pr:resolve-workspace-for-remote'
        ? { success: true, data: { workspacePath: '/ws/chess' } }
        : undefined,
    );

    await openPullRequestInOwningProject('/ws/gns', 'ChessCom/chess', 7);

    expect(invoke).toHaveBeenCalledWith('pr:resolve-workspace-for-remote', {
      workspacePath: '/ws/gns',
      remote: 'ChessCom/chess',
    });
    expect(activateProject).toHaveBeenCalledWith(store, '/ws/chess');
    expect(store.get(prNavigateRequestAtom)).toMatchObject({ prNumber: 7 });
  });

  it('falls back to GitHub when no accessible project lists the repository', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    invoke.mockResolvedValue({ success: true, data: { workspacePath: null } });

    await openPullRequestInOwningProject('/ws/gns', 'ChessCom/chess', 7);

    expect(open).toHaveBeenCalledWith('https://github.com/chesscom/chess/pull/7', '_blank');
    expect(activateProject).not.toHaveBeenCalled();
  });
});
