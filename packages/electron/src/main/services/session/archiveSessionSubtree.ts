import { BrowserWindow } from 'electron';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { database } from '../../database/PGLiteDatabaseWorker';
import { destroyProviderForArchivedSession } from '../ai/archiveSessionProviderLifecycle';
import { readSessionSubtree } from '../sessionHierarchy';

/**
 * Release the providers of an archived session and everything under it (the
 * store archives the whole subtree). Returns the ids of the subtree.
 */
export async function destroyArchivedSubtreeProviders(sessionId: string, workspacePath: string | undefined): Promise<string[]> {
  const subtree = workspacePath
    ? await readSessionSubtree(database, sessionId, workspacePath)
    : [{ id: sessionId }];
  for (const row of subtree) {
    destroyProviderForArchivedSession(
      row.id,
      (id) => ProviderFactory.destroyProvider(id),
      (id, cleanupError) => {
        console.error(`[archiveSessionSubtree] Failed to destroy provider for archived session ${id}:`, cleanupError);
      }
    );
  }
  return subtree.map((row) => row.id);
}

/**
 * Archive a session from the main process the way the UI's archive does: the
 * store archives the subtree, then providers are released and windows told.
 */
export async function archiveSessionSubtree(sessionId: string, workspacePath: string): Promise<string[]> {
  await AISessionsRepository.updateMetadata(sessionId, { isArchived: true });
  const archivedIds = await destroyArchivedSubtreeProviders(sessionId, workspacePath);
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    for (const id of archivedIds) {
      window.webContents.send('sessions:session-updated', id, { isArchived: true });
    }
  }
  return archivedIds;
}
