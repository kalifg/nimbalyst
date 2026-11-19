// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider as JotaiProvider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import type { PullRequestRow } from '../../../services/RendererPullRequestService';
import {
  initPrModeLayout,
  prListAtom,
  prRemoteAtom,
  setPrModeLayoutAtom,
} from '../../../store/atoms/pullRequests';
import { windowModeAtom } from '../../../store/atoms/windowMode';
import { sessionStoreAtom } from '../../../store/atoms/sessions';
import { PullRequestMode } from '../PullRequestMode';
import { PromptTemplateSourceNote } from '../../UnifiedAI/PromptTemplateSourceNote';
import { buildDefaultReviewDraft, buildPrReviewPromptValues } from '../prFormat';
import { resolvePromptTemplate } from '../../../../main/services/promptTemplates/PromptTemplateService';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';

const mocks = vi.hoisted(() => ({
  realContext: false,
  createSession: vi.fn(),
  loadSession: vi.fn(),
  createChatSession: vi.fn(),
  startPolling: vi.fn(),
  stopPolling: vi.fn(),
  setFocus: vi.fn(),
  pollNow: vi.fn(),
  getOrCreateOverlay: vi.fn(),
  findReviewSessions: vi.fn(),
  emptyTrackerContext: { items: [], primary: null, sessions: [] as Array<{ id: string }> },
  trackerContextByPr: new Map<
    number,
    { items: unknown[]; primary: unknown; sessions: Array<{ id: string }> }
  >(),
  globalPrompt: null as { mode: 'replace' | 'prepend' | 'append'; text: string } | null,
}));

vi.mock('@nimbalyst/runtime', () => ({
  MaterialSymbol: ({ icon }: { icon: string }) => <span>{icon}</span>,
}));

vi.mock('../../../../main/utils/store', () => ({
  getGlobalPromptTemplate: () => mocks.globalPrompt,
  getProjectPromptTemplate: () => null,
  setGlobalPromptTemplate: vi.fn(),
  saveProjectPromptTemplate: vi.fn(),
}));

vi.mock('../../../../main/utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));

vi.mock('../../../store/actions/sessionHistoryActions', () => ({
  dispatchCreateNewSession: mocks.createSession,
  dispatchOpenWorktreeSession: vi.fn(),
}));

vi.mock('../../../services/RendererPullRequestService', () => ({
  getPullRequestService: () => ({
    startPolling: mocks.startPolling,
    stopPolling: mocks.stopPolling,
    setFocus: mocks.setFocus,
    pollNow: mocks.pollNow,
    getOrCreateOverlay: mocks.getOrCreateOverlay,
    findReviewSessions: mocks.findReviewSessions,
  }),
}));

vi.mock('../usePrTrackerContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../usePrTrackerContext')>();
  return {
    usePrTrackerReferences: () => mocks.realContext ? new Map() : new Map([[1408, [{ id: 'tracker-1' }]]]),
    usePrTrackerContext: (_workspacePath: string, _remote: string | null, prNumber: number) =>
      mocks.realContext ? actual.usePrTrackerContext(_workspacePath, _remote, prNumber) :
        mocks.trackerContextByPr.get(prNumber) ?? mocks.emptyTrackerContext,
  };
});

vi.mock('../../ChatSidebar', async () => {
  const ReactModule = await import('react');
  return {
    ChatSidebar: ReactModule.forwardRef(function MockChatSidebar(
      props: { isCollapsed?: boolean; onSessionIdChange?: (id: string) => void },
      ref: React.ForwardedRef<unknown>,
    ) {
      ReactModule.useImperativeHandle(ref, () => ({
        focusInput: vi.fn(),
        insertPrompt: vi.fn(),
        loadSession: (id: string) => {
          mocks.loadSession(id);
          props.onSessionIdChange?.(id);
        },
        createNewSession: mocks.createChatSession,
      }));
      return (
        <div
          data-testid="mock-chat-sidebar"
          data-collapsed={String(props.isCollapsed)}
        />
      );
    }),
  };
});

