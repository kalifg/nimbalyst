import { PGlite } from '@electric-sql/pglite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import type { HierarchyDatabase } from '../sessionHierarchy';

// Isolated in-memory PostgreSQL fixture; never opens the user's live database.
export const PG_SCHEMA = `CREATE TABLE worktrees (id TEXT PRIMARY KEY, name TEXT, branch TEXT, path TEXT, workspace_id TEXT, is_archived BOOLEAN DEFAULT FALSE);
  CREATE TABLE ai_sessions (
    id TEXT PRIMARY KEY, workspace_id TEXT, file_path TEXT, provider TEXT, model TEXT, title TEXT,
    session_type TEXT DEFAULT 'session', mode TEXT, agent_role TEXT,
    worktree_id TEXT REFERENCES worktrees(id), parent_session_id TEXT REFERENCES ai_sessions(id) ON DELETE SET NULL,
    created_by_session_id TEXT REFERENCES ai_sessions(id) ON DELETE SET NULL,
    document_context JSONB, provider_config JSONB, provider_session_id TEXT, draft_input TEXT,
    metadata JSONB DEFAULT '{}', has_been_named BOOLEAN, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
    branched_from_session_id TEXT, branch_point_message_id INTEGER, branched_at TIMESTAMPTZ,
    is_archived BOOLEAN DEFAULT FALSE, is_pinned BOOLEAN DEFAULT FALSE, status TEXT DEFAULT 'idle', last_activity TIMESTAMPTZ,
    last_read_timestamp TIMESTAMPTZ, last_document_state JSONB
  );
  CREATE TABLE ai_agent_messages (id INTEGER, session_id TEXT, direction TEXT, hidden BOOLEAN);
  CREATE TABLE queued_prompts (id TEXT PRIMARY KEY, session_id TEXT, prompt TEXT, status TEXT);`;

export async function openBackend(backend: 'pglite' | 'sqlite') {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-session-tree-'));
  const raw = backend === 'pglite' ? new PGlite() : new SQLiteDatabase({ dbDir: temporary,
    schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'), sampleRate: 0 });
  if (raw instanceof PGlite) { await raw.waitReady; await raw.exec(PG_SCHEMA); }
  else await raw.initialize();
  const db: HierarchyDatabase = raw instanceof PGlite ? {
    query: (sql, params) => raw.query(sql, params),
    runTransaction: async statements => { await raw.transaction(async tx => {
      for (const statement of statements) {
        const result = await tx.query(statement.sql, statement.params);
        if (statement.expectedRows !== undefined && result.rows.length !== statement.expectedRows) throw new Error('Transaction conflict');
      }
    }); },
  } : raw;
  return { db, close: async () => { await raw.close(); fs.rmSync(temporary, { recursive: true, force: true }); } };
}
