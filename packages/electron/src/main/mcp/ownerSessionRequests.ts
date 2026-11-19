import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createOwnerAudit } from './ownerSessionAudit';

const actions = ['archive', 'restore', 'delete'] as const;
export type OwnerAction = typeof actions[number];

export type ArchiveScope = 'leaf' | 'completed-leaf';
type OwnerRequest = { action: OwnerAction; sessionIds: string[]; archiveScope?: ArchiveScope; activityBefore?: number };

function validRequest(value: unknown): value is OwnerRequest {
  if (!value || typeof value !== 'object') return false;
  const { action, sessionIds, archiveScope, activityBefore } = value as Partial<OwnerRequest>;
  if (archiveScope !== undefined && (action !== 'archive' || !['leaf', 'completed-leaf'].includes(archiveScope))) return false;
  if (activityBefore !== undefined && (archiveScope !== 'completed-leaf' || !Number.isSafeInteger(activityBefore)
      || activityBefore <= 0 || activityBefore > Date.now())) return false;
  return Object.keys(value).every(key => ['action', 'sessionIds', 'archiveScope', 'activityBefore'].includes(key))
    && actions.some(candidate => candidate === action)
    && Array.isArray(sessionIds) && sessionIds.length > 0 && sessionIds.length <= 500
    && sessionIds.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
    && new Set(sessionIds).size === sessionIds.length;
}

export async function handleOwnerSessionRequest(
  req: IncomingMessage, res: ServerResponse, token: string,
  authorize: (action: OwnerAction, targets: readonly string[], archiveScope?: ArchiveScope, activityBefore?: number) => Promise<boolean>,
  apply: (action: OwnerAction, target: string) => Promise<void>,
  audit: { directory: string; title: (id: string) => string | null },
): Promise<void> {
  const send = (status: number, body: object) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:' + req.socket.localPort
      || req.headers.origin !== undefined) return send(403, { error: 'Local tools only' });
  const supplied = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from('Bearer ' + token);
  if (!token || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return send(401, { error: 'Unauthorized' });
  }
  if (req.method === 'GET') return send(200, { version: 1, actions });
  if (req.method !== 'POST') return send(405, { error: 'Expected POST' });
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    return send(415, { error: 'Expected JSON' });
  }
  const length = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(length) || length < 1) return send(411, { error: 'Content length required' });
  if (length > 96 * 1024) return send(413, { error: 'Request too large' });
  let data: unknown;
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return send(400, { error: 'Invalid JSON' });
  }
  if (!validRequest(data)) return send(400, { error: 'Expected one action and 1–500 distinct session IDs' });
  const { action, sessionIds } = data;
  const record = createOwnerAudit(audit.directory, action, req.headers['user-agent'] ?? '', token);
  let disposition: 'declined' | 'authorization-unavailable' | 'disconnected' | undefined;
  try {
    if (!await authorize(action, sessionIds, data.archiveScope, data.activityBefore)) disposition = 'declined';
    else if (res.destroyed) disposition = 'disconnected';
  } catch {
    disposition = 'authorization-unavailable';
  }
  if (disposition) {
    try {
      for (const id of sessionIds) await record(id, audit.title(id), disposition);
    } catch {
      return send(503, { error: 'Audit unavailable. No session action was attempted.' });
    }
    if (disposition === 'disconnected') return;
    return disposition === 'declined' ? send(403, { error: 'Owner authorization required' })
      : send(503, { error: 'Owner authorization unavailable' });
  }
  const results = [];
  let auditFailed = false;
  for (const sessionId of sessionIds) {
    const title = audit.title(sessionId);
    try {
      if (!auditFailed) await record(sessionId, title, 'started');
    } catch {
      auditFailed = true;
    }
    if (auditFailed) {
      results.push({ sessionId, error: 'Audit unavailable. Action not attempted.' });
      continue;
    }
    let error: string | undefined;
    try {
      await apply(action, sessionId);
    } catch (err) {
      error = err instanceof Error ? err.message || 'Session action failed' : 'Session action failed';
    }
    try {
      await record(sessionId, title, error ? 'failed' : 'succeeded');
      results.push(error ? { sessionId, error } : { sessionId, ok: true });
    } catch {
      auditFailed = true;
      results.push({ sessionId, error: error ? 'Action failed and its final audit receipt could not be saved. Check Nimbalyst before retrying.'
        : 'Action applied, but its final audit receipt could not be saved. Check Nimbalyst before retrying.' });
    }
  }
  send(200, { results });
}
