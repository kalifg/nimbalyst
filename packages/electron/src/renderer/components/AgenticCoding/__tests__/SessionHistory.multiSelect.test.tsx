// @vitest-environment jsdom
import React from 'react';
import { Provider } from 'jotai';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));
vi.mock('../SessionProviderIcon', () => ({ SessionProviderIcon: () => null }));
vi.mock('../SessionSpawnerLink', () => ({ SessionSpawnerLink: () => null }));
vi.mock('../../../hooks/useGitRepoProbe', () => ({ useGitRepoProbe: () => true }));
vi.mock('posthog-js/react', () => ({ usePostHog: () => ({ capture: vi.fn() }) }));
// jsdom has no layout, so the real list would render no rows.
vi.mock('react-virtuoso', () => ({
  Virtuoso: ({ totalCount, itemContent }: { totalCount: number; itemContent: (index: number) => React.ReactNode }) => (
    <div>{Array.from({ length: totalCount }, (_, index) => <div key={index}>{itemContent(index)}</div>)}</div>
  ),
}));
import { store } from '@nimbalyst/runtime/store';
import { SessionHistory } from '../SessionHistory';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { initWorkstreamState } from '../../../store/atoms/workstreamState';
import {
  activeSessionIdAtom,
  sessionListWorkspaceAtom,
  sessionRegistryAtom,
  type SessionMeta,
} from '../../../store/atoms/sessions';

const row = (id: string, parentSessionId: string | null = null, extra: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  title: id,
  provider: 'claude-code',
  worktreeId: null,
  uncommittedCount: 0,
  createdAt: 1,
  updatedAt: 1,
  workspaceId: '/project',
  sessionType: 'session',
  messageCount: 0,
  childCount: 0,
  isArchived: false,
  isPinned: false,
  parentSessionId,
  ...extra,
});

const rows = [
  row('stream', null, { sessionType: 'workstream', childCount: 4, updatedAt: 10 }),
  row('child-1', 'stream', { updatedAt: 9 }),
  row('child-2', 'stream', { updatedAt: 8 }),
  row('child-3', 'stream', { updatedAt: 7 }),
  row('child-4', 'stream', { updatedAt: 6 }),
  row('tree-1', null, { worktreeId: 'wt', updatedAt: 5 }),
  row('tree-2', null, { worktreeId: 'wt', updatedAt: 4 }),
  row('tree-3', null, { worktreeId: 'wt', updatedAt: 3 }),
];

const click = (id: string, init?: MouseEventInit) =>
  act(async () => { fireEvent.click(item(id), init); });
const item = (id: string) => screen.getByText(id).closest('.session-list-item')!;
const selectedIds = () =>
  rows.map((r) => r.id).filter((id) => screen.queryByText(id)?.closest('.session-list-item')?.classList.contains('selected'));

beforeEach(() => {
  window.electronAPI = {
    invoke: vi.fn().mockResolvedValue({ success: true }),
    on: vi.fn().mockReturnValue(() => {}),
    send: vi.fn(),
  } as any;
  initWorkstreamState('/project');
  store.set(activeWorkspacePathAtom, '/project');
  store.set(sessionListWorkspaceAtom, '/project');
  store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
  store.set(activeSessionIdAtom, 'child-1');
});

afterEach(() => cleanup());

async function renderHistory() {
  const view = render(<Provider store={store}><SessionHistory /></Provider>);
  await act(async () => { await Promise.resolve(); });
  return view;
}

describe('session multi-selection in a nested tree', () => {
  it('highlights every Cmd/Ctrl-toggled session and drops one that is toggled off', async () => {
    await renderHistory();
    await click('child-2', { metaKey: true });
    await click('child-3', { ctrlKey: true });
    expect(screen.getByText('3 selected')).toBeTruthy();
    expect(selectedIds()).toEqual(['child-1', 'child-2', 'child-3']);

    await click('child-2', { metaKey: true });
    expect(selectedIds()).toEqual(['child-1', 'child-3']);
  });

  it('highlights the whole Shift range and clears it on a plain click', async () => {
    await renderHistory();
    await click('child-2', { shiftKey: true });
    await click('child-4', { shiftKey: true });
    expect(selectedIds()).toEqual(['child-2', 'child-3', 'child-4']);

    await click('child-3');
    expect(selectedIds()).toEqual([]);
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it('highlights toggled and ranged sessions inside a worktree group', async () => {
    store.set(activeSessionIdAtom, 'tree-1');
    await renderHistory();
    await click('tree-3', { metaKey: true });
    expect(selectedIds()).toEqual(['tree-1', 'tree-3']);

    await click('tree-1');
    await click('tree-3', { shiftKey: true });
    expect(selectedIds()).toEqual(['tree-1', 'tree-2', 'tree-3']);
  });
});
