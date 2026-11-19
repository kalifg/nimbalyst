// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { registerSessionHandlers } from '../SessionHandlers';

const { handlers, action } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(), action: vi.fn(),
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler),
  safeOn: vi.fn(),
}));
vi.mock('../../services/ownerSessionActions', () => ({ applyDesktopSessionAction: action }));
vi.mock('@nimbalyst/runtime/ai/server/SessionManager', () => ({ SessionManager: class { async initialize() {} } }));
vi.mock('@nimbalyst/runtime/ai/server/ProviderFactory', () => ({ ProviderFactory:{} }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: async () => ({ messages: [], workspacePath: '/project' }) },
}));
vi.mock('../../services/analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({}) } }));
vi.mock('../sessionPromptResponseHandler', () => ({ registerSessionPromptResponseHandler: vi.fn() }));
vi.mock('../../utils/logger', () => ({ logger: { main: {}, mcp: {} } }));
vi.mock('../../services/ai/remoteSessions', () => ({ remoteSessions: {} }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: {} }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, app: { isPackaged: true } }));

it('routes list and kanban IPC to the same session actions used after native owner approval', async () => {
  await registerSessionHandlers();
  for (const archived of [true,false]) {
    await expect(handlers.get('sessions:update-metadata')!(null, 's', { isArchived: archived })).resolves.toEqual({success:true});
  }
  await expect(handlers.get('sessions:delete')!(null, 's')).resolves.toEqual({success:true});
  expect(action.mock.calls).toEqual([
    ['archive','s',{isArchived:true}], ['restore','s',{isArchived:false}], ['delete','s'],
  ]);
});
