// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, stat, rm, writeFile, symlink, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateMcpAuthToken } from '../mcpAuth';
import { handleOwnerSessionRequest } from '../ownerSessionRequests';

const owner = 'unit-owner-token';
const target = randomUUID();
const body = { action: 'archive', sessionIds: [target] };
const approve = vi.fn(async () => false);
const run = vi.fn(async (_action: string, _id: string) => {});
let dir: string;
const logPath = () => join(dir, 'owner-actions.jsonl');
const titles = new Map<string, string>();
const server = createServer((req, res) => void handleOwnerSessionRequest(req, res, owner, approve, run,
  { directory: dir, title: id => titles.get(id) ?? null }));
let url: string;
beforeEach(async () => {
  vi.clearAllMocks();
  dir = await mkdtemp(join(tmpdir(), 'owner-audit-'));
  titles.clear();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/owner/sessions';
});
afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  await rm(dir, { recursive: true, force: true });
});

function post(data: unknown, token?: string, headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', body: JSON.stringify(data), headers: {
    'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }), ...headers
  } });
}

it.each([undefined, 'wrong', generateMcpAuthToken()])('rejects any credential other than the owner token', async token => {
  expect((await post(body, token)).status).toBe(401);
  expect(approve).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it('advertises capabilities without requesting approval', async () => {
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + owner } });
  expect(await response.json()).toEqual({ version: 1, actions: ['archive', 'restore', 'delete'] });
  expect(approve).not.toHaveBeenCalled();
});

it.each([{ action: 'shell', sessionIds: [target] }, { ...body, approved: true }, { action: 'restore', sessionIds: [target], archiveScope: 'leaf' },
  { ...body, activityBefore: 123 },
  { ...body, sessionIds: [target, target] }, { ...body, sessionIds: [''] }])('checks fields and IDs', async data => {
  expect((await post(data, owner)).status).toBe(400);
  expect(approve).not.toHaveBeenCalled();
});

it('requires an owner decision for the exact action and target list', async () => {
  expect((await post(body, owner)).status).toBe(403);
  expect(approve).toHaveBeenCalledWith('archive', [target], undefined, undefined);
  expect(run).not.toHaveBeenCalled();
});

it('refuses browser origins and oversized batches before requesting approval', async () => {
  expect((await post(body, owner, { Origin: 'https://example.invalid' })).status).toBe(403);
  expect((await post({ action: 'delete', sessionIds: Array.from({ length: 501 }, () => randomUUID()) }, owner)).status).toBe(400);
  expect(approve).not.toHaveBeenCalled();
});

it('returns per-item results, including errors, in order', async () => {
  const next = randomUUID();
  approve.mockResolvedValueOnce(true);
  run.mockRejectedValueOnce(new Error('Session not found'));
  const res = await post({ action: 'restore', sessionIds: [target, next] }, owner);
  expect(await res.json()).toEqual({ results: [
    { sessionId: target, error: 'Session not found' }, { sessionId: next, ok: true }
  ] });
  expect(run.mock.calls).toEqual([['restore', target], ['restore', next]]);
});

const rows = async () => (await readFile(logPath(), 'utf8')).trim().split('\n').map(line => JSON.parse(line));

it('logs each approved item and its title before deletion, including failed items', async () => {
  const missing = randomUUID();
  titles.set(target, 'Throwaway title');
  approve.mockResolvedValueOnce(true);
  run.mockImplementationOnce(async () => { titles.delete(target); }).mockRejectedValueOnce(new Error('Session not found'));
  const ua = 'board/' + 'x'.repeat(400);
  const response = await post({ action: 'delete', sessionIds: [target, missing] }, owner, { 'User-Agent': ua });
  expect(response.status).toBe(200);
  const entries = await rows();
  expect(entries.map(e => [e.sessionId, e.action, e.title, e.result])).toEqual([
    [target, 'delete', 'Throwaway title', 'started'], [target, 'delete', 'Throwaway title', 'succeeded'],
    [missing, 'delete', null, 'started'], [missing, 'delete', null, 'failed'],
  ]);
  expect(entries.every(e => Number.isFinite(Date.parse(e.time)) && e.userAgent === ua.slice(0, 256))).toBe(true);
  expect(new Set(entries.map(e => e.requestId)).size).toBe(1);
  expect((await stat(logPath())).mode & 0o777).toBe(0o600);
});

it('records each declined item without leaking bearer credentials', async () => {
  const another = randomUUID();
  titles.set(target, 'Example ' + owner);
  const response = await post({ action: 'restore', sessionIds: [target, another] }, owner, { 'User-Agent': 'tool Bearer ' + owner });
  expect(response.status).toBe(403);
  expect((await rows()).map(e => [e.sessionId, e.result])).toEqual([[target, 'declined'], [another, 'declined']]);
  expect(await readFile(logPath(), 'utf8')).not.toContain(owner);
  expect(run).not.toHaveBeenCalled();
});

it('refuses mutation if its audit file cannot be opened privately', async () => {
  const other = join(dir, 'other');
  await writeFile(other, 'untouched', { mode: 0o600 });
  await symlink(other, logPath());
  approve.mockResolvedValueOnce(true);
  const response = await post(body, owner);
  expect(JSON.stringify(await response.json())).toContain('Audit unavailable');
  expect(run).not.toHaveBeenCalled();
  expect(await readFile(other, 'utf8')).toBe('untouched');
});

it('reports a missing final receipt after a change and stops the rest of the batch', async () => {
  const next = randomUUID();
  approve.mockResolvedValueOnce(true);
  run.mockImplementationOnce(async () => {
    await rename(logPath(), join(dir, 'prior.jsonl'));
    await mkdir(logPath());
  });
  const response = await post({ action: 'archive', sessionIds: [target, next] }, owner);
  const result = await response.json();
  expect(result.results[0].error).toMatch(/applied.*audit/i);
  expect(result.results[1].error).toMatch(/not attempted/i);
  expect(run.mock.calls).toEqual([['archive', target]]);
  expect(JSON.parse((await readFile(join(dir, 'prior.jsonl'), 'utf8')).trim()).result).toBe('started');
});
