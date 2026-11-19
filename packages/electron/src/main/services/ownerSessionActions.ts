import { BrowserWindow, dialog } from 'electron';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server/ProviderFactory';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import type { UpdateSessionMetadataPayload } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import { database } from '../database/PGLiteDatabaseWorker';
import type { OwnerAction, ArchiveScope } from '../mcp/ownerSessionRequests';
import { logger } from '../utils/logger';
import { destroyProviderForArchivedSession } from './ai/archiveSessionProviderLifecycle';
import { assertSessionTreeIdle, SESSION_IN_FLIGHT_SQL } from './metaAgentSessionQueries';
import { readSessionSubtree, SESSION_DESCENDANTS_CTE } from './sessionHierarchy';
import { externalIdentityForSession } from './externalSessions/ExternalSessionPersistence';
import { deleteWithExternalSessionRecord } from './externalSessions/deletedExternalSessions';
import { withOwnerSessionCheck } from './ownerSessionTransaction';

export async function applyDesktopSessionAction(
  action: OwnerAction, id: string, updates?: UpdateSessionMetadataPayload, reviewedIds?: readonly string[],
): Promise<void> {
  const session = await AISessionsRepository.get(id);
  if (!session) throw new Error('Session not found');
  const workspacePath = session.workspacePath;
  if (action === 'delete') {
    const external = await externalIdentityForSession(database, id);
    if (external) await deleteWithExternalSessionRecord(external.providerId, external.externalId, () => AISessionsRepository.delete(id));
    else await AISessionsRepository.delete(id);
    ProviderFactory.destroyProvider(id);
  } else {
    const isArchived = action === 'archive';
    await AISessionsRepository.updateMetadata(id, { ...updates, isArchived });
    if (isArchived) {
      const ids = reviewedIds ?? (workspacePath ? (await readSessionSubtree(database, id, workspacePath)).map(s => s.id) : [id]);
      for (const child of ids) destroyProviderForArchivedSession(child,
        key => ProviderFactory.destroyProvider(key),
        (key, err) => logger.main.warn('Failed to release archived provider', key, err));
    }
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    if (action !== 'delete') window.webContents.send('sessions:session-updated', id, { isArchived: action === 'archive' });
    if (workspacePath) window.webContents.send('sessions:refresh-list', { workspacePath });
  }
}

const fields = {
  id: 'id', workspace_id: 'workspace_id', title: 'title', parent_session_id: 'parent_session_id',
  created_by_session_id: 'created_by_session_id', worktree_id: 'worktree_id', status: 'status',
  archived: "CASE WHEN is_archived THEN 'yes' ELSE 'no' END",
  pinned: "CASE WHEN is_pinned THEN 'yes' ELSE 'no' END",
  phase: "metadata->>'phase'", activity: 'CAST(last_activity AS TEXT)',
  history: "CAST(metadata->'activity' AS TEXT)",
};
type Row = { [K in keyof typeof fields]: string | null } & { id: string; workspace_id: string };
const columns = Object.keys(fields) as Array<keyof typeof fields>;
const projection = columns.map(key => `${fields[key]} AS ${key}`).join(',');
const MAX_REVIEW_ROWS = 500;

function scope(action: OwnerAction): string {
  const all = 'id IN (SELECT id FROM session_subtree)';
  return action === 'delete' ? `(${all} OR parent_session_id = $1 OR created_by_session_id = $1)` : all;
}

function transactionCheck(action: OwnerAction, id: string, rows: Row[]) {
  const params: (string | null)[] = [id];
  const tuples = rows.map(row => '(' + columns.map(key => '$' + params.push(row[key] ?? null)).join(',') + ')');
  const fields = columns.join(',');
  return {
    sql: `${SESSION_DESCENDANTS_CTE}, reviewed(${fields}) AS (VALUES ${tuples.join(',')}),
          current_rows AS (SELECT ${projection}, CASE WHEN ${SESSION_IN_FLIGHT_SQL} THEN 1 ELSE 0 END AS busy
                           FROM ai_sessions WHERE ${scope(action)})
          SELECT 1 WHERE (SELECT COUNT(*) FROM current_rows) = (SELECT COUNT(*) FROM reviewed)
             AND NOT EXISTS (SELECT ${fields} FROM current_rows EXCEPT SELECT ${fields} FROM reviewed)
             AND NOT EXISTS (SELECT 1 FROM current_rows WHERE busy = 1)`,
    params, expectedRows: 1,
  };
}

function checkLeaf(rows: Row[], target: Row, mode: ArchiveScope, cutoff?: number): void {
  if (rows.some(row => row.status !== 'idle')) throw new Error('Session tree is not idle');
  if (target.pinned === 'yes' && (!target.parent_session_id || mode === 'completed-leaf')) throw new Error('Pinned session is kept open');
  if (target.archived === 'yes') throw new Error('Already archived');
  if (rows.some(row => row.id !== target.id && row.archived !== 'yes')) throw new Error('Archive the sessions under it first');
  if (mode === 'completed-leaf' && target.phase !== 'complete') throw new Error('Session is no longer complete');
  if (cutoff !== undefined) {
    const last = Date.parse(target.activity ?? '');
    const history: unknown = JSON.parse(target.history ?? '[]');
    if (!Number.isFinite(last) || last > cutoff || !Array.isArray(history) || history.some(entry =>
      entry?.field === 'phase' && entry.newValue === 'complete' && (!Number.isFinite(entry.timestamp) || entry.timestamp > cutoff))) {
      throw new Error('Completion or activity is too recent or unknown');
    }
  }
}

