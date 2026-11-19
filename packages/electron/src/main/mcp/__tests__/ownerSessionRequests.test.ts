// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateMcpAuthToken } from '../mcpAuth';
import { handleOwnerSessionRequest } from '../ownerSessionRequests';

const owner = 'unit-owner-token';
const target = randomUUID();
const body = { action: 'archive', sessionIds: [target] };
const approve = vi.fn(async () => false);
const run = vi.fn(async (_action: string, _id: string) => {});
const server = createServer((req, res) => void handleOwnerSessionRequest(req, res, owner, approve, run));
let url: string;
beforeEach(async () => {
  vi.clearAllMocks();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/owner/sessions';
});
afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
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
