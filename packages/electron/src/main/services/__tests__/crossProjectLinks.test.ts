// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import {
  DEFAULT_LINK_SEARCH_LIMIT,
  resolveWorkspaceForRemote,
  searchLinkableSessionRows,
  searchLinkableTrackerRows,
} from '../crossProjectLinks';

const GNS = '/src/ChessCom/gns';
const RESEARCH = '/ChessCom/research';
const PRIVATE = '/src/private';
const canAccess = (workspace: string) => workspace !== PRIVATE;

const PGLITE_SCHEMA = `
  CREATE TABLE tracker_items (
    id TEXT PRIMARY KEY, issue_key TEXT, type TEXT NOT NULL, data JSONB NOT NULL,
    workspace TEXT NOT NULL, archived BOOLEAN NOT NULL DEFAULT FALSE,
    deleted_at TIMESTAMPTZ, updated TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    title TEXT GENERATED ALWAYS AS (data->>'title') STORED
  );
  CREATE TABLE ai_sessions (
    id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT 'New conversation', provider TEXT NOT NULL,
    model TEXT, session_type TEXT, workspace_id TEXT NOT NULL, worktree_id TEXT,
    parent_session_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), is_archived BOOLEAN NOT NULL DEFAULT FALSE,
    is_pinned BOOLEAN NOT NULL DEFAULT FALSE, metadata JSONB NOT NULL DEFAULT '{}'
  );
  CREATE TABLE pull_requests (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, remote TEXT NOT NULL, number INTEGER NOT NULL,
    title TEXT NOT NULL, state TEXT NOT NULL, head_ref TEXT NOT NULL, head_sha TEXT NOT NULL,
    base_ref TEXT NOT NULL, raw JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL, fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

type Db = SQLiteDatabase | PGlite;

describe.each(['sqlite', 'pglite'] as const)('cross-project link queries on %s', (backend) => {
  let dir: string;
  let db: Db;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'cross-project-links-'));
    if (backend === 'sqlite') {
      const sqlite = new SQLiteDatabase({
        dbDir: dir,
        schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'),
        sampleRate: 0,
      });
      await sqlite.initialize();
      db = sqlite;
    } else {
      const pglite = new PGlite();
      await pglite.exec(PGLITE_SCHEMA);
      db = pglite;
    }
  });

  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let clock = Date.parse('2026-10-01T00:00:00.000Z');
  const nextTimestamp = () => new Date((clock += 60_000)).toISOString();

  const insertItem = (
    id: string,
    title: string,
    workspace: string,
    extra: { type?: string; issueKey?: string; archived?: boolean; deleted?: boolean } = {},
  ) =>
    db.query(
      `INSERT INTO tracker_items (id, issue_key, type, data, workspace, archived, deleted_at, updated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        extra.issueKey ?? null,
        extra.type ?? 'task',
        JSON.stringify({ title }),
        workspace,
        extra.archived ?? false,
        extra.deleted ? nextTimestamp() : null,
        nextTimestamp(),
      ],
    );

  const insertSession = (
    id: string,
    title: string,
    workspace: string,
    extra: { provider?: string; sessionType?: string; archived?: boolean } = {},
  ) =>
    db.query(
      `INSERT INTO ai_sessions (id, title, provider, session_type, workspace_id, is_archived, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, title, extra.provider ?? 'claude-code', extra.sessionType ?? null, workspace, extra.archived ?? false, nextTimestamp()],
    );

  const trackerIds = async (options: Parameters<typeof searchLinkableTrackerRows>[2]) =>
    (await searchLinkableTrackerRows<{ id: string }>(db, canAccess, options)).map((row) => row.id);

  const sessionIds = async (options: Parameters<typeof searchLinkableSessionRows>[2]) =>
    (await searchLinkableSessionRows<{ id: string }>(db, canAccess, options)).map((row) => row.id);

  it('finds an older task by title even when many newer tasks fill the recent list', async () => {
    await insertItem('reply-old', 'Reply to Josh: recheck gns DM read-state', RESEARCH);
    for (let i = 0; i < DEFAULT_LINK_SEARCH_LIMIT + 5; i++) {
      await insertItem(`newer-${i}`, `Review chess#${i}`, RESEARCH);
    }

    const recent = await trackerIds({});
    expect(recent).toHaveLength(DEFAULT_LINK_SEARCH_LIMIT);
    expect(recent[0]).toBe(`newer-${DEFAULT_LINK_SEARCH_LIMIT + 4}`);
    expect(recent).not.toContain('reply-old');

    expect(await trackerIds({ query: 'REPLY TO' })).toEqual(['reply-old']);
  });

  it('offers only live, linkable tasks from projects the caller may see', async () => {
    await insertItem('gns-task', 'Ship the gns fix', GNS, { issueKey: 'GNS-7' });
    await insertItem('research-task', 'Write up findings', RESEARCH);
    await insertItem('private-task', 'Ship the private fix', PRIVATE);
    await insertItem('archived-task', 'Ship the archived fix', GNS, { archived: true });
    await insertItem('deleted-task', 'Ship the deleted fix', GNS, { deleted: true });
    await insertItem('pr-row', 'Ship it (PR)', GNS, { type: 'github-pr' });
    await insertItem('linked-task', 'Ship the linked fix', GNS);

    expect(await trackerIds({ query: 'ship', excludeIds: ['linked-task'] })).toEqual(['gns-task']);
    expect(await trackerIds({ query: 'gns-7' })).toEqual(['gns-task']);
    expect(await trackerIds({ query: 'research' })).toEqual(['research-task']);
    // LIKE wildcards in the query are literal text, not patterns.
    expect(await trackerIds({ query: '%' })).toEqual([]);
    expect(await trackerIds({ query: 'ship_the' })).toEqual([]);
  });

  it('searches sessions the same way, leaving out archived sessions and workstreams', async () => {
    await insertSession('old-session', 'Reply to Josh about the stack', RESEARCH, { provider: 'codex' });
    for (let i = 0; i < DEFAULT_LINK_SEARCH_LIMIT + 5; i++) {
      await insertSession(`newer-session-${i}`, `PR review ${i}`, GNS);
    }
    await insertSession('archived-session', 'Reply to archived', RESEARCH, { archived: true });
    await insertSession('workstream', 'Reply to workstream', RESEARCH, { sessionType: 'workstream' });
    await insertSession('private-session', 'Reply to private', PRIVATE);

    expect(await sessionIds({ query: 'reply to' })).toEqual(['old-session']);
    expect(await sessionIds({ query: 'codex' })).toEqual(['old-session']);
    expect(await sessionIds({})).toHaveLength(DEFAULT_LINK_SEARCH_LIMIT);
  });

  it('resolves the project that lists a remote, preferring the caller and then the freshest', async () => {
    const insertPr = (id: string, workspace: string, remote: string) => {
      const at = nextTimestamp();
      return db.query(
        `INSERT INTO pull_requests
           (id, workspace_id, remote, number, title, state, head_ref, head_sha, base_ref, raw, created_at, updated_at, fetched_at)
         VALUES ($1, $2, $3, 1, 'PR', 'open', 'head', 'sha', 'main', '{}', $4, $4, $4)`,
        [id, workspace, remote, at],
      );
    };
    await insertPr('a', '/src/chess-dev', 'ChessCom/chess');
    await insertPr('b', RESEARCH, 'ChessCom/chess');
    await insertPr('c', PRIVATE, 'ChessCom/holo');

    const usable = (workspace: string) => canAccess(workspace);
    expect(await resolveWorkspaceForRemote(db, GNS, 'chesscom/chess', usable)).toBe(RESEARCH);
    expect(await resolveWorkspaceForRemote(db, '/src/chess-dev', 'chesscom/chess', usable)).toBe('/src/chess-dev');
    expect(await resolveWorkspaceForRemote(db, GNS, 'chesscom/holo', usable)).toBeNull();
  });
});
