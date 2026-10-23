// @vitest-environment jsdom
import React from 'react';
import { Provider } from 'jotai';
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


it('restores a directly linked review session after selecting another PR, without a tracker or worktree', async () => {
  const { store } = await import('@nimbalyst/runtime/store');
  const { sessionRegistryAtom } = await import('../../../store/atoms/sessions');
  const { sessionListMetadata } = await import('../../../store/atoms/sessionListMetadata');
  const review = sessionListMetadata({
    id: 'review', createdAt: 1, updatedAt: 2,
    linkedPullRequests: [{ remote: 'Owner/Repo', number: 1 }],
  }, '/workspace');
  const otherWorkspace = { ...review, id: 'other-workspace', workspaceId: '/other' };
  store.set(sessionRegistryAtom, new Map([[review.id, review], [otherWorkspace.id, otherWorkspace]]));
  vi.stubGlobal('electronAPI', { invoke: vi.fn().mockResolvedValue([]) });
  const view = renderHook(({ number }) => usePrTrackerContext('/workspace', 'owner/repo', number), {
    initialProps: { number: 1 },
    wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
  });
  await act(async () => {});
  expect(view.result.current.sessions.map(s => s.id)).toEqual(['review']);
  view.rerender({ number: 2 });
  expect(view.result.current.sessions).toEqual([]);
  view.rerender({ number: 1 });
  expect(view.result.current.sessions.map(s => s.id)).toEqual(['review']);
  await act(async () => {});
});
