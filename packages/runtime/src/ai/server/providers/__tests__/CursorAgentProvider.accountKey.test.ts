// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { BaseAgentProvider } from '../BaseAgentProvider';
import { CursorAgentProvider, interpretCursorKeyCheck } from '../CursorAgentProvider';
import { CursorAgentProtocol } from '../../protocols/CursorAgentProtocol';

async function envSeenByCursor(accountApiKey: string | undefined): Promise<Record<string, string | undefined>> {
  BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' }));
  CursorAgentProvider.setCursorPathLoader(() => process.execPath);
  CursorAgentProvider.setShellEnvironmentLoader(() => ({ CURSOR_API_KEY: 'key_from_shell' }));
  const seen: Array<Record<string, string> | undefined> = [];
  const protocol = new CursorAgentProtocol({
    createChat: async ({ env }) => { seen.push(env); return 'cursor-session'; },
    runNdjson: async function* ({ env }) { seen.push(env); },
  });
  const provider = new CursorAgentProvider({ protocol });
  await provider.initialize({ model: 'cursor-agent:auto', accountApiKey });
  for await (const _ of provider.sendMessage('hi', undefined, 'session-1', undefined, '/tmp')) {
    // drain
  }
  return seen[0] ?? {};
}

afterEach(() => {
  CursorAgentProvider.setCursorPathLoader(null);
  CursorAgentProvider.setShellEnvironmentLoader(null);
  BaseAgentProvider.setTrustChecker(null);
});

describe('Cursor account API key', () => {
  it('runs the turn as the chosen account', async () => {
    expect((await envSeenByCursor('key_work')).CURSOR_API_KEY).toBe('key_work');
  });

  it('never lets a key from the shell stand in for the CLI login', async () => {
    expect((await envSeenByCursor(undefined)).CURSOR_API_KEY).toBeUndefined();
  });
});

describe('interpretCursorKeyCheck', () => {
  it('reads what cursor-agent prints for a rejected and an accepted key', () => {
    const rejected = '\u001b[33m⚠ Warning: The provided API key is invalid.\u001b[0m\nThe API key was loaded from the CURSOR_API_KEY environment variable.';
    expect(interpretCursorKeyCheck(rejected).valid).toBe(false);
    expect(interpretCursorKeyCheck('Available models\n\nauto - Auto (default)').valid).toBe(true);
    expect(interpretCursorKeyCheck('').valid).toBe(false);
  });
});
