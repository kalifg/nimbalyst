// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDiffPeekSizeForInteractiveWidgetHost, respondToRequestUserInput } from '../interactiveWidgetHostProxy';

function makeHost(
  diffPeekSize: { width: number; height: number } | null,
) {
  return {
    sessionId: 'session-1',
    workspacePath: '/workspace',
    worktreeId: null,
    askUserQuestionSubmit: async () => {},
    askUserQuestionCancel: async () => {},
    requestUserInputSubmit: async () => {},
    requestUserInputCancel: async () => {},
    exitPlanModeApprove: async () => {},
    exitPlanModeStartNewSession: async () => {},
    exitPlanModeDeny: async () => {},
    exitPlanModeCancel: async () => {},
    toolPermissionSubmit: async () => {},
    toolPermissionCancel: async () => {},
    autoCommitEnabled: false,
    setAutoCommitEnabled: () => {},
    gitCommit: async () => ({ success: true }),
    gitCommitCancel: async () => {},
    superLoopBlockedFeedback: async () => ({ success: true }),
    openFile: async () => {},
    trackEvent: () => {},
    diffPeekSize,
  };
}

describe('getDiffPeekSizeForInteractiveWidgetHost', () => {
  it('preserves the unset state so diff peek surfaces can use their default size', () => {
    expect(getDiffPeekSizeForInteractiveWidgetHost(makeHost(null))).toBeNull();
  });

  it('returns a persisted diff peek size when one exists', () => {
    expect(
      getDiffPeekSizeForInteractiveWidgetHost(makeHost({ width: 720, height: 420 })),
    ).toEqual({ width: 720, height: 420 });
  });
});

describe('respondToRequestUserInput', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([false, true])('rejects a refused response (cancelled=%s)', async (cancelled) => {
    const invoke = vi.fn().mockResolvedValue({ success: false, error: 'This form is already closed.' });
    vi.stubGlobal('window', { electronAPI: { invoke } });
    const response = { answers: {}, cancelled };
    await expect(respondToRequestUserInput('session-1', 'prompt-1', response))
      .rejects.toThrow('This form is already closed.');
    expect(invoke).toHaveBeenCalledWith('messages:respond-to-prompt', {
      sessionId: 'session-1', promptId: 'prompt-1', promptType: 'request_user_input_request', response, respondedBy: 'desktop',
    });
  });

  it('accepts a successful response', async () => {
    vi.stubGlobal('window', { electronAPI: { invoke: vi.fn().mockResolvedValue({ success: true }) } });
    await expect(respondToRequestUserInput('session-1', 'prompt-1', { answers: {}, cancelled: false }))
      .resolves.toBeUndefined();
  });
});
