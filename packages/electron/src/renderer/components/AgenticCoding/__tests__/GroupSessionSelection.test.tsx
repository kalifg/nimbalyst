// @vitest-environment jsdom
import React from 'react';
import { Provider } from 'jotai';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));
import { store } from '@nimbalyst/runtime/store';
import { BlitzGroup } from '../BlitzGroup';
import { SuperLoopGroup } from '../SuperLoopGroup';
import { superIterationsAtom } from '../../../store/atoms/superLoop';
import type { SessionMeta } from '../../../store/atoms/sessions';

const session = (id: string, worktreeId: string) =>
  ({ id, title: id, worktreeId, workspaceId: '/project', createdAt: 1, updatedAt: 1 }) as SessionMeta;

beforeEach(() => {
  window.electronAPI = {
    invoke: vi.fn().mockResolvedValue({ success: false }),
    on: vi.fn().mockReturnValue(() => {}),
    send: vi.fn(),
  } as any;
});

afterEach(() => cleanup());

const rowFor = (label: string) => screen.getByLabelText(label);
const selected = (labels: string[]) => labels.filter((label) => rowFor(label).classList.contains('selected'));

describe('selection highlighting in blitz and super-loop groups', () => {
  it('highlights selected blitz sessions, flat and nested, without treating the active one as selected', async () => {
    render(
      <Provider store={store}>
        <BlitzGroup
          blitzId="blitz"
          title="Blitz"
          isExpanded
          isActive
          worktrees={[
            { worktreeId: 'w1', sessions: [session('solo', 'w1')] },
            { worktreeId: 'w2', sessions: [session('nested-a', 'w2'), session('nested-b', 'w2')] },
          ]}
          activeSessionId="nested-a"
          selectedSessionIds={new Set(['solo', 'nested-b'])}
          onSessionSelect={vi.fn()}
          worktreeCache={new Map()}
          collapsedGroups={[]}
          onToggle={vi.fn()}
          onToggleWorktreeGroup={vi.fn()}
        />
      </Provider>
    );
    await act(async () => { await Promise.resolve(); });

    const labels = ['Session: solo', 'Session: nested-a', 'Session: nested-b'];
    expect(selected(labels)).toEqual(['Session: solo', 'Session: nested-b']);
    expect(rowFor('Session: nested-a').getAttribute('aria-current')).toBe('page');
  });

  it('highlights selected super-loop iterations', async () => {
    store.set(superIterationsAtom('loop'), [
      { id: 'i1', iterationNumber: 1, sessionId: 's1', createdAt: 1 },
      { id: 'i2', iterationNumber: 2, sessionId: 's2', createdAt: 2 },
      { id: 'i3', iterationNumber: 3, sessionId: 's3', createdAt: 3 },
    ] as any);
    render(
      <Provider store={store}>
        <SuperLoopGroup
          loopId="loop"
          loop={{ id: 'loop', title: 'Loop', taskDescription: 'task', status: 'completed', currentIteration: 3 } as any}
          isExpanded
          isActive
          onToggle={vi.fn()}
          activeSessionId="s1"
          selectedSessionIds={new Set(['s1', 's3'])}
          onSessionSelect={vi.fn()}
        />
      </Provider>
    );
    await act(async () => { await Promise.resolve(); });

    expect(selected(['Iteration 1', 'Iteration 2', 'Iteration 3'])).toEqual(['Iteration 1', 'Iteration 3']);
  });
});
