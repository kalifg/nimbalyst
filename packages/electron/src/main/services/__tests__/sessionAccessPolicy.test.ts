// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';

const state = vi.hoisted(() => ({
  rootGroups: [] as Array<{
    path: string;
    allowFilesystemAccess: boolean;
    allowGitCommits: boolean;
    allowCrossProjectSessions: boolean;
    inheritTrust?: boolean;
  }>,
  defaultMode: 'root-groups-and-allowlist' as 'isolated' | 'root-groups-and-allowlist' | 'all-projects',
  projectAccess: new Map<
    string,
    {
      mode: 'inherit' | 'isolated' | 'selected' | 'all';
      allowedWorkspacePaths?: string[];
      allowedRootPaths?: string[];
    }
  >(),
}));

vi.mock('../../utils/store', () => ({
  getWorkspaceRootGroups: () => state.rootGroups,
  getDefaultCrossProjectSessionMode: () => state.defaultMode,
  getProjectCrossProjectSessionAccess: (ws: string) =>
    state.projectAccess.get(ws) ?? { mode: 'inherit', allowedWorkspacePaths: [], allowedRootPaths: [] },
}));

import {
  canAccessProjectSessions,
  resolveTargetWorkspaceForSessionTool,
} from '../sessionAccessPolicy';

describe('sessionAccessPolicy (cross-project session access)', () => {
  const chessComRoot = path.resolve('/tmp/ChessCom');
  const chessWeb = path.join(chessComRoot, 'chess-web');
  const chessApi = path.join(chessComRoot, 'services', 'chess-api');
  const unrelatedRepo = path.resolve('/tmp/unrelated-project');

  beforeEach(() => {
    state.rootGroups = [];
    state.defaultMode = 'root-groups-and-allowlist';
    state.projectAccess.clear();
  });

  it('always allows a workspace to access its own sessions', () => {
    expect(canAccessProjectSessions(chessWeb, chessWeb)).toBe(true);
    expect(resolveTargetWorkspaceForSessionTool(chessWeb)).toBe(chessWeb);
    expect(resolveTargetWorkspaceForSessionTool(chessWeb, chessWeb)).toBe(chessWeb);
  });

  it('denies cross-project session access by default when no Root Group or allowlist matches', () => {
    expect(canAccessProjectSessions(chessWeb, chessApi)).toBe(false);
    expect(() => resolveTargetWorkspaceForSessionTool(chessWeb, chessApi)).toThrow(
      /Cross-project session access denied/,
    );
  });

  it('allows all projects under a shared Workspace Root Group (e.g. ~/src/ChessCom) to access each other by default', () => {
    state.rootGroups = [
      {
        path: chessComRoot,
        allowFilesystemAccess: true,
        allowGitCommits: true,
        allowCrossProjectSessions: true,
      },
    ];

    expect(canAccessProjectSessions(chessWeb, chessApi)).toBe(true);
    expect(canAccessProjectSessions(chessApi, chessWeb)).toBe(true);
    expect(resolveTargetWorkspaceForSessionTool(chessWeb, chessApi)).toBe(chessApi);
    // Unrelated repo outside ChessCom stays blocked
    expect(canAccessProjectSessions(chessWeb, unrelatedRepo)).toBe(false);
  });

  it('respects explicit per-project allowedWorkspacePaths and allowedRootPaths', () => {
    state.projectAccess.set(chessWeb, {
      mode: 'selected',
      allowedWorkspacePaths: [unrelatedRepo],
      allowedRootPaths: [chessComRoot],
    });

    expect(canAccessProjectSessions(chessWeb, unrelatedRepo)).toBe(true);
    expect(canAccessProjectSessions(chessWeb, chessApi)).toBe(true);
    // Access is directional unless chessApi also grants access or shares a Root Group
    expect(canAccessProjectSessions(unrelatedRepo, chessWeb)).toBe(false);
  });

  it('enforces per-project isolated mode even when inside a Workspace Root Group', () => {
    state.rootGroups = [
      {
        path: chessComRoot,
        allowFilesystemAccess: true,
        allowGitCommits: true,
        allowCrossProjectSessions: true,
      },
    ];
    state.projectAccess.set(chessWeb, { mode: 'isolated' });

    expect(canAccessProjectSessions(chessWeb, chessApi)).toBe(false);
  });

  it('allows unrestricted local project access when project mode is "all" or global default is "all-projects"', () => {
    state.projectAccess.set(chessWeb, { mode: 'all' });
    expect(canAccessProjectSessions(chessWeb, unrelatedRepo)).toBe(true);

    state.projectAccess.clear();
    state.defaultMode = 'all-projects';
    expect(canAccessProjectSessions(chessWeb, unrelatedRepo)).toBe(true);
  });
});