vi.mock('../../AgenticCoding/ResizablePanel', () => ({
  ResizablePanel: ({
    leftPanel,
    rightPanel,
  }: {
    leftPanel: React.ReactNode;
    rightPanel: React.ReactNode;
  }) => (
    <div>
      {leftPanel}
      {rightPanel}
    </div>
  ),
}));

vi.mock('../GhOnboardingBanner', () => ({ GhOnboardingBanner: () => null }));
vi.mock('../PullRequestSidebar', () => ({ PullRequestSidebar: () => null }));
vi.mock('../PullRequestListView', () => ({ PullRequestListView: () => null }));
vi.mock('../PullRequestDetail', () => ({
  PullRequestDetail: ({
    onStartReviewSession,
    onOpenSession,
  }: {
    onStartReviewSession: () => void;
    onOpenSession?: (sessionId: string) => void;
  }) => (
    <>
      <button data-testid="start-review" onClick={onStartReviewSession}>
        Review
      </button>
      <button data-testid="open-linked-session" onClick={() => onOpenSession?.('session-linked')}>
        Open linked
      </button>
    </>
  ),
}));

const pr: PullRequestRow = {
  id: 'pr-1408',
  workspaceId: '/workspace',
  remote: 'nimbalyst/nimbalyst',
  number: 1408,
  title: 'Add PR chat context',
  body: null,
  state: 'open',
  isDraft: false,
  authorLogin: 'octocat',
  authorAvatarUrl: null,
  headRef: 'feature/pr-chat',
  headSha: 'abc123',
  baseRef: 'main',
  mergeable: 'mergeable',
  commentsCount: 3,
  reviewCommentsCount: 2,
  additions: 42,
  deletions: 7,
  changedFiles: 5,
  ciStatus: 'success',
  reviewers: [],
  labels: [],
  raw: { html_url: 'https://github.com/nimbalyst/nimbalyst/pull/1408' },
  etag: null,
  createdAt: 1,
  updatedAt: 2,
  fetchedAt: 3,
};

const otherPr: PullRequestRow = { ...pr, id: 'pr-1409', number: 1409, title: 'Another PR' };

