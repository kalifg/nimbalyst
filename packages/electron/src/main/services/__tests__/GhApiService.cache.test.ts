// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it, vi } from 'vitest';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { GhApiService } from '../GhApiService';
import { createPullRequestsStore } from '../PullRequestsStore';

const remote = 'ChessCom/chess';
const payload = {
  number: 42, title: 'Review this PR', state: 'open', draft: false,
  head: { ref: 'feature', sha: 'abc' }, base: { ref: 'main' },
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-02T00:00:00Z',
};

// Isolated fixtures only: no access to the running application's database.
async function withDatabase(backend: 'sqlite' | 'pglite', run: (store: ReturnType<typeof createPullRequestsStore>) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-cache-test-'));
  const db = backend === 'sqlite'
    ? new SQLiteDatabase({ dbDir: dir, schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'), sampleRate: 0 })
    : new PGlite();
  try {
    if (db instanceof PGlite) {
      // Exercise the actual PostgreSQL PR cache schema used by the worker.
      const worker = fs.readFileSync(path.resolve(__dirname, '../../database/worker.js'), 'utf8');
      const start = worker.indexOf('CREATE TABLE IF NOT EXISTS pull_requests (');
      const end = worker.indexOf('`', start);
      await db.exec(worker.slice(start, end));
      for (const table of ['pull_request_files', 'pull_request_commits', 'pull_request_checks']) {
        const offset = worker.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`);
        await db.exec(worker.slice(offset, worker.indexOf('`', offset)));
      }
    } else {
      await db.initialize();
    }
    await run(createPullRequestsStore(db));
  } finally {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mockGithub(service: GhApiService) {
  return vi.spyOn(service as unknown as { ghApi(args: string[]): Promise<string> }, 'ghApi')
    .mockImplementation(async (args) => {
      const endpoint = args[1];
      if (endpoint === 'graphql') return JSON.stringify({ data: { repository: {} } });
      if (endpoint.includes('/files?')) return JSON.stringify([{ filename: 'file.ts', status: 'modified', additions: 1, deletions: 0 }]);
      if (endpoint.includes('/commits?')) return JSON.stringify([{ sha: 'abc', commit: { message: 'change', author: { date: payload.created_at } } }]);
      if (endpoint.endsWith('/commits/abc')) return JSON.stringify({ stats: { additions: 1, deletions: 0 } });
      if (endpoint.includes('/check-runs?')) return JSON.stringify({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] });
      if (endpoint.endsWith('/status')) return JSON.stringify({ statuses: [] });
      return JSON.stringify(endpoint.includes('/pulls?') ? [payload] : payload);
    });
}

describe('PR cache across workspaces', () => {
  it.each(['sqlite', 'pglite'] as const)('%s preserves legacy IDs and isolates PRs and their details', async (backend) => {
    await withDatabase(backend, async (store) => {
      const service = new GhApiService(store);
      mockGithub(service);
      const original = await service.getPullRequest('/research', remote, 42);
      // Seed the pre-fix ID independently of the service's current ID generation.
      await store.deleteByNumber('/research', remote, 42);
      await store.upsertOne({ ...original, id: 'pr_ChessCom_chess_42' });
      const first = (await service.listPullRequests('/research', remote))[0];
      const second = (await service.listPullRequests('/chess-dev', remote))[0];
      expect(first.id).toBe('pr_ChessCom_chess_42');
      expect(second.id).not.toBe(first.id);
      for (const row of [first, second]) {
        expect((await service.getPullRequest(row.workspaceId, remote, 42)).id).toBe(row.id);
        expect((await service.getPullRequestFiles(row.workspaceId, remote, 42))[0].prId).toBe(row.id);
        expect((await service.getPullRequestCommits(row.workspaceId, remote, 42))[0].prId).toBe(row.id);
        expect((await service.getPullRequestChecks(row.workspaceId, remote, 42))[0].prId).toBe(row.id);
      }
      await store.deleteByNumber('/chess-dev', remote, 42);
      expect(await store.getFiles(first.id)).toHaveLength(1);
      expect(await store.getCommits(first.id)).toHaveLength(1);
      expect(await store.getChecks(first.id)).toHaveLength(1);
    });
  });

  it('shares concurrent list requests and lets a poll notification reuse the completed result', async () => {
    await withDatabase('sqlite', async (store) => {
      const service = new GhApiService(store);
      const request = mockGithub(service);
      const [first, second] = await Promise.all([
        service.listPullRequests('/research', remote),
        service.listPullRequests('/research', remote),
      ]);
      expect(second).toEqual(first);
      expect(request.mock.calls.filter(([args]) => args[1].includes('/pulls?'))).toHaveLength(1);
      request.mockClear();
      expect(await service.listPullRequests('/research', remote, { preferCached: true })).toEqual(first);
      expect(request).not.toHaveBeenCalled();
      await service.listPullRequests('/chess-dev', remote);
      expect(request).toHaveBeenCalled();
      await service.getPullRequest('/research', remote, 42, { noCache: true });
      request.mockClear();
      await service.listPullRequests('/research', remote, { preferCached: true });
      expect(request.mock.calls.some(([args]) => args[1].includes('/pulls?'))).toBe(true);
      request.mockRejectedValueOnce(new Error('GitHub unavailable'));
      await expect(service.listPullRequests('/research', remote)).rejects.toThrow('GitHub unavailable');
      await expect(service.listPullRequests('/research', remote)).resolves.toHaveLength(1);
    });
  });

  it('reads the persisted cache without GitHub and keeps remotes separate', async () => {
    await withDatabase('sqlite', async (store) => {
      const service = new GhApiService(store);
      mockGithub(service);
      await service.listPullRequests('/research', remote);
      await service.listPullRequests('/research', 'other/repo');
      const restarted = new GhApiService(store);
      const request = mockGithub(restarted);
      expect(await restarted.listPullRequests('/research', remote, { cacheOnly: true }))
        .toEqual([expect.objectContaining({ remote })]);
      // A search result cannot be reconstructed from the unfiltered PR cache.
      expect(await restarted.listPullRequests('/research', remote, { cacheOnly: true, awaitingMyReview: true })).toEqual([]);
      expect(request).not.toHaveBeenCalled();
    });
  });

  it('loads review-search pages and activity batches with bounded parallel requests', async () => {
    await withDatabase('sqlite', async (store) => {
      const service = new GhApiService(store);
      let activeDetails = 0;
      let activeActivity = 0;
      let maxDetails = 0;
      let maxActivity = 0;
      const numbers = Array.from({ length: 151 }, (_, i) => i + 1);
      mockGithub(service).mockImplementation(async (args) => {
        const endpoint = args[1];
        if (endpoint.startsWith('search/')) {
          return [numbers.slice(0, 100), numbers.slice(100)]
            .map(page => JSON.stringify({ items: page.map(number => ({ number })) })).join('\n');
        }
        if (endpoint === 'graphql') {
          maxActivity = Math.max(maxActivity, ++activeActivity);
          await new Promise(resolve => setTimeout(resolve, 1));
          activeActivity--;
          return JSON.stringify({ data: { repository: {} } });
        }
        maxDetails = Math.max(maxDetails, ++activeDetails);
        await new Promise(resolve => setTimeout(resolve, 1));
        activeDetails--;
        return JSON.stringify({ ...payload, number: Number(endpoint.split('/').at(-1)) });
      });
      const rows = await service.listPullRequests('/research', remote, { awaitingMyReview: true });
      expect(rows.map(row => row.number)).toEqual(numbers);
      expect(maxDetails).toBeGreaterThan(1);
      expect(maxDetails).toBeLessThanOrEqual(5);
      expect(maxActivity).toBeGreaterThan(1);
      expect(maxActivity).toBeLessThanOrEqual(3);
    });
  });
});
