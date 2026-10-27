import type { UpdateSessionMetadataPayload } from '@nimbalyst/runtime';

export interface SessionBoardDeps {
  getSession(sessionId: string): Promise<{ title?: string | null } | null>;
  /** Throws, with a message for the caller, unless the calling session may archive this one. */
  assertArchivable(sessionId: string): Promise<void>;
  updateMetadata(sessionId: string, payload: UpdateSessionMetadataPayload): Promise<void>;
  /** Releases the live providers of an archived session and its descendants. */
  releaseArchivedSession(sessionId: string): Promise<void>;
  notifyRenderer(sessionId: string, update: Record<string, unknown>): void;
}

export interface SessionBoardResult {
  text: string;
  isError: boolean;
}

const VALID_PHASES = ['backlog', 'planning', 'implementing', 'validating', 'complete'];

function failure(text: string): SessionBoardResult {
  return { text: `Error: ${text}`, isError: true };
}

export async function applySessionBoardUpdate(
  args: Record<string, unknown> | undefined,
  deps: SessionBoardDeps,
): Promise<SessionBoardResult> {
  const sessionId = args?.sessionId as string | undefined;
  const phase = args?.phase as string | null | undefined;
  const tags = args?.tags as string[] | undefined;
  const archived = args?.archived as boolean | undefined;

  if (!sessionId) return failure('sessionId is required');
  if (phase === undefined && tags === undefined && archived === undefined) {
    return failure('at least one of phase, tags or archived must be provided');
  }
  if (phase !== undefined && phase !== null && !VALID_PHASES.includes(phase)) {
    return failure(`Invalid phase "${phase}". Valid phases: ${VALID_PHASES.join(', ')}`);
  }
  if (tags !== undefined && !Array.isArray(tags)) return failure('tags must be an array of strings');
  if (archived !== undefined && typeof archived !== 'boolean') return failure('archived must be a boolean');

  const session = await deps.getSession(sessionId);
  if (!session) {
    return failure(`No session found with id "${sessionId}". Use the full id from list_recent_sessions.`);
  }
  if (archived) {
    try {
      await deps.assertArchivable(sessionId);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  }

  const rendererUpdate: Record<string, unknown> = {};
  const boardMetadata: Record<string, unknown> = {};
  if (phase !== undefined) {
    boardMetadata.phase = phase ?? undefined;
    rendererUpdate.phase = phase;
  }
  if (tags !== undefined) {
    boardMetadata.tags = tags;
    rendererUpdate.tags = tags;
  }
  if (Object.keys(boardMetadata).length > 0) {
    await deps.updateMetadata(sessionId, { metadata: boardMetadata });
  }
  if (archived !== undefined) {
    await deps.updateMetadata(sessionId, { isArchived: archived });
    if (archived) await deps.releaseArchivedSession(sessionId);
    rendererUpdate.isArchived = archived;
  }

  deps.notifyRenderer(sessionId, rendererUpdate);

  const parts: string[] = [];
  if (phase !== undefined) parts.push(phase ? `phase="${phase}"` : 'removed from board');
  if (tags !== undefined) parts.push(tags.length > 0 ? `tags=[${tags.join(', ')}]` : 'tags cleared');
  if (archived !== undefined) parts.push(archived ? 'archived' : 'unarchived');
  return { text: `Updated "${session.title || sessionId}": ${parts.join(', ')}`, isError: false };
}