describe('PullRequestMode review session action', () => {
  const invoke = vi.fn();

  beforeEach(async () => {
    mocks.realContext = false;
    mocks.trackerContextByPr.clear();
    mocks.createSession.mockReset().mockResolvedValue('session-review');
    mocks.loadSession.mockReset();
    mocks.createChatSession.mockReset();
    mocks.startPolling.mockReset().mockResolvedValue(undefined);
    mocks.stopPolling.mockReset().mockResolvedValue(undefined);
    mocks.setFocus.mockReset();
    mocks.pollNow.mockReset().mockResolvedValue(undefined);
    mocks.findReviewSessions.mockReset().mockResolvedValue([]);
    mocks.getOrCreateOverlay.mockReset().mockResolvedValue({
      id: 'overlay-1408',
      prUrl: 'https://github.com/nimbalyst/nimbalyst/pull/1408',
      created: true,
    });
    invoke.mockReset().mockImplementation(async (channel: string) => {
      if (channel === 'workspace:get-state') {
        return {
          prModeLayout: {
            selectedItemId: 'pr-1408',
            chatCollapsed: true,
          },
        };
      }
      return { success: true };
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { invoke },
    });

    await initPrModeLayout('/workspace');
    store.set(prRemoteAtom, {
      workspacePath: '/workspace',
      remote: 'nimbalyst/nimbalyst',
      host: 'github.com',
    });
    store.set(prListAtom, [pr]);
    store.set(windowModeAtom, 'pr-review');
  });

  afterEach(() => {
    cleanup();
    store.set(prRemoteAtom, null);
    store.set(prListAtom, []);
  });

  it('starts scheduled polling without duplicating the visible list’s initial fetch', async () => {
    render(
      <JotaiProvider store={store}>
        <PullRequestMode workspacePath="/workspace" workspaceName="workspace" isActive />
      </JotaiProvider>,
    );
    await act(async () => {});
    expect(mocks.startPolling).toHaveBeenCalledWith('/workspace', '/workspace', 'nimbalyst/nimbalyst');
    expect(mocks.setFocus).toHaveBeenCalledWith('/workspace', true);
    expect(mocks.pollNow).not.toHaveBeenCalled();
  });

  it('creates and links a review session, opens it in the pane, and stays in PR mode', async () => {
    render(
      <JotaiProvider store={store}>
        <PullRequestMode
          workspacePath="/workspace"
          workspaceName="workspace"
          isActive
        />
      </JotaiProvider>,
    );

    fireEvent.click(screen.getByTestId('start-review'));

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledOnce();
      const [{ initialDraft, launchSource, metadata, selectSession }] = mocks.createSession.mock.calls[0];
      expect(launchSource).toBe('pull_request_panel');
      expect(selectSession).toBe(false);
      expect(metadata).toMatchObject({ linkedPullRequests: [{ remote: 'nimbalyst/nimbalyst', number: 1408 }] });
      // #1556: the dispatched draft must be a prompt the agent can act on in a
      // shipped build, not a slash command that only exists in this repo.
      expect(initialDraft).toContain('https://github.com/nimbalyst/nimbalyst/pull/1408');
      expect(initialDraft.trimStart().startsWith('/')).toBe(false);
      expect(invoke).toHaveBeenCalledWith('tracker:link-session', {
        trackerId: 'tracker-1',
        sessionId: 'session-review',
      });
      expect(mocks.loadSession).toHaveBeenCalledWith('session-review');
    });
    // NIM-7657: the session is also linked to the PR's overlay, so the pane
    // finds it again even when no triage item references the PR.
    expect(mocks.getOrCreateOverlay).toHaveBeenCalledWith('/workspace', expect.objectContaining({
      prUrl: 'https://github.com/nimbalyst/nimbalyst/pull/1408',
      title: 'Add PR chat context',
    }));
    expect(invoke).toHaveBeenCalledWith('tracker:link-session', {
      trackerId: 'overlay-1408',
      sessionId: 'session-review',
    });
    expect(store.get(windowModeAtom)).toBe('pr-review');
    expect(
      screen.getByTestId('mock-chat-sidebar').getAttribute('data-collapsed'),
    ).toBe('false');
  });

  it('links a review session started before overlays existed when the PR shows none (NIM-7657)', async () => {
    mocks.findReviewSessions.mockResolvedValue(['session-old']);
    render(
      <JotaiProvider store={store}>
        <PullRequestMode workspacePath="/workspace" workspaceName="workspace" isActive />
      </JotaiProvider>,
    );

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('tracker:link-session', {
        trackerId: 'overlay-1408',
        sessionId: 'session-old',
      });
    });
    expect(mocks.findReviewSessions).toHaveBeenCalledOnce();
    expect(mocks.findReviewSessions).toHaveBeenCalledWith('/workspace', 'nimbalyst/nimbalyst', 1408);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('starts the review with the configured prompt and shows where it came from', async () => {
    const workspacePath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-prompt-')));
    try {
      fs.mkdirSync(path.join(workspacePath, '.nimbalyst', 'prompts'), { recursive: true });
      fs.writeFileSync(
        path.join(workspacePath, '.nimbalyst', 'prompts', 'pr-review.md'),
        '---\nmode: prepend\n---\nTeam review of {{url}} ({{headBranch}} -> {{baseBranch}} at {{headSha}}) by {{author}}: {{title}}\n',
      );
      mocks.globalPrompt = { mode: 'append', text: 'Publish the summary to GNS.' };
      invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
        if (channel === 'prompt-templates:resolve') {
          const [id, ws, values] = args as ['pr-review', string, Record<string, string>];
          return { success: true, data: await resolvePromptTemplate(id, ws, values) };
        }
        if (channel === 'workspace:get-state') {
          return { prModeLayout: { selectedItemId: 'pr-1408', chatCollapsed: true } };
        }
        return { success: true };
      });
      await initPrModeLayout(workspacePath);
      store.set(prRemoteAtom, { workspacePath, remote: 'nimbalyst/nimbalyst', host: 'github.com' });

      render(
        <JotaiProvider store={store}>
          <PullRequestMode workspacePath={workspacePath} workspaceName="workspace" isActive />
        </JotaiProvider>,
      );
      fireEvent.click(screen.getByTestId('start-review'));

      await waitFor(() => expect(mocks.createSession).toHaveBeenCalledOnce());
      const [{ initialDraft, metadata }] = mocks.createSession.mock.calls[0];
      expect(metadata).toMatchObject({ linkedPullRequests: [{ remote: 'nimbalyst/nimbalyst', number: 1408 }] });
      const builtin = buildDefaultReviewDraft(buildPrReviewPromptValues('nimbalyst/nimbalyst', pr));
      expect(initialDraft).toBe(
        'Team review of https://github.com/nimbalyst/nimbalyst/pull/1408 (feature/pr-chat -> main at abc123) by octocat: Add PR chat context' +
          `\n\n${builtin}\n\nPublish the summary to GNS.`,
      );

      store.set(sessionStoreAtom('session-review'), { id: 'session-review', metadata } as unknown as SessionData);
      render(
        <JotaiProvider store={store}>
          <PromptTemplateSourceNote sessionId="session-review" />
        </JotaiProvider>,
      );
      expect(screen.getByTestId('prompt-template-source-note').textContent).toContain(
        'Review prompt: project (shared) + global + built-in',
      );
    } finally {
      mocks.globalPrompt = null;
      store.set(sessionStoreAtom('session-review'), null);
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it('keeps a review session linked when leaving and returning to a PR without tracker items', async () => {
    const { createNewSessionActionAtom } = await vi.importActual<typeof import('../../../store/actions/sessionHistoryActions')>('../../../store/actions/sessionHistoryActions');
    const { activeWorkspacePathAtom } = await import('../../../store/atoms/openProjects');
    const { sessionRegistryAtom } = await import('../../../store/atoms/sessions');
    mocks.realContext = true;
    store.set(activeWorkspacePathAtom, '/workspace');
    store.set(sessionRegistryAtom, new Map());
    store.set(prListAtom, [pr, otherPr]);
    invoke.mockImplementation(async (channel: string, payload: any) => {
      if (channel === 'sessions:create') return { success: true, id: payload.session.id };
      if (channel === 'worktree:list') return [];
      if (channel === 'prompt-templates:resolve') {
        return { success: true, data: await resolvePromptTemplate('pr-review', '/workspace', buildPrReviewPromptValues('nimbalyst/nimbalyst', pr)) };
      }
      if (channel === 'workspace:get-state') return { prModeLayout: { selectedItemId: pr.id, chatCollapsed: true } };
      return { success: true };
    });
    mocks.createSession.mockImplementation(options => store.set(createNewSessionActionAtom, options));
    render(<JotaiProvider store={store}>
      <PullRequestMode workspacePath="/workspace" workspaceName="workspace" isActive />
    </JotaiProvider>);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('start-review'));
    await waitFor(() => expect(mocks.loadSession).toHaveBeenCalled());
    const id = mocks.loadSession.mock.calls.at(-1)![0];
    expect(store.get(sessionRegistryAtom).get(id)?.linkedPullRequests).toEqual([
      { remote: 'nimbalyst/nimbalyst', number: 1408 },
    ]);
    expect(invoke).toHaveBeenCalledWith('sessions:create', expect.objectContaining({
      session: expect.objectContaining({ metadata: expect.objectContaining({ linkedPullRequests: [{ remote: 'nimbalyst/nimbalyst', number: 1408 }] }) }),
    }));
    await act(async () => { store.set(setPrModeLayoutAtom, { selectedItemId: otherPr.id }); });
    mocks.loadSession.mockClear();
    await act(async () => { store.set(setPrModeLayoutAtom, { selectedItemId: pr.id }); });
    await waitFor(() => expect(mocks.loadSession).toHaveBeenCalledWith(id));
  });

  it('opens an already-linked session in the chat pane without leaving PR mode', async () => {
    render(
      <JotaiProvider store={store}>
        <PullRequestMode
          workspacePath="/workspace"
          workspaceName="workspace"
          isActive
        />
      </JotaiProvider>,
    );
    // Let mount effects (layout hydration, poll start) settle first — they
    // would otherwise land after the click and clobber the uncollapse.
    await act(async () => {});

    fireEvent.click(screen.getByTestId('open-linked-session'));

    await waitFor(() => {
      expect(mocks.loadSession).toHaveBeenCalledWith('session-linked');
    });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(store.get(windowModeAtom)).toBe('pr-review');
    expect(
      screen.getByTestId('mock-chat-sidebar').getAttribute('data-collapsed'),
    ).toBe('false');
  });
});

