// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { TrackerRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import { trackerItemsMapAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import { sessionListMetadata } from '../../../store/atoms/sessionListMetadata';
import { sessionRegistryAtom } from '../../../store/atoms/sessions';
import { prRemoteAtom } from '../../../store/atoms/pullRequests';
import { SessionPullRequestLinks } from '../SessionPullRequestLinks';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('navigates directly to the active session PR and opens foreign PRs on GitHub', () => {
  const store = createStore();
  const session = sessionListMetadata({ id: 'review', createdAt: 1, updatedAt: 2,
    linkedPullRequests: [{ remote: 'Owner/Repo', number: 42 }],
  }, '/workspace');
  const other = sessionListMetadata({ id: 'other', createdAt: 1, updatedAt: 2,
    linkedPullRequests: [{ remote: 'elsewhere/repo', number: 43 }],
  }, '/workspace');
  store.set(sessionRegistryAtom, new Map([[session.id, session], [other.id, other]]));
  store.set(prRemoteAtom, { workspacePath: '/workspace', remote: 'owner/repo', host: 'github.com' });
  const navigate = vi.fn();
  window.addEventListener('nimbalyst:navigate-pr', navigate);
  const openExternal = vi.fn();
  vi.stubGlobal('electronAPI', { openExternal });
  const view = render(<Provider store={store}><SessionPullRequestLinks sessionId="review" /></Provider>);
  try {
    fireEvent.click(screen.getByTestId('session-open-pr'));
    expect(navigate.mock.calls[0][0].detail).toMatchObject({ remote: 'owner/repo', prNumber: 42 });
    view.rerender(<Provider store={store}><SessionPullRequestLinks sessionId="other" /></Provider>);
    fireEvent.click(screen.getByTestId('session-open-pr'));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/elsewhere/repo/pull/43');
    expect(navigate).toHaveBeenCalledTimes(1);
  } finally { window.removeEventListener('nimbalyst:navigate-pr', navigate); }
});

it('also finds manually linked tracker PRs in either link direction and deduplicates direct links', () => {
  const store = createStore();
  const session = sessionListMetadata({ id: 'review', createdAt: 1, updatedAt: 2,
    linkedPullRequests: [{ remote: 'owner/repo', number: 42 }], linkedTrackerItemIds: ['reverse'],
  }, '/workspace');
  store.set(sessionRegistryAtom, new Map([[session.id, session]]));
  const item = (id: string, number: number, linkedSessions?: string[]) => ({
    id, primaryType: 'task', fields: {}, system: {
      linkedSessions, linkedPullRequests: [{ remote: 'owner/repo', number }],
    },
  }) as TrackerRecord;
  store.set(trackerItemsMapAtom, new Map([
    ['forward', item('forward', 42, ['review'])], ['reverse', item('reverse', 43)],
    ['unrelated', item('unrelated', 44)],
  ]));
  const openExternal = vi.fn();
  vi.stubGlobal('electronAPI', { openExternal });
  render(<Provider store={store}><SessionPullRequestLinks sessionId="review" /></Provider>);
  for (const button of screen.getAllByTestId('session-open-pr')) fireEvent.click(button);
  expect(openExternal.mock.calls.map(([url]) => url)).toEqual([
    'https://github.com/owner/repo/pull/42', 'https://github.com/owner/repo/pull/43',
  ]);
});
