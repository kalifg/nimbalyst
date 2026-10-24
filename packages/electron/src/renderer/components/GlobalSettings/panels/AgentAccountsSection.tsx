import React, { useCallback, useEffect, useState } from 'react';

type AccountProvider = 'claude-code' | 'openai-codex' | 'cursor-agent';

interface AgentAccount {
  id: string;
  provider: AccountProvider;
  label: string;
  /** Claude and Codex accounts; Cursor accounts hold an API key in secure storage instead. */
  configDir?: string;
}

interface AgentAccountsSectionProps {
  provider: AccountProvider;
  workspacePath?: string;
}

const PROVIDER_COPY: Record<AccountProvider, { product: string; configDirHint: string; loginHint: string; usesApiKey?: boolean }> = {
  'claude-code': {
    product: 'Claude',
    configDirHint: '/Users/you/.claude-work',
    loginHint: 'Opens Terminal against this account. Type /login to sign in.',
  },
  'openai-codex': {
    product: 'Codex',
    configDirHint: '/Users/you/.codex-work',
    loginHint: 'Opens the ChatGPT sign-in in your browser for this account.',
  },
  'cursor-agent': {
    product: 'Cursor',
    configDirHint: '',
    loginHint: 'Cursor keeps its browser login in the system keychain, so extra accounts use an API key from that account. Keys are kept in secure storage.',
    usesApiKey: true,
  },
};

async function checkAccount(provider: AccountProvider, accountId: string): Promise<string> {
  if (provider === 'cursor-agent') {
    const result = await window.electronAPI.invoke('agent-accounts:check-cursor', accountId);
    return result?.message ?? 'Unknown';
  }
  if (provider === 'claude-code') {
    const status = await window.electronAPI.invoke('claude-code:check-login', accountId);
    if (status?.isLoggedIn) return `Signed in${status.email ? ` as ${status.email}` : ''}`;
    return status?.error ? `Not signed in: ${status.error}` : 'Not signed in';
  }
  const status = await window.electronAPI.invoke('openai-codex:check-login', accountId);
  return status?.error ? `Not signed in: ${status.error}` : status?.message ?? 'Unknown';
}

async function loginAccount(provider: AccountProvider, accountId: string, workspacePath?: string): Promise<string | null> {
  if (provider === 'claude-code') {
    const result = await window.electronAPI.invoke('claude-code:login', workspacePath, accountId);
    return result?.message ?? null;
  }
  const result = await window.electronAPI.invoke('openai-codex:login-chatgpt', accountId);
  return result?.success ? 'Finish signing in in your browser, then check status.' : result?.error ?? 'Login failed';
}

/**
 * Extra logins for one provider. Each account is a separate CLI config directory;
 * projects choose which account their new sessions run under in Project Settings.
 */
export function AgentAccountsSection({ provider, workspacePath }: AgentAccountsSectionProps) {
  const copy = PROVIDER_COPY[provider];
  const [accounts, setAccounts] = useState<AgentAccount[]>([]);
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [label, setLabel] = useState('');
  const [configDir, setConfigDir] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const all: AgentAccount[] = await window.electronAPI.invoke('agent-accounts:list');
    setAccounts(all.filter(account => account.provider === provider));
  }, [provider]);

  useEffect(() => {
    reload().catch(err => setError(String(err?.message ?? err)));
  }, [reload]);

  const runForAccount = async (accountId: string, action: () => Promise<string | null>) => {
    try {
      const message = await action();
      if (message) setMessages(previous => ({ ...previous, [accountId]: message }));
    } catch (err: any) {
      setMessages(previous => ({ ...previous, [accountId]: String(err?.message ?? err) }));
    }
  };

  const handleAdd = async () => {
    setError(null);
    try {
      await window.electronAPI.invoke(
        'agent-accounts:add',
        copy.usesApiKey ? { provider, label, apiKey } : { provider, label, configDir },
      );
      setLabel('');
      setConfigDir('');
      setApiKey('');
      await reload();
    } catch (err: any) {
      setError(String(err?.message ?? err));
    }
  };

  const handleRemove = async (accountId: string) => {
    await window.electronAPI.invoke('agent-accounts:remove', accountId);
    await reload();
  };

  return (
    <div
      data-testid={`agent-accounts-${provider}`}
      className="agent-accounts-section provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]"
    >
      <h4 className="provider-panel-section-title text-base font-semibold mb-2 text-[var(--nim-text)]">
        Additional {copy.product} accounts
      </h4>
      <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-3">
        {copy.usesApiKey ? `Each extra account is a ${copy.product} API key.` : `Each account is its own ${copy.product} config directory.`} The login above stays the default; choose an account per
        project in Project Settings &gt; AI Providers. A session keeps the account it started with.
      </p>

      {accounts.map(account => (
        <div
          key={account.id}
          data-testid={`agent-account-${account.id}`}
          className="agent-account-row mb-2 p-3 rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)]"
        >
          <div className="flex items-center gap-3 justify-between">
            <div className="flex flex-col min-w-0">
              <span className="text-sm font-medium text-[var(--nim-text)]">{account.label}</span>
              <span className="text-[11px] font-mono text-[var(--nim-text-faint)] truncate">
                {account.configDir ?? 'API key'}
              </span>
            </div>
            <div className="flex gap-2 shrink-0">
              <button
                className="nim-btn-secondary"
                onClick={() => runForAccount(account.id, () => checkAccount(provider, account.id))}
              >
                Check
              </button>
              {!copy.usesApiKey && (
                <button
                  className="nim-btn-secondary"
                  onClick={() => runForAccount(account.id, () => loginAccount(provider, account.id, workspacePath))}
                >
                  Log in
                </button>
              )}
              <button className="nim-btn-secondary" onClick={() => handleRemove(account.id)}>
                Remove
              </button>
            </div>
          </div>
          {messages[account.id] && (
            <p className="text-xs mt-2 text-[var(--nim-text-muted)]">{messages[account.id]}</p>
          )}
        </div>
      ))}

      <div className="agent-account-add flex gap-2 items-center mt-3">
        <input
          type="text"
          value={label}
          onChange={event => setLabel(event.target.value)}
          placeholder="Name (Work)"
          data-testid={`agent-account-label-${provider}`}
          className="w-40 py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
        />
        {copy.usesApiKey ? (
          <input
            type="password"
            value={apiKey}
            onChange={event => setApiKey(event.target.value)}
            placeholder="API key"
            data-testid={`agent-account-key-${provider}`}
            className="flex-1 py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]"
          />
        ) : (
          <input
            type="text"
            value={configDir}
            onChange={event => setConfigDir(event.target.value)}
            placeholder={copy.configDirHint}
            data-testid={`agent-account-dir-${provider}`}
            className="flex-1 py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]"
          />
        )}
        <button
          className="nim-btn-primary"
          onClick={handleAdd}
          disabled={!label.trim() || !(copy.usesApiKey ? apiKey.trim() : configDir.trim())}
        >
          Add account
        </button>
      </div>
      <p className="text-[11px] leading-relaxed text-[var(--nim-text-faint)] mt-2">{copy.loginHint}</p>
      {error && <p className="text-xs mt-2 text-[var(--nim-error)]">{error}</p>}
    </div>
  );
}
