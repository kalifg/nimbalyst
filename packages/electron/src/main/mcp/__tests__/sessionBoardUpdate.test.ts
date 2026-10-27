// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { applySessionBoardUpdate, type SessionBoardDeps } from '../sessionBoardUpdate';

function makeDeps(existing: Record<string, { title: string }> = { 'session-1': { title: 'Review PR 12' } }) {
  const deps = {
    getSession: vi.fn(async (id: string) => existing[id] ?? null),
    assertArchivable: vi.fn(async (_id: string) => undefined),
    updateMetadata: vi.fn(async () => undefined),
    releaseArchivedSession: vi.fn(async () => undefined),
    notifyRenderer: vi.fn(),
  } satisfies SessionBoardDeps;
  return deps;
}

describe('applySessionBoardUpdate', () => {
  it('rejects an unknown session id without writing or notifying', async () => {
    const deps = makeDeps();

    const result = await applySessionBoardUpdate({ sessionId: 'session', phase: 'complete' }, deps);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('"session"');
    expect(deps.updateMetadata).not.toHaveBeenCalled();
    expect(deps.notifyRenderer).not.toHaveBeenCalled();
  });

  it('updates phase and tags on a known session and tells the renderer', async () => {
    const deps = makeDeps();

    const result = await applySessionBoardUpdate({ sessionId: 'session-1', phase: 'complete', tags: ['done'] }, deps);

    expect(result).toEqual({ text: 'Updated "Review PR 12": phase="complete", tags=[done]', isError: false });
    expect(deps.updateMetadata).toHaveBeenCalledWith('session-1', { metadata: { phase: 'complete', tags: ['done'] } });
    expect(deps.notifyRenderer).toHaveBeenCalledWith('session-1', { phase: 'complete', tags: ['done'] });
    expect(deps.releaseArchivedSession).not.toHaveBeenCalled();
  });

  it('archives a session, releases its providers after the write, and unarchives without releasing', async () => {
    const deps = makeDeps();
    const order: string[] = [];
    deps.updateMetadata.mockImplementation(async () => { order.push('write'); });
    deps.releaseArchivedSession.mockImplementation(async () => { order.push('release'); });

    const archived = await applySessionBoardUpdate({ sessionId: 'session-1', archived: true }, deps);

    expect(archived).toEqual({ text: 'Updated "Review PR 12": archived', isError: false });
    expect(deps.updateMetadata).toHaveBeenCalledWith('session-1', { isArchived: true });
    expect(deps.notifyRenderer).toHaveBeenCalledWith('session-1', { isArchived: true });
    expect(order).toEqual(['write', 'release']);

    const unarchived = await applySessionBoardUpdate({ sessionId: 'session-1', archived: false }, deps);

    expect(unarchived.text).toBe('Updated "Review PR 12": unarchived');
    expect(deps.updateMetadata).toHaveBeenLastCalledWith('session-1', { isArchived: false });
    expect(deps.releaseArchivedSession).toHaveBeenCalledTimes(1);
  });

  it('refuses an archive the caller may not make, before writing anything', async () => {
    const deps = makeDeps();
    deps.assertArchivable.mockRejectedValue(new Error('Session session-1 is running. Wait for it to finish'));

    const result = await applySessionBoardUpdate({ sessionId: 'session-1', phase: 'complete', archived: true }, deps);

    expect(result).toEqual({ text: 'Error: Session session-1 is running. Wait for it to finish', isError: true });
    expect(deps.assertArchivable).toHaveBeenCalledWith('session-1');
    expect(deps.updateMetadata).not.toHaveBeenCalled();
    expect(deps.releaseArchivedSession).not.toHaveBeenCalled();
    expect(deps.notifyRenderer).not.toHaveBeenCalled();
  });

  it('restores and edits the board without the archive check', async () => {
    const deps = makeDeps();
    deps.assertArchivable.mockRejectedValue(new Error('not yours'));

    expect((await applySessionBoardUpdate({ sessionId: 'session-1', archived: false }, deps)).isError).toBe(false);
    expect((await applySessionBoardUpdate({ sessionId: 'session-1', phase: 'complete' }, deps)).isError).toBe(false);
    expect(deps.assertArchivable).not.toHaveBeenCalled();
  });

  it('does not release providers when the archive write fails', async () => {
    const deps = makeDeps();
    deps.updateMetadata.mockRejectedValue(new Error('disk full'));

    await expect(applySessionBoardUpdate({ sessionId: 'session-1', archived: true }, deps)).rejects.toThrow('disk full');
    expect(deps.releaseArchivedSession).not.toHaveBeenCalled();
    expect(deps.notifyRenderer).not.toHaveBeenCalled();
  });

  it.each([
    [{}, 'sessionId is required'],
    [{ sessionId: 'session-1' }, 'at least one of'],
    [{ sessionId: 'session-1', phase: 'finished' }, 'Invalid phase'],
    [{ sessionId: 'session-1', tags: 'done' }, 'tags must be an array'],
    [{ sessionId: 'session-1', archived: 'yes' }, 'archived must be a boolean'],
  ])('rejects invalid input %j before looking the session up', async (args, message) => {
    const deps = makeDeps();

    const result = await applySessionBoardUpdate(args as Record<string, unknown>, deps);

    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
    expect(deps.getSession).not.toHaveBeenCalled();
  });
});