describe('PullRequestMode session follows PR selection', () => {
  const invoke = vi.fn();

  beforeEach(async () => {
    mocks.realContext = false;
    mocks.trackerContextByPr.clear();
    mocks.loadSession.mockReset();
    mocks.createSession.mockReset().mockResolvedValue('session-review');
    mocks.createChatSession.mockReset();
    mocks.startPolling.mockReset().mockResolvedValue(undefined);
    mocks.stopPolling.mockReset().mockResolvedValue(undefined);
    mocks.setFocus.mockReset();
    mocks.pollNow.mockReset().mockResolvedValue(undefined);
    invoke.mockReset().mockImplementation(async (channel: string) => {
      if (channel === 'workspace:get-state') {
        return { prModeLayout: { selectedItemId: 'pr-1408', chatCollapsed: false } };
      }
      return { success: true };
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { invoke },
    });

    await initPrModeLayout('/workspace');
    store.set(prRemoteAtom, {
      workspacePath: '/workspace',
      remote: 'nimbalyst/nimbalyst',
      host: 'github.com',
    });
    store.set(prListAtom, [pr, otherPr]);
    store.set(windowModeAtom, 'pr-review');
  });

  afterEach(() => {
    cleanup();
    store.set(prRemoteAtom, null);
    store.set(prListAtom, []);
  });

  function renderMode() {
    return render(
      <JotaiProvider store={store}>
        <PullRequestMode workspacePath="/workspace" workspaceName="workspace" isActive />
      </JotaiProvider>,
    );
  }

  it('loads the selected PR’s most recent linked session into the chat pane', async () => {
    mocks.trackerContextByPr.set(1408, {
      items: [],
      primary: null,
      sessions: [{ id: 'session-1408-newest' }, { id: 'session-1408-older' }],
    });

    renderMode();

    await waitFor(() => {
      expect(mocks.loadSession).toHaveBeenCalledWith('session-1408-newest');
    });
  });

  it('does not load a session when the selected PR has no linked session', async () => {
    renderMode();
    await act(async () => {});

    expect(mocks.loadSession).not.toHaveBeenCalled();
  });

  it('follows the selection to another PR’s session', async () => {
    mocks.trackerContextByPr.set(1408, {
      items: [],
      primary: null,
      sessions: [{ id: 'session-1408' }],
    });
    mocks.trackerContextByPr.set(1409, {
      items: [],
      primary: null,
      sessions: [{ id: 'session-1409' }],
    });

    renderMode();
    await waitFor(() => {
      expect(mocks.loadSession).toHaveBeenCalledWith('session-1408');
    });

    await act(async () => {
      store.set(setPrModeLayoutAtom, { selectedItemId: 'pr-1409' });
    });

    await waitFor(() => {
      expect(mocks.loadSession).toHaveBeenCalledWith('session-1409');
    });
  });
});
