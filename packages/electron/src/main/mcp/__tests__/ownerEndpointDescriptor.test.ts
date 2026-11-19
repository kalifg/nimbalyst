// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeOwnerEndpointDescriptor, writeOwnerEndpointDescriptor } from '../mcpEndpointDescriptor';

const { getPath } = vi.hoisted(() => ({ getPath: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath } }));
vi.mock('../../utils/logger', () => ({ logger: { mcp: { info: vi.fn(), error: vi.fn() } } }));

describe('owner endpoint discovery', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nim-owner-'));
    getPath.mockReturnValue(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('publishes private credentials and leaves no descriptor after shutdown', () => {
    const file = join(dir, 'owner-endpoint.json');
    writeFileSync(file, 'stale', { mode: 0o644 });
    const oldInode = statSync(file).ino;
    writeOwnerEndpointDescriptor({ port: 3486, token: 'test-transport-token' });
    expect(statSync(file).ino).not.toBe(oldInode);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      pid: process.pid, port: 3486, token: 'test-transport-token'
    });
    expect(readdirSync(dir)).toEqual(['owner-endpoint.json']);
    removeOwnerEndpointDescriptor();
    expect(readdirSync(dir)).toEqual([]);
  });
});
