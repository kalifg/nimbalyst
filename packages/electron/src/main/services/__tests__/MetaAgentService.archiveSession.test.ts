// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// A real SQLite database and the real session store sit behind the mocked
// repository and worker, so the scope rules, the subtree archive and the spawn
// backstop all run against actual rows.
const fixture = vi.hoisted(() => ({
  db: null as any,
  store: null as any,
  destroyedProviders: [] as string[],
  sentToRenderer: [] as Array<{ channel: string; sessionId: string; update: unknown }>,
}));

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    create: vi.fn(),
    get: (id: string) => fixture.store.get(id),
    updateMetadata: (id: string, patch: unknown) => fixture.store.updateMetadata(id, patch),
  },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/SessionFilesRepository', () => ({
  SessionFilesRepository: {},
}));
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ClaudeCodeProvider: { setMetaAgentServerPort: vi.fn() },
  OpenAICodexProvider: { setMetaAgentServerPort: vi.fn() },
  OpenAICodexACPProvider: { setMetaAgentServerPort: vi.fn() },
  ProviderFactory: { destroyProvider: (id: string) => fixture.destroyedProviders.push(id) },
  SessionManager: class {
    async initialize() {}
  },
}));
vi.mock('@nimbalyst/runtime/ai/server/types', () => ({
  ModelIdentifier: { parse: vi.fn(), tryParse: vi.fn(), getDefaultModelId: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({ subscribe: vi.fn() }),
}));
vi.mock('../ai/providerResolution', () => ({
  resolveExtensionAgentRef: () => null,
  isExtensionAgentProvider: () => false,
}));
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, sessionId: string, update: unknown) =>
            fixture.sentToRenderer.push({ channel, sessionId, update }),
        },
      },
    ],
  },
}));
vi.mock('../SyncManager', () => ({ getSyncProvider: () => ({ pushChange: vi.fn() }) }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: vi.fn() }));
vi.mock('../../utils/store', () => ({ getDefaultAIModel: () => null }));
vi.mock('../../utils/timestampUtils', () => ({ toMillis: (v: unknown) => v }));
vi.mock('../WorktreeStore', () => ({ createWorktreeStore: vi.fn() }));
vi.mock('../GitWorktreeService', () => ({ GitWorktreeService: class {} }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({
  database: { query: (sql: string, params?: unknown[]) => fixture.db.query(sql, params) },
}));
vi.mock('../../database/initialize', () => ({ getDatabase: () => null }));
vi.mock('../../file/GitRefWatcher', () => ({ gitRefWatcher: {} }));
vi.mock('../../mcp/metaAgentServer', () => ({ setMetaAgentToolFns: vi.fn() }));
vi.mock('../metaAgentNotificationSignature', () => ({ computeNotificationSignature: vi.fn() }));
vi.mock('../metaAgentMessageText', () => ({
  extractMessageText: vi.fn(),
  extractUserPrompts: vi.fn(),
}));
vi.mock('../ai/claudeCliLauncherSingleton', () => ({
  ClaudeCliLauncherConfig: { setMetaAgentServerPort: vi.fn() },
}));

import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { createPGLiteSessionStore } from '../PGLiteSessionStore';
import { assertChildSpawnCapacity } from '../metaAgentSessionQueries';
import { MetaAgentService } from '../MetaAgentService';

const WORKSPACE = '/workspace/project';

describe('MetaAgentService archive_session', () => {
  let tmp: string;
  const archiveSession = (callerId: string, targetId: string) =>
    (MetaAgentService.getInstance() as any).archiveSessionJson(callerId, WORKSPACE, targetId);
  const create = (id: string, extra: Record<string, unknown> = {}) =>
    fixture.store.create({ id, provider: 'claude-code', workspaceId: WORKSPACE, ...extra });
  const isArchived = async (id: string) => Boolean((await fixture.store.get(id)).isArchived);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-archive-session-'));
    fixture.db = new SQLiteDatabase({
      dbDir: tmp,
      schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'),
      sampleRate: 0,
    });
    await fixture.db.initialize();
    fixture.store = createPGLiteSessionStore(fixture.db);
    fixture.destroyedProviders.length = 0;
    fixture.sentToRenderer.length = 0;

    await create('caller');
    await create('child', { parentSessionId: 'caller', createdBySessionId: 'caller' });
    await create('grandchild', { parentSessionId: 'child', createdBySessionId: 'child' });
    await create('sibling', { parentSessionId: 'caller', createdBySessionId: 'caller' });
    await create('unrelated');
  });

  afterEach(async () => {
    await fixture.db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('archives a session the caller spawned together with everything under it, as the UI archive does', async () => {
    const result = JSON.parse(await archiveSession('caller', 'child'));

    expect(result).toEqual({ sessionId: 'child', archived: true, archivedSessionIds: ['child', 'grandchild'] });
    expect(await Promise.all(['child', 'grandchild'].map(isArchived))).toEqual([true, true]);
    expect(await Promise.all(['caller', 'sibling', 'unrelated'].map(isArchived))).toEqual([false, false, false]);
    expect(fixture.destroyedProviders.sort()).toEqual(['child', 'grandchild']);
    expect(fixture.sentToRenderer).toEqual(
      ['child', 'grandchild'].map((sessionId) => ({
        channel: 'sessions:session-updated',
        sessionId,
        update: { isArchived: true },
      })),
    );
  });

  it('archives a descendant the caller did not spawn itself', async () => {
    await archiveSession('caller', 'grandchild');

    expect(await isArchived('grandchild')).toBe(true);
    expect(await isArchived('child')).toBe(false);
  });

  it.each([
    ['an unrelated session', 'caller', 'unrelated', /not one of your sessions/],
    ['the caller itself', 'caller', 'caller', /cannot archive/],
    ['a session the caller sits under', 'child', 'caller', /cannot archive/],
    ['a session that does not exist', 'caller', 'missing', /not found/],
  ])('refuses %s and archives nothing', async (_label, callerId, targetId, message) => {
    await expect(archiveSession(callerId, targetId)).rejects.toThrow(message);

    expect(await Promise.all(['caller', 'child', 'grandchild', 'unrelated'].map(isArchived))).toEqual([false, false, false, false]);
    expect(fixture.destroyedProviders).toEqual([]);
    expect(fixture.sentToRenderer).toEqual([]);
  });

  it("refuses another workspace's session even when the caller is its recorded manager", async () => {
    await fixture.db.query(
      "INSERT INTO ai_sessions (id, workspace_id, provider, created_by_session_id) VALUES ('foreign', '/other/project', 'claude-code', 'caller')",
    );

    await expect(archiveSession('caller', 'foreign')).rejects.toThrow(/not found/);
    expect(await isArchived('foreign')).toBe(false);
  });

  it.each([
    ['running', "UPDATE ai_sessions SET status = 'running' WHERE id = 'child'"],
    ['waiting for input', "UPDATE ai_sessions SET status = 'waiting_for_input' WHERE id = 'child'"],
    ['holding a queued prompt', "INSERT INTO queued_prompts (id, session_id, prompt, status) VALUES ('q', 'child', 'go', 'pending')"],
    ['running only below the target', "UPDATE ai_sessions SET status = 'running' WHERE id = 'grandchild'"],
  ])('refuses a child that is %s and leaves it untouched', async (_label, makeBusy) => {
    await fixture.db.query(makeBusy);

    await expect(archiveSession('caller', 'child')).rejects.toThrow(/Wait for it to finish/);

    expect(await Promise.all(['child', 'grandchild'].map(isArchived))).toEqual([false, false]);
    expect(fixture.destroyedProviders).toEqual([]);
  });

  it('stops counting an archived child toward the lifetime spawn backstop', async () => {
    for (let index = 0; index < 48; index++) {
      await create(`worker${index}`, { parentSessionId: 'caller', createdBySessionId: 'caller' });
    }
    await expect(assertChildSpawnCapacity(WORKSPACE, 'caller')).rejects.toThrow(/backstop/i);

    await archiveSession('caller', 'worker0');

    await expect(assertChildSpawnCapacity(WORKSPACE, 'caller')).resolves.toBeUndefined();
  });
});
