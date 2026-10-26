// @vitest-environment node
import { describe, expect, it } from 'vitest';
import * as path from 'path';

import {
  canAccessProjectSessions,
  resolveTargetWorkspaceForSessionTool,
} from '../sessionAccessPolicy';

describe('sessionAccessPolicy (cross-project session access)', () => {
  const chessComRoot = path.resolve('/tmp/ChessCom');
  const chessWeb = path.join(chessComRoot, 'chess-web');
  const chessApi = path.join(chessComRoot, 'services', 'chess-api');
  const unrelatedRepo = path.resolve('/tmp/unrelated-project');

  it('allows a workspace to access its own sessions', () => {
    expect(canAccessProjectSessions(chessWeb, chessWeb)).toBe(true);
    expect(resolveTargetWorkspaceForSessionTool(chessWeb)).toBe(chessWeb);
    expect(resolveTargetWorkspaceForSessionTool(chessWeb, chessWeb)).toBe(chessWeb);
  });

  it('allows every local project to access every other, with no Root Group or allowlist configured', () => {
    expect(canAccessProjectSessions(chessWeb, chessApi)).toBe(true);
    expect(canAccessProjectSessions(chessWeb, unrelatedRepo)).toBe(true);
    expect(canAccessProjectSessions(unrelatedRepo, chessWeb)).toBe(true);
    expect(resolveTargetWorkspaceForSessionTool(chessWeb, unrelatedRepo)).toBe(unrelatedRepo);
  });

  it('normalizes a requested workspace path and falls back to the caller when it is blank', () => {
    expect(resolveTargetWorkspaceForSessionTool(chessWeb, `  ${unrelatedRepo}/  `)).toBe(unrelatedRepo);
    expect(resolveTargetWorkspaceForSessionTool(chessWeb, '   ')).toBe(chessWeb);
    expect(resolveTargetWorkspaceForSessionTool(chessWeb, null)).toBe(chessWeb);
  });

  it('refuses when either side has no workspace', () => {
    expect(canAccessProjectSessions(chessWeb, '')).toBe(false);
    expect(canAccessProjectSessions(null, chessWeb)).toBe(false);
    expect(canAccessProjectSessions(chessWeb, undefined)).toBe(false);
  });
});
