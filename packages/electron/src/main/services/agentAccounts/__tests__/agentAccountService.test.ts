// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

let accounts: unknown[] = [];
let globalModel: string | undefined;
let overrides: Record<string, unknown> | undefined;
const updateMetadata = vi.fn(async (..._args: unknown[]) => {});

vi.mock('../../../utils/store', () => ({
  getAgentAccounts: () => accounts,
  saveAgentAccounts: (next: unknown[]) => { accounts = next; },
  getDefaultAIModel: () => globalModel,
}));
const secrets = new Map<string, string>();
vi.mock('../accountSecrets', () => ({
  setAccountSecret: (id: string, secret: string) => { secrets.set(id, secret); },
  getAccountSecret: (id: string) => secrets.get(id),
  deleteAccountSecret: (id: string) => { secrets.delete(id); },
}));
vi.mock('../../../utils/aiSettingsMerge', () => ({
  getAIProviderOverridesWithWorktreeFallback: () => overrides,
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { updateMetadata: (...args: unknown[]) => updateMetadata(...args) },
}));

import { accountConfigDirFor } from '../accountLookup';
import {
  addAgentAccount,
  removeAgentAccount,
  ensureSessionAccount,
  resolveDefaultsForWorkspace,
  sessionAccountRuntime,
} from '../agentAccountService';

beforeEach(() => {
  accounts = [];
  globalModel = 'claude-code:opus-1m';
  overrides = undefined;
  updateMetadata.mockClear();
  secrets.clear();
});

describe('addAgentAccount', () => {
  it('rejects a relative config dir instead of storing an account that cannot resolve', () => {
    expect(() => addAgentAccount({ provider: 'claude-code', label: 'Work', configDir: '.claude-work' })).toThrow(/absolute/);
    expect(accounts).toEqual([]);
  });

  it('stores an account for a supported provider only', () => {
    const account = addAgentAccount({ provider: 'claude-code', label: ' Work ', configDir: '/Users/m/.claude-work' });
    expect(accounts).toEqual([account]);
    expect(account.label).toBe('Work');
    expect(() => addAgentAccount({ provider: 'openai', label: 'x', configDir: '/x' })).toThrow(/not supported/);
  });
});

describe('resolveDefaultsForWorkspace', () => {
  it('lets the project win over the global default model and account', () => {
    overrides = { defaultProvider: 'openai-codex', accountByProvider: { 'openai-codex': 'codex-2' } };
    const resolved = resolveDefaultsForWorkspace('/proj');
    expect(resolved.model?.startsWith('openai-codex:')).toBe(true);
    expect(resolved.accountByProvider).toEqual({ 'openai-codex': 'codex-2' });
  });
});

describe('Cursor API-key accounts', () => {
  it('keeps the key in secure storage, not in the account list', () => {
    const account = addAgentAccount({ provider: 'cursor-agent', label: 'Personal', apiKey: ' key_abc ' });

    expect(accounts).toEqual([account]);
    expect(JSON.stringify(accounts)).not.toContain('key_abc');
    expect(secrets.get(account.id)).toBe('key_abc');
  });

  it('requires a key, and forgets it when the account is removed', () => {
    expect(() => addAgentAccount({ provider: 'cursor-agent', label: 'Personal' })).toThrow(/API key is required/);
    const account = addAgentAccount({ provider: 'cursor-agent', label: 'Personal', apiKey: 'key_abc' });
    removeAgentAccount(account.id);
    expect(accounts).toEqual([]);
    expect(secrets.size).toBe(0);
  });

  it('hands a session its account key and fails clearly when the key is unavailable', async () => {
    const account = addAgentAccount({ provider: 'cursor-agent', label: 'Personal', apiKey: 'key_abc' });
    const session = { id: 's6', provider: 'cursor-agent', workspacePath: '/proj', providerConfig: { accountId: account.id } };

    expect(await sessionAccountRuntime(session)).toEqual({ accountApiKey: 'key_abc' });

    secrets.clear();
    await expect(sessionAccountRuntime(session)).rejects.toThrow(/unavailable/);
  });
});

describe('session accounts', () => {
  const work = { id: 'work', provider: 'claude-code', label: 'Work', configDir: '/Users/m/.claude-work' };

  it('fixes the project default account on the first turn and persists it', async () => {
    accounts = [work];
    overrides = { accountByProvider: { 'claude-code': 'work' } };
    const session = { id: 's1', provider: 'claude-code', workspacePath: '/proj', providerConfig: { maxTokens: 10 } };

    expect((await sessionAccountRuntime(session)).accountConfigDir).toBe(work.configDir);
    expect(updateMetadata).toHaveBeenCalledWith('s1', { providerConfig: { maxTokens: 10, accountId: 'work' } });
  });

  it('keeps a stored account when the project default later changes', async () => {
    accounts = [work];
    overrides = { accountByProvider: { 'claude-code': 'other' } };
    const session = { id: 's2', provider: 'claude-code', workspacePath: '/proj', providerConfig: { accountId: 'work' } };

    expect((await sessionAccountRuntime(session)).accountConfigDir).toBe(work.configDir);
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  it('records the global login explicitly so a later project default cannot move the session', async () => {
    const session = { id: 's3', provider: 'claude-code', workspacePath: '/proj', providerConfig: undefined };
    expect(await sessionAccountRuntime(session)).toEqual({});
    expect(updateMetadata).toHaveBeenCalledWith('s3', { providerConfig: { accountId: 'default' } });
  });

  it('fails a turn on a deleted account rather than using the global login', async () => {
    const session = { id: 's4', provider: 'claude-code', workspacePath: '/proj', providerConfig: { accountId: 'gone' } };
    await expect(sessionAccountRuntime(session)).rejects.toThrow(/no longer configured/);
  });

  it('leaves providers without accounts alone', async () => {
    const session = { id: 's5', provider: 'openai', workspacePath: '/proj', providerConfig: undefined };
    expect(await ensureSessionAccount(session)).toBeUndefined();
    expect(accountConfigDirFor('openai', 'x')).toBeUndefined();
    expect(updateMetadata).not.toHaveBeenCalled();
  });
});
