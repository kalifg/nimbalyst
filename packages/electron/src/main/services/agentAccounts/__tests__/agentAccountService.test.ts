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
vi.mock('../../../utils/aiSettingsMerge', () => ({
  getAIProviderOverridesWithWorktreeFallback: () => overrides,
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { updateMetadata: (...args: unknown[]) => updateMetadata(...args) },
}));

import { accountConfigDirFor } from '../accountConfigDir';
import {
  addAgentAccount,
  ensureSessionAccount,
  resolveDefaultsForWorkspace,
  sessionAccountConfigDir,
} from '../agentAccountService';

beforeEach(() => {
  accounts = [];
  globalModel = 'claude-code:opus-1m';
  overrides = undefined;
  updateMetadata.mockClear();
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

describe('session accounts', () => {
  const work = { id: 'work', provider: 'claude-code', label: 'Work', configDir: '/Users/m/.claude-work' };

  it('fixes the project default account on the first turn and persists it', async () => {
    accounts = [work];
    overrides = { accountByProvider: { 'claude-code': 'work' } };
    const session = { id: 's1', provider: 'claude-code', workspacePath: '/proj', providerConfig: { maxTokens: 10 } };

    expect(await sessionAccountConfigDir(session)).toBe(work.configDir);
    expect(updateMetadata).toHaveBeenCalledWith('s1', { providerConfig: { maxTokens: 10, accountId: 'work' } });
  });

  it('keeps a stored account when the project default later changes', async () => {
    accounts = [work];
    overrides = { accountByProvider: { 'claude-code': 'other' } };
    const session = { id: 's2', provider: 'claude-code', workspacePath: '/proj', providerConfig: { accountId: 'work' } };

    expect(await sessionAccountConfigDir(session)).toBe(work.configDir);
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  it('records the global login explicitly so a later project default cannot move the session', async () => {
    const session = { id: 's3', provider: 'claude-code', workspacePath: '/proj', providerConfig: undefined };
    expect(await sessionAccountConfigDir(session)).toBeUndefined();
    expect(updateMetadata).toHaveBeenCalledWith('s3', { providerConfig: { accountId: 'default' } });
  });

  it('fails a turn on a deleted account rather than using the global login', async () => {
    const session = { id: 's4', provider: 'claude-code', workspacePath: '/proj', providerConfig: { accountId: 'gone' } };
    await expect(sessionAccountConfigDir(session)).rejects.toThrow(/no longer configured/);
  });

  it('leaves providers without accounts alone', async () => {
    const session = { id: 's5', provider: 'openai', workspacePath: '/proj', providerConfig: undefined };
    expect(await ensureSessionAccount(session)).toBeUndefined();
    expect(accountConfigDirFor('openai', 'x')).toBeUndefined();
    expect(updateMetadata).not.toHaveBeenCalled();
  });
});
