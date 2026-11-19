// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { INTERACTIVE_PROMPT_RELEASE_REASON } from '@nimbalyst/runtime/ai/server/interactivePromptTools';

type Row = { sessionId: string; content: string; [key: string]: unknown };
const seams = vi.hoisted(() => ({
  rows: [] as Row[],
  handlers: new Map<string, (...args: any[]) => any>(),
  pending: vi.fn(async (..._args: unknown[]) => {}),
  send: vi.fn(),
  windows: () => [] as unknown[],
  resume: vi.fn(async (..._args: unknown[]) => {}),
  activity: vi.fn(async (..._args: unknown[]) => {}),
}));
vi.mock('electron', async () => ({
  app: (await import('../../../../test-stubs/privateUserData')).testApp,
  ipcMain: new EventEmitter(),
  BrowserWindow: { getAllWindows: () => seams.windows() },
}));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (name: string, fn: any) => seams.handlers.set(name, fn) }));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({ AgentMessagesRepository: {
  create: async (row: Row) => { seams.rows.push(row); return row; },
  listTail: async (sessionId: string) => seams.rows.filter(row => row.sessionId === sessionId),
  list: async (sessionId: string) => seams.rows.filter(row => row.sessionId === sessionId),
} }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: {
  get: async (id: string) => ({ id, provider: 'cursor-agent', workspacePath: '/workspace' }),
} }));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({ TranscriptMigrationRepository: { hasService: () => false } }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => ({ updateActivity: seams.activity, isSessionActive: () => false }) }));
vi.mock('@nimbalyst/runtime/ai/server', () => ({ ProviderFactory: { getProvider: () => undefined }, isAskUserQuestionProvider: () => false }));
vi.mock('../../services/SyncManager', () => ({ getSyncProvider: () => undefined }));
vi.mock('../../services/ai/pendingPromptPersistence', () => ({ setSessionPendingPrompt: seams.pending }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: { query: async (sql: string, values: any[]) => {
  if (sql.startsWith('INSERT INTO ai_agent_messages')) {
    seams.rows.push({ sessionId: values[0], source: values[1], direction: values[2], content: values[3], createdAt: values[4] });
    return { rows: [] };
  }
  if (sql.includes("content LIKE '%nimbalyst_tool_result%'")) {
    return { rows: seams.rows.filter(row => row.sessionId === values[0] && row.content.includes('nimbalyst_tool_result')) };
  }
  throw new Error(`Unexpected fixture query: ${sql}`);
} } }));
vi.mock('../../services/NotificationService', () => ({ notificationService: { showBlockedNotification: vi.fn() } }));
vi.mock('../../services/ClaudeSettingsManager', () => ({ ClaudeSettingsManager: {} }));
vi.mock('../../services/PermissionService', () => ({ getPermissionService: vi.fn() }));
vi.mock('../../services/SessionCommitService', () => ({ SessionCommitService: {} }));
vi.mock('../../services/RepositoryManager', () => ({ getQueuedPromptsStore: vi.fn() }));
vi.mock('../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));
vi.mock('../../window/WindowManager', () => ({}));
vi.mock('../mcpWorkspaceResolver', () => ({ findWindowIdForWorkspacePath: vi.fn() }));
vi.mock('../tools/codexToolCallResolver', () => ({
  resolveToolUseIdFromMcpRequest: async (request: any) => request.params._meta.toolUseId,
  resolveRequestUserInputPromptTargets: (promptId: string) => ({ promptId, waiterPromptIds: [promptId] }),
}));
vi.mock('../tools/interactivePromptTranscript', () => ({
  isClaudeCliSession: async () => false,
  persistInteractivePromptToolUse: vi.fn(),
  persistInteractivePromptToolResult: async (args: any) => {
    seams.rows.push({ sessionId: args.sessionId, content: JSON.stringify({
      type: 'nimbalyst_tool_result', tool_use_id: args.toolUseId,
      result: JSON.stringify(args.result), is_error: args.isError ?? false,
    }) });
  },
}));

import { ipcMain } from 'electron';
import { handleAskUserQuestion, handleRequestUserInput } from '../tools/interactiveToolHandlers';
import { registerSessionPromptResponseHandler } from '../../ipc/sessionPromptResponseHandler';
import { configureRequestUserInputResume } from '../../services/ai/requestUserInputOrphanedAnswer';
import { isInteractivePromptClosed } from '../../services/ai/questionTerminalResultLookup';
import { clearTerminalizedAskUserQuestions } from '../../services/ai/askUserQuestionFallbackResolution';
import { clearReleasedInteractivePrompt, countLiveInteractivePrompts, hasLiveInteractivePrompt, hasReleasedInteractivePrompt } from '../tools/interactivePromptLiveness';
import { countPendingInteractiveWaiters, getRequestUserInputResponseChannel, getRequestUserInputFallbackResponseChannel } from '../tools/interactivePromptFallback';
import { clearStalePendingPromptOnTerminal, selectStalePendingPromptSessions } from '../../services/ai/pendingPromptTerminalClear';
import { registerInteractivePromptHandlers } from '../../services/ai/ipc/registerInteractivePromptHandlers';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const sessionId = 'cursor-late-form-answer';
const promptId = 'toolu_cursor_form';
const fields = [{ type: 'editText', id: 'details', label: 'Details', initialText: 'Draft' }];

beforeEach(() => {
  vi.clearAllMocks();
  seams.rows.length = 0;
  seams.windows = () => [{ isDestroyed: () => false, webContents: { send: seams.send } }];
  seams.handlers.clear();
  clearTerminalizedAskUserQuestions(sessionId);
  clearReleasedInteractivePrompt(sessionId);
  seams.pending.mockImplementation(async (...args: unknown[]) => {
    if (args[1] === false) clearReleasedInteractivePrompt(args[0] as string);
  });
  configureRequestUserInputResume(seams.resume);
  registerSessionPromptResponseHandler();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  ipcMain.removeAllListeners();
  clearReleasedInteractivePrompt(sessionId);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function expectDetached(expectedTransportTimers = 0) {
  expect(countLiveInteractivePrompts(sessionId)).toBe(0);
  expect(countPendingInteractiveWaiters(sessionId)).toBe(0);
  expect(ipcMain.listenerCount(getRequestUserInputResponseChannel(sessionId, promptId))).toBe(0);
  expect(ipcMain.listenerCount(getRequestUserInputFallbackResponseChannel(sessionId))).toBe(0);
  expect(vi.getTimerCount()).toBe(expectedTransportTimers);
}

describe('Cursor released form delivery', () => {
  it('keeps a released form pending, then persists its late answer and resumes the session', async () => {
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId });
    const server = new Server({ name: 'cursor-release-fixture', version: '1' }, { capabilities: { tools: {} } });
    let settlements = 0;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let cancelReason: unknown;
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      extra.signal.addEventListener('abort', () => { cancelReason = extra.signal.reason; }, { once: true });
      const result = await handleRequestUserInput(request.params.arguments, sessionId, undefined, request, extra);
      settlements++;
      return result;
    });
    const req = (body: unknown) => new Request('http://localhost/mcp', {
      method: 'POST', headers: {
        accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-03-26',
      }, body: JSON.stringify(body),
    });
    try {
      await server.connect(transport);
      await (await transport.handleRequest(req({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cursor-fixture', version: '1' },
      } }))).text();
      const response = await transport.handleRequest(req({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'PromptForUserInput', _meta: { progressToken: 17, toolUseId: promptId }, arguments: { fields },
      } }));
      reader = response.body!.getReader();
      await tick();
      expect(countLiveInteractivePrompts(sessionId)).toBe(1);
      expect(seams.pending).toHaveBeenCalledWith(sessionId, true, 'decision');
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      const cancellation = await transport.handleRequest(req({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {
        requestId: 2, reason: INTERACTIVE_PROMPT_RELEASE_REASON,
      } }));
      expect(cancellation.status).toBe(202);
      await tick();
      expect(cancelReason).toBe(INTERACTIVE_PROMPT_RELEASE_REASON);
      expect(settlements).toBe(1);
      // The SDK's open SSE stream owns one independent keepalive interval.
      expectDetached(1);
      expect(seams.pending).not.toHaveBeenCalledWith(sessionId, false);
      expect(seams.send).not.toHaveBeenCalledWith('ai:requestUserInputResolved', expect.anything());
      expect(seams.rows).toEqual([]);
      expect(await isInteractivePromptClosed(sessionId, promptId)).toBe(false);
      expect(hasReleasedInteractivePrompt(sessionId)).toBe(true);
      const clearPendingPrompt = vi.fn();
      for (const type of ['session:completed', 'session:error', 'session:interrupted']) {
        expect(await clearStalePendingPromptOnTerminal({ type, sessionId }, {
          readHasPendingPrompt: async () => true,
          clearPendingPrompt,
        })).toBe(false);
      }
      expect(clearPendingPrompt).not.toHaveBeenCalled();
      expect(selectStalePendingPromptSessions({
        sessionIds: [sessionId, 'untracked-with-no-form'],
        hasLiveInteractivePrompt,
        isSessionTracked: () => false,
      })).toEqual(['untracked-with-no-form']);

      vi.advanceTimersByTime(17 * 60 * 1000);
      const answers = { details: 'Keep the form answerable after release' };
      const event = { sender: { send: vi.fn() } };
      const result = await seams.handlers.get('messages:respond-to-prompt')!(event, {
        sessionId, promptId, promptType: 'request_user_input_request', response: { answers }, respondedBy: 'desktop',
      });
      expect(result).toMatchObject({ success: true });
      await tick();
      const persisted = seams.rows.map(row => JSON.parse(row.content));
      expect(persisted).toEqual([
        expect.objectContaining({ type: 'request_user_input_response', promptId, answers, cancelled: false, respondedBy: 'desktop' }),
        expect.objectContaining({ type: 'nimbalyst_tool_result', tool_use_id: promptId, is_error: false }),
      ]);
      expect(JSON.parse(persisted[1].result)).toMatchObject({ answers, cancelled: false, respondedBy: 'desktop' });
      expect(seams.resume).toHaveBeenCalledExactlyOnceWith({
        event, sessionId, workspacePath: '/workspace',
        message: expect.stringContaining(JSON.stringify({ answers }, null, 2)),
      });
      clearTerminalizedAskUserQuestions(sessionId);
      expect(await isInteractivePromptClosed(sessionId, promptId)).toBe(true);
      expect(event.sender.send).toHaveBeenCalledWith('ai:requestUserInputResolved', { sessionId, promptId });
      expect(seams.pending).toHaveBeenCalledWith(sessionId, false);
      expect(hasReleasedInteractivePrompt(sessionId)).toBe(false);
      expectDetached(1);
    } finally {
      await reader?.cancel();
      await server.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up an already-released signal without creating an abandoned form result or poll timer', async () => {
    const controller = new AbortController();
    controller.abort(INTERACTIVE_PROMPT_RELEASE_REASON);
    await handleRequestUserInput({ fields }, sessionId, undefined, {
      params: { _meta: { toolUseId: promptId, progressToken: 17 } },
    }, { signal: controller.signal, sendNotification: vi.fn() });
    expectDetached();
    expect(seams.rows).toEqual([]);
    expect(seams.pending).not.toHaveBeenCalledWith(sessionId, false);
    expect(seams.send).not.toHaveBeenCalledWith('ai:requestUserInputResolved', expect.anything());
    expect(hasReleasedInteractivePrompt(sessionId)).toBe(true);
  });

  it('detaches an already-released AskUserQuestion without clearing its pending state', async () => {
    const controller = new AbortController();
    controller.abort(INTERACTIVE_PROMPT_RELEASE_REASON);
    await handleAskUserQuestion({ questions: [{
      header: 'Choice', question: 'Proceed?', options: [{ label: 'Yes', description: 'Proceed with the fix' }],
    }] }, sessionId, { params: { _meta: { toolUseId: promptId, progressToken: 17 } } }, {
      signal: controller.signal, sendNotification: vi.fn(),
    });
    expectDetached();
    expect(ipcMain.listenerCount(`ask-user-question-response:${sessionId}:${promptId}`)).toBe(0);
    expect(ipcMain.listenerCount(`ask-user-question:${sessionId}`)).toBe(0);
    expect(seams.rows).toEqual([]);
    expect(seams.pending).toHaveBeenCalledWith(sessionId, true, 'decision');
    expect(seams.pending).not.toHaveBeenCalledWith(sessionId, false);
    expect(seams.send).not.toHaveBeenCalledWith('ai:askUserQuestionAnswered', expect.anything());
    expect(hasReleasedInteractivePrompt(sessionId)).toBe(true);
  });

  it('closes a released AskUserQuestion on cancel and clears its indicator', async () => {
    const questionId = `${promptId}_cancel`;
    const controller = new AbortController();
    const waiting = handleAskUserQuestion({ questions: [{
      header: 'Choice', question: 'Proceed?', options: [{ label: 'Yes', description: 'Proceed with the fix' }],
    }] }, sessionId, { params: { _meta: { toolUseId: questionId, progressToken: 17 } } }, {
      signal: controller.signal, sendNotification: vi.fn(),
    });
    await tick();
    expect(countLiveInteractivePrompts(sessionId)).toBe(1);
    controller.abort(INTERACTIVE_PROMPT_RELEASE_REASON);
    await waiting;
    expectDetached();
    expect(hasReleasedInteractivePrompt(sessionId)).toBe(true);
    expect(seams.send).not.toHaveBeenCalled();
    registerInteractivePromptHandlers({
      driveQueuedPrompts: vi.fn(), publishQueueStateToSync: vi.fn(), sendMessageHandler: vi.fn(),
    } as any);
    expect(await seams.handlers.get('claude-code:cancel-question')!({}, { sessionId, questionId })).toMatchObject({
      success: true, staleCleared: true,
    });
    expect(await isInteractivePromptClosed(sessionId, questionId)).toBe(true);
    const terminal = seams.rows.map(row => JSON.parse(row.content)).find(row => row.type === 'nimbalyst_tool_result');
    expect(terminal).toMatchObject({ tool_use_id: questionId, is_error: true });
    expect(JSON.parse(terminal.result)).toMatchObject({ answers: {}, cancelled: true });
    expect(seams.pending).toHaveBeenCalledWith(sessionId, false);
    expect(hasReleasedInteractivePrompt(sessionId)).toBe(false);
    expect(seams.send).toHaveBeenCalledWith('ai:askUserQuestionAnswered', { sessionId, questionId });
    expectDetached();
    expect(ipcMain.listenerCount(`ask-user-question-response:${sessionId}:${questionId}`)).toBe(0);
    expect(ipcMain.listenerCount(`ask-user-question:${sessionId}`)).toBe(0);
  });

  it('still closes a stale card when notifying the windows fails', async () => {
    seams.windows = () => { throw new Error('windows unavailable'); };
    const questionId = `${promptId}_stale`;
    registerInteractivePromptHandlers({
      driveQueuedPrompts: vi.fn(), publishQueueStateToSync: vi.fn(), sendMessageHandler: vi.fn(),
    } as any);
    expect(await seams.handlers.get('claude-code:cancel-question')!({}, { sessionId, questionId })).toMatchObject({
      success: true, staleCleared: true,
    });
    expect(await isInteractivePromptClosed(sessionId, questionId)).toBe(true);
  });
});
