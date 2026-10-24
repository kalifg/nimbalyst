// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const sent: Array<[string, unknown]> = [];
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (c: string, p: unknown) => sent.push([c, p]) } }] },
}));
vi.mock('../shellEnvironment', () => ({ getEnhancedPath: () => '/usr/bin' }));
vi.mock('../../utils/logger', () => ({ logger: { main: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } } }));

import { codexAuthService, codexAuthServiceFor } from '../CodexAuthService';

describe('codexAuthServiceFor', () => {
  it('manages the global login without a dir and keeps one instance per account dir', () => {
    expect(codexAuthServiceFor(undefined)).toBe(codexAuthService);
    const first = codexAuthServiceFor('/accounts/codex-2');
    expect(first).not.toBe(codexAuthService);
    expect(codexAuthServiceFor('/accounts/codex-2')).toBe(first);
    expect(codexAuthServiceFor('/accounts/codex-3')).not.toBe(first);
  });

  it('starts an account child under its CODEX_HOME and the global child under the ambient one', () => {
    const accountEnv = (codexAuthServiceFor('/accounts/codex-2') as any).buildEnv('/bin/codex');
    const globalEnv = (codexAuthService as any).buildEnv('/bin/codex');
    expect(accountEnv.CODEX_HOME).toBe('/accounts/codex-2');
    expect(globalEnv.CODEX_HOME).toBe(process.env.CODEX_HOME);
  });

  it('keeps an account instance out of the global sign-in events the settings UI listens to', () => {
    sent.length = 0;
    (codexAuthServiceFor('/accounts/codex-2') as any).broadcast('openai-codex:auth-updated', {});
    expect(sent).toEqual([]);
    (codexAuthService as any).broadcast('openai-codex:auth-updated', {});
    expect(sent).toHaveLength(1);
  });
});
