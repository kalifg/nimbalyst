import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { OwnerAction } from './ownerSessionRequests';

type Result = 'started' | 'succeeded' | 'failed' | 'declined' | 'disconnected' | 'authorization-unavailable';

export function createOwnerAudit(directory: string, action: OwnerAction, agent: string, secret: string) {
  const file = join(directory, 'owner-actions.jsonl');
  const requestId = randomUUID();
  const clean = (text: string, limit: number) => text.replaceAll(secret, '[redacted]')
    .replace(/\bBearer\s+[a-z\d._~+/=-]+/gi, 'Bearer [redacted]').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, limit);
  const userAgent = clean(agent, 256);
  return async (id: string, name: string | null, result: Result) => {
    const record = { time: new Date().toISOString(), requestId, action, sessionId: clean(id, 128),
      title: name === null ? null : clean(name, 512), result, userAgent };
    const handle = await open(file, constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT |
      constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 ||
          (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0))) {
        throw new Error('Owner audit requires a private regular file');
      }
      await handle.writeFile(JSON.stringify(record) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
}