function display(value: string, limit: number): string {
  const clean = value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ');
  return clean.length <= limit ? clean : clean.slice(0, limit - 1) + '…';
}

let showing = false;

async function confirmBatch(action: OwnerAction, lines: string[], targetCount: number): Promise<boolean> {
  const verb = { archive: 'Archive', restore: 'Restore', delete: 'Delete' }[action];
  const effect = action === 'delete'
    ? 'Deletion is permanent. Children are kept and moved up one level. Creator links are adjusted.'
    : action === 'archive' ? 'Descendants are archived with each target and their live providers are released.'
      : 'Descendants are restored with each target.';
  const pages = Math.ceil(lines.length / 6);
  let page = 0;
  for (;;) {
    const buttons = ['Cancel', 'Approve ' + verb.toLowerCase()];
    if (page > 0) buttons.push('Previous');
    if (page + 1 < pages) buttons.push('Next');
    const result = await dialog.showMessageBox({
      type: action === 'delete' ? 'warning' : 'question',
      title: 'Nimbalyst owner session action',
      message: `${verb} ${targetCount} requested session(s)?`,
      detail: `${effect}\nSession worktrees stay on disk.\n\n${lines.length} listed, page ${page + 1} of ${pages}\n${lines.slice(page * 6, page * 6 + 6).join('\n')}`,
      buttons, defaultId: 0, cancelId: 0, noLink: true,
    });
    if (result.response === 1) return true;
    if (buttons[result.response] === 'Next') ++page;
    else if (buttons[result.response] === 'Previous') --page;
    else return false;
  }
}

export function createOwnerSessionActions() {
  let approved: OwnerAction | undefined;
  const targets = new Map<string, Row[]>();
  let leaf: ArchiveScope | undefined;
  let cutoff: number | undefined;

  return {
    sessionTitle(id: string): string | null {
      return targets.get(id)?.find(row => row.id === id)?.title ?? null;
    },

    async approveOwnerSessionActions(action: OwnerAction, ids: readonly string[], archiveScope?: ArchiveScope, activityBefore?: number) {
      if (showing) throw new Error('Another session action is awaiting approval');
      showing = true;
      approved = undefined;
      targets.clear();
      leaf = archiveScope;
      cutoff = activityBefore;
      try {
        const labels = new Map<string, string>();
        const selected = new Set(ids);
        for (const id of ids) {
          const { rows } = await database.query<Row>(
            `${SESSION_DESCENDANTS_CTE} SELECT ${projection} FROM ai_sessions WHERE ${scope(action)}
             ORDER BY id LIMIT ${MAX_REVIEW_ROWS + 1}`, [id]);
          targets.set(id, rows);
          if (!rows.some(r => r.id === id)) labels.set(id, `Missing target [${id}]`);
          for (const row of rows) {
            const role = selected.has(row.id) ? 'Target' : action === 'delete' ? 'Kept' : 'Descendant';
            labels.set(row.id, `${role}: ${display(row.title || 'Untitled', 70)} [${display(row.id, 128)}] · ${display(row.workspace_id, 100)}`);
          }
          if (labels.size > MAX_REVIEW_ROWS) throw new Error('Review at most 500 affected sessions at a time');
        }
        if (!await confirmBatch(action, [...labels.values()], ids.length)) return false;
        approved = action;
        return true;
      } finally {
        showing = false;
      }
    },

    async applyOwnerSessionAction(action: OwnerAction, id: string) {
      const rows = targets.get(id);
      if (action !== approved || !rows) throw new Error('Session action was not approved');
      targets.delete(id);
      const target = rows.find(r => r.id === id);
      if (!target) throw new Error('Session not found');
      if (leaf) checkLeaf(rows, target, leaf, cutoff);
      await assertSessionTreeIdle(id);
      await withOwnerSessionCheck(action, id, transactionCheck(action, id, rows),
        () => applyDesktopSessionAction(action, id, undefined, rows.map(r => r.id)));
      const affected = new Set(rows.map(r => r.id));
      for (const [other, pending] of targets) {
        if (action === 'delete') {
          targets.set(other, pending.filter(row => row.id !== id).map(row => ({
            ...row,
            parent_session_id: row.parent_session_id === id ? target.parent_session_id : row.parent_session_id,
            created_by_session_id: row.created_by_session_id !== id ? row.created_by_session_id
              : row.parent_session_id === id ? target.parent_session_id : null,
          })));
        } else {
          for (const row of pending) if (affected.has(row.id)) row.archived = action === 'archive' ? 'yes' : 'no';
        }
      }
      logger.main.info('Owner session action applied', { actor: 'user', action, sessionId: id });
    },
  };
}
