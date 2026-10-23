// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { PullRequestListView } from '../PullRequestListView';
import { prListAtom, prListUpdatedAtom } from '../../../store/atoms/pullRequests';
import type { PullRequestRow } from '../../../services/RendererPullRequestService';

const { list } = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../../../services/RendererPullRequestService', () => ({ getPullRequestService: () => ({ list }) }));
vi.mock('../usePrTrackerContext', () => ({
  usePrTrackerReferences: () => new Map(),
  useSessionCountsByTrackerItem: () => new Map(),
}));
vi.mock('../PullRequestRow', () => ({
  PullRequestRow: ({ pr }: { pr: PullRequestRow }) => <div>{pr.title}</div>,
}));
vi.mock('../GithubListToolbar', () => ({
  GithubListToolbar: ({ onRefresh }: { onRefresh: () => void }) => <button onClick={onRefresh}>Refresh</button>,
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const row = (workspaceId: string, title: string) => ({
  id: title, workspaceId, remote: 'owner/repo', title, number: 42, updatedAt: 1,
}) as PullRequestRow;

it('shows cached PRs while refreshing and retains them when GitHub fails', async () => {
  const store = createStore();
  let rejectRefresh!: (reason: Error) => void;
  const refresh = new Promise<PullRequestRow[]>((_resolve, reject) => { rejectRefresh = reject; });
  list.mockImplementation((_workspace, _remote, filters) =>
    filters?.cacheOnly ? Promise.resolve([row('/a', 'Cached PR')]) : refresh);
  render(<Provider store={store}><PullRequestListView workspaceId="/a" remote="owner/repo" isActive /></Provider>);
  await waitFor(() => expect(screen.queryByText('Cached PR')).not.toBeNull());
  await act(async () => rejectRefresh(new Error('GitHub unavailable')));
  expect(screen.queryByText('Cached PR')).not.toBeNull();
  expect(screen.queryByText(/GitHub unavailable/)).not.toBeNull();
});

it('ignores a completed request from a previous workspace and reuses poll results', async () => {
  const store = createStore();
  let resolveOld!: (rows: PullRequestRow[]) => void;
  const old = new Promise<PullRequestRow[]>(resolve => { resolveOld = resolve; });
  list.mockImplementation((workspace, _remote, filters) => {
    if (filters?.cacheOnly) return Promise.resolve([]);
    return workspace === '/a' ? old : Promise.resolve([row('/b', 'Workspace B PR')]);
  });
  const view = render(<Provider store={store}><PullRequestListView workspaceId="/a" remote="owner/repo" isActive /></Provider>);
  await waitFor(() => expect(list).toHaveBeenCalled());
  view.rerender(<Provider store={store}><PullRequestListView workspaceId="/b" remote="owner/repo" isActive /></Provider>);
  await waitFor(() => expect(screen.queryByText('Workspace B PR')).not.toBeNull());
  await act(async () => resolveOld([row('/a', 'Wrong workspace')]));
  expect(store.get(prListAtom).map(pr => pr.workspaceId)).toEqual(['/b']);
  list.mockClear();
  await act(async () => {
    store.set(prListUpdatedAtom, { version: 1, payload: { workspacePath: '/b', remote: 'owner/repo' } });
  });
  await waitFor(() => expect(list).toHaveBeenCalledWith('/b', 'owner/repo', expect.objectContaining({ preferCached: true })));
  list.mockClear();
  await act(async () => {
    store.set(prListUpdatedAtom, { version: 2, payload: { workspacePath: '/a', remote: 'owner/repo' } });
  });
  expect(list).not.toHaveBeenCalled();
});
