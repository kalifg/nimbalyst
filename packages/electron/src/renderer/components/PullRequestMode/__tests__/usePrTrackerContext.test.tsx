// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { usePrTrackerContext } from '../usePrTrackerContext';

vi.mock('@nimbalyst/runtime/plugins/TrackerPlugin/prReferences', async () => {
  const { atom } = await import('jotai');
  const references = atom(new Map());
  return { prTrackerReferencesAtom: () => references };
});
vi.mock('../../../store/atoms/sessions', async () => {
  const { atom } = await import('jotai');
  return {
    sessionRegistryAtom: atom(new Map([
      ['session-1', { id: 'session-1', worktreeId: 'worktree-1', updatedAt: 1 }],
    ])),
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('never exposes the previous PR worktree session while the new lookup is pending', async () => {
  let resolveLookup!: (rows: unknown[]) => void;
  vi.stubGlobal('electronAPI', {
    invoke: vi.fn().mockImplementation(() => new Promise(resolve => {
      resolveLookup = resolve;
    })),
  });
  const renders: string[][] = [];
  const view = renderHook(({ number }) => {
    const context = usePrTrackerContext('/workspace', 'owner/repo', number);
    renders.push(context.sessions.map(session => session.id));
    return context;
  }, { initialProps: { number: 1 } });

  await act(async () => {
    resolveLookup([{ id: 'worktree-1', prNumber: 1, prRemote: 'owner/repo' }]);
  });
  expect(view.result.current.sessions.map(session => session.id)).toEqual(['session-1']);
  renders.length = 0;
  view.rerender({ number: 2 });
  expect(renders.every(sessions => sessions.length === 0)).toBe(true);
  await act(async () => { resolveLookup([]); });
  expect(view.result.current.sessions).toEqual([]);
});

it('resolves cross-project tracker items and sessions linked to the PR', async () => {
  vi.stubGlobal('electronAPI', {
    invoke: vi.fn().mockImplementation((channel: string) => {
      if (channel === 'worktree:list') {
        return Promise.resolve([]);
      }
      if (channel === 'pr:get-cross-project-context') {
        return Promise.resolve({
          success: true,
          data: {
            referencingItems: [
              {
                id: 'cross-task-1',
                primaryType: 'task',
                typeTags: ['task'],
                issueKey: 'WEB-42',
                archived: false,
                fields: { title: 'Cross-project frontend task', status: 'in-progress' },
                system: {
                  workspace: '/other/chess-web',
                  updatedAt: '2026-10-22T12:00:00.000Z',
                  linkedPullRequests: [{ remote: 'owner/repo', number: 10 }],
                },
              },
            ],
            linkableItems: [],
            linkedSessions: [
              {
                id: 'cross-session-1',
                title: 'Chess web coordination session',
                provider: 'claude-code',
                workspaceId: '/other/chess-web',
                createdAt: 10,
                updatedAt: 20,
              },
            ],
            linkableSessions: [],
          },
        });
      }
      return Promise.resolve(undefined);
    }),
  });

  const view = renderHook(() => usePrTrackerContext('/workspace/chess-api', 'owner/repo', 10));

  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

  expect(view.result.current.items.map((item) => item.id)).toEqual(['cross-task-1']);
  expect(view.result.current.primary?.issueKey).toBe('WEB-42');
  expect(view.result.current.sessions.map((s) => s.id)).toEqual(['cross-session-1']);
});
