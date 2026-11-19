// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { dbRowToRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import { trackerItemsMapAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import { prRemoteAtom } from '../../../store/atoms/pullRequests';
import { TrackerPanel } from '../TrackerPanel';

vi.mock('../../../store/atoms/sessions', async () => {
  const { atom } = await import('jotai');
  const children = atom([]);
  return {
    sessionRegistryAtom: atom(new Map([['review', { linkedTrackerItemIds: ['imported-pr'] }]])),
    workstreamSessionsAtom: () => children,
  };
});
vi.mock('../../../store/atoms/agentMode', async () => {
  const { atom } = await import('jotai');
  return { trackerPanelCollapsedAtom: atom(false), toggleTrackerPanelCollapsedAtom: atom(null, () => {}) };
});
afterEach(cleanup);

it('opens the imported PR from a session linked to its tracker item', () => {
  const store = createStore();
  store.set(prRemoteAtom, { workspacePath: '/chess-dev', remote: 'ChessCom/chess', host: 'github.com' });
  store.set(trackerItemsMapAtom, new Map([['imported-pr', dbRowToRecord({
    id: 'imported-pr', type: 'task', workspace: '/chess-dev',
    data: {
      title: 'Schema pin review',
      origin: { kind: 'external', external: {
        providerId: 'github-issues', externalId: 'ChessCom/chess#135619',
        url: 'https://github.com/ChessCom/chess/pull/135619',
      } },
    },
  })]]));
  const navigate = vi.fn();
  window.addEventListener('nimbalyst:navigate-pr', navigate);
  try {
    render(<Provider store={store}><TrackerPanel workstreamId="review" /></Provider>);
    fireEvent.click(screen.getByTitle('Open #135619 in the PRs view'));
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.objectContaining({ remote: 'chesscom/chess', prNumber: 135619 }),
    }));
  } finally {
    window.removeEventListener('nimbalyst:navigate-pr', navigate);
  }
});
