// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDeletedExternalSession, setDeletedExternalSessionsStorageForTests } from '../externalSessions/deletedExternalSessions';
import { openBackend } from './sessionHierarchyFixture';
import type { HierarchyDatabase } from '../sessionHierarchy';
import { createPGLiteSessionStore } from '../PGLiteSessionStore';
import { createOwnerSessionActions } from '../ownerSessionActions';

let db: HierarchyDatabase;
let store: ReturnType<typeof createPGLiteSessionStore>;
let close: () => Promise<void>;
const { show, destroy, send, audit } = vi.hoisted(() => ({
  show: vi.fn(), destroy: vi.fn(), send: vi.fn(), audit: vi.fn()
}));
vi.mock('electron', () => ({
  dialog: { showMessageBox: show },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] },
}));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: { query: (...args: [string, any[]?]) => db.query(...args) } }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    get: (id: string) => store.get(id), delete: (id: string) => store.delete(id),
    updateMetadata: (id: string, updates: {}) => store.updateMetadata(id, updates),
  },
}));
vi.mock('@nimbalyst/runtime/ai/server/ProviderFactory', () => ({ ProviderFactory: { destroyProvider: destroy } }));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: audit } } }));
describe.each(['pglite', 'sqlite'] as const)('%s owner session lifecycle', backend => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setDeletedExternalSessionsStorageForTests({ get: () => [], set: () => {} });
    ({ db, close } = await openBackend(backend));
    store = createPGLiteSessionStore(db);
    await store.create({ id: 'p', workspaceId: '/project', provider: 'claude-code', title: 'Parent' });
    await store.create({ id: 'c', parentSessionId: 'p', workspaceId: '/project', provider: 'claude-code', title: 'Child' });
    show.mockImplementation(async (opts: {buttons:string[]}) => ({ response: opts.buttons.findIndex(s => s.startsWith('Approve')) }));
  });
  afterEach(() => close());

  it('requires native approval of the exact list, then archives and restores through the desktop lifecycle', async () => {
    const batch = createOwnerSessionActions();
    await expect(batch.applyOwnerSessionAction('archive', 'p')).rejects.toThrow();
    expect(await batch.approveOwnerSessionActions('archive', ['p'])).toBe(true);
    expect(show.mock.calls[0][0].detail).toContain('Child');
    await expect(batch.applyOwnerSessionAction('delete', 'p')).rejects.toThrow();
    await batch.applyOwnerSessionAction('archive', 'p');
    expect((await store.get('c'))?.isArchived).toBe(true);
    expect(destroy.mock.calls.map(([id]) => id).sort()).toEqual(['c', 'p']);
    expect(send).toHaveBeenCalledWith('sessions:refresh-list', { workspacePath: '/project' });
    expect(audit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ actor: 'user', action: 'archive', sessionId: 'p' }));
    await expect(batch.applyOwnerSessionAction('archive', 'p')).rejects.toThrow();
    expect(await batch.approveOwnerSessionActions('restore', ['p'])).toBe(true);
    await batch.applyOwnerSessionAction('restore', 'p');
    expect((await store.get('c'))?.isArchived).toBe(false);
  });

  it('blocks changes to the approved tree, running work, and prompts queued during review', async () => {
    const batch = createOwnerSessionActions();
    await batch.approveOwnerSessionActions('delete', ['p']);
    await store.create({ id:'new', parentSessionId:'p', workspaceId:'/project', provider:'claude-code' });
    await expect(batch.applyOwnerSessionAction('delete','p')).rejects.toThrow();
    await batch.approveOwnerSessionActions('delete', ['p']);
    await db.query("INSERT INTO queued_prompts (id,session_id,prompt,status) VALUES ('q','c','wait','pending')");
    await expect(batch.applyOwnerSessionAction('delete','p')).rejects.toThrow(/flight/i);
    expect(destroy).not.toHaveBeenCalled();
    expect(await store.get('p')).not.toBeNull();
  });

  it('reports a missing item separately and permanently deletes the approved parent while preserving its child', async () => {
    const batch = createOwnerSessionActions();
    expect(await batch.approveOwnerSessionActions('delete',['gone', 'p'])).toBe(true);
    expect(show.mock.calls[0][0].detail).toContain('Child');
    await expect(batch.applyOwnerSessionAction('delete','gone')).rejects.toThrow(/not found/i);
    await batch.applyOwnerSessionAction('delete','p');
    expect(await store.get('p')).toBeNull();
    expect(isDeletedExternalSession('claude-code', 'p')).toBe(true);
    expect((await store.get('c'))?.parentSessionId).toBeNull();
    expect(destroy.mock.calls).toEqual([['p']]);
  });

  it('keeps a refused external-session delete visible to the follower', async () => {
    const batch = createOwnerSessionActions();
    await batch.approveOwnerSessionActions('delete',['p']);
    await db.query("UPDATE ai_sessions SET is_pinned=TRUE WHERE id='c'");
    await expect(batch.applyOwnerSessionAction('delete','p')).rejects.toThrow();
    expect(isDeletedExternalSession('claude-code', 'p')).toBe(false);
  });

  it('expires approval when a descendant is reopened, pinned or receives new activity', async () => {
    await store.updateMetadata('c', {isArchived: true});
    for (const update of ["is_archived = FALSE", "is_pinned = TRUE", "last_activity = '2025-01-01'", "metadata = '{\"phase\":\"planning\"}'"]) {
      const batch = createOwnerSessionActions();
      await batch.approveOwnerSessionActions('archive', ['p']);
      await db.query(`UPDATE ai_sessions SET ${update} WHERE id = 'c'`);
      await expect(batch.applyOwnerSessionAction('archive', 'p')).rejects.toThrow();
    }
    expect(destroy).not.toHaveBeenCalled();
    expect((await store.get('p'))?.isArchived).toBe(false);
  });

  it.each(['archive', 'delete'] as const)('honors a single review for ordered child then parent %s', async action => {
    const batch = createOwnerSessionActions();
    await batch.approveOwnerSessionActions(action, ['c', 'p']);
    await batch.applyOwnerSessionAction(action, 'c');
    await batch.applyOwnerSessionAction(action, 'p');
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('checks leaf policy at execution and follows successful children in their approved order', async () => {
    const batch = createOwnerSessionActions();
    await batch.approveOwnerSessionActions('archive', ['p'], 'leaf');
    await expect(batch.applyOwnerSessionAction('archive','p')).rejects.toThrow(/under it first/);
    await batch.approveOwnerSessionActions('archive', ['c','p'], 'leaf');
    await batch.applyOwnerSessionAction('archive','c');
    await batch.applyOwnerSessionAction('archive','p');
  });

  it('rejects pinned or newly completed sweep targets even if they were previously eligible', async () => {
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    const cutoff = Date.now() - 86400_000;
    await db.query("UPDATE ai_sessions SET metadata = $1,last_activity = $2 WHERE id='c'",
      [JSON.stringify({phase:'complete', activity:[{field:'phase', newValue:'complete', timestamp:Date.now()}]}), old]);
    const batch = createOwnerSessionActions();
    await batch.approveOwnerSessionActions('archive', ['c'], 'completed-leaf', cutoff);
    await expect(batch.applyOwnerSessionAction('archive','c')).rejects.toThrow(/recent/);
    await db.query("UPDATE ai_sessions SET metadata=$1,is_pinned=TRUE WHERE id='c'",[JSON.stringify({phase:'complete'})]);
    await batch.approveOwnerSessionActions('archive', ['c'], 'completed-leaf', cutoff);
    await expect(batch.applyOwnerSessionAction('archive','c')).rejects.toThrow(/pinned/i);
    await db.query("UPDATE ai_sessions SET is_pinned=FALSE WHERE id='c'");
    await batch.approveOwnerSessionActions('archive', ['c'], 'completed-leaf', cutoff);
    await batch.applyOwnerSessionAction('archive','c');
    expect((await store.get('c'))?.isArchived).toBe(true);
  });

  it('declining the native review leaves the item untouched and a competing request cannot open another review', async () => {
    const batch = createOwnerSessionActions();
    let cancel!: (result: { response:number }) => void;
    show.mockImplementationOnce(() => new Promise(resolve => { cancel = resolve; }));
    const review = batch.approveOwnerSessionActions('delete', ['p']);
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    await expect(createOwnerSessionActions().approveOwnerSessionActions('archive',['c'])).rejects.toThrow(/awaiting approval/);
    cancel({response:0});
    expect(await review).toBe(false);
    await expect(batch.applyOwnerSessionAction('delete','p')).rejects.toThrow(/approved/);
    expect(await store.get('p')).not.toBeNull();
  });
});
