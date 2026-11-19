// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ACCOUNT_ID,
  normalizeAgentAccounts,
  resolveAccount,
  resolveAgentDefaults,
  type AgentAccount,
} from '../agentAccounts';

const work: AgentAccount = { id: 'work', provider: 'claude-code', label: 'Work', configDir: '/Users/m/.claude-work' };
const codex: AgentAccount = { id: 'codex-2', provider: 'openai-codex', label: 'Codex 2', configDir: '/Users/m/.codex-2' };
const cursor: AgentAccount = { id: 'cursor-2', provider: 'cursor-agent', label: 'Cursor 2' };

describe('normalizeAgentAccounts', () => {
  it('treats absent or malformed persisted state as no accounts', () => {
    expect(normalizeAgentAccounts(undefined)).toEqual([]);
    expect(normalizeAgentAccounts('nope')).toEqual([]);
    expect(normalizeAgentAccounts([null, 3, {}])).toEqual([]);
  });

  it('keeps valid accounts and drops ones that could silently resolve to the wrong directory', () => {
    const accounts = normalizeAgentAccounts([
      work,
      { ...work, label: 'duplicate id' },
      { ...work, id: DEFAULT_ACCOUNT_ID },
      { ...work, id: 'relative', configDir: '.claude-work' },
      { ...work, id: 'blank', configDir: '   ' },
      { ...work, id: 'other-provider', provider: 'openai' },
      codex,
      { ...cursor, configDir: '/ignored/for/api-key/accounts' },
    ]);
    expect(accounts.map(a => a.id)).toEqual(['work', 'codex-2', 'cursor-2']);
    expect(accounts.find(a => a.id === 'cursor-2')).toEqual(cursor);
  });
});

describe('resolveAccount', () => {
  const accounts = [work, codex, cursor];

  it('maps an unset or default account to the CLI global login', () => {
    expect(resolveAccount(accounts, 'claude-code', undefined)).toEqual({ kind: 'default' });
    expect(resolveAccount(accounts, 'claude-code', DEFAULT_ACCOUNT_ID)).toEqual({ kind: 'default' });
  });

  it('returns the account directory for a stored account', () => {
    expect(resolveAccount(accounts, 'claude-code', 'work')).toEqual({ kind: 'account', account: work });
  });

  it('resolves a Cursor account that has no config directory', () => {
    expect(resolveAccount(accounts, 'cursor-agent', 'cursor-2')).toEqual({ kind: 'account', account: cursor });
  });

  it('reports a deleted account instead of falling back to the global login', () => {
    expect(resolveAccount(accounts, 'claude-code', 'gone')).toEqual({ kind: 'missing', accountId: 'gone' });
  });

  it('does not hand a Codex account to Claude', () => {
    expect(resolveAccount(accounts, 'claude-code', 'codex-2')).toEqual({ kind: 'missing', accountId: 'codex-2' });
  });
});

describe('resolveAgentDefaults', () => {
  const defaultModelForProvider = (provider: string) => `${provider}:standard`;
  const resolve = (overrides: Parameters<typeof resolveAgentDefaults>[0]['overrides']) =>
    resolveAgentDefaults({ globalModel: 'claude-code:opus-1m', overrides, defaultModelForProvider });

  it('uses the global model and no accounts without project overrides', () => {
    expect(resolve(undefined)).toEqual({ model: 'claude-code:opus-1m', projectModel: undefined, accountByProvider: {} });
  });

  it('prefers the project defaultModel over the global model', () => {
    const resolved = resolve({ defaultModel: 'openai-codex:gpt-5.5' });
    expect(resolved.model).toBe('openai-codex:gpt-5.5');
    expect(resolved.projectModel).toBe('openai-codex:gpt-5.5');
  });

  it('falls back to the project default provider and its default model', () => {
    expect(resolve({ defaultProvider: 'openai-codex', providers: { 'openai-codex': { defaultModel: 'gpt-5.5' } } }).model)
      .toBe('openai-codex:gpt-5.5');
    expect(resolve({ defaultProvider: 'openai-codex', providers: { 'openai-codex': { defaultModel: 'openai-codex:gpt-5.5' } } }).model)
      .toBe('openai-codex:gpt-5.5');
    expect(resolve({ defaultProvider: 'openai-codex' }).model).toBe('openai-codex:standard');
  });

  it('carries the project account choice per provider and ignores unknown providers', () => {
    const resolved = resolve({ accountByProvider: { 'claude-code': 'work', openai: 'x' } as Record<string, string> });
    expect(resolved.accountByProvider).toEqual({ 'claude-code': 'work' });
    expect(resolved.model).toBe('claude-code:opus-1m');
  });
});
