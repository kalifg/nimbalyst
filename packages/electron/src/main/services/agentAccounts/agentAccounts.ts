import path from 'node:path';

export const DEFAULT_ACCOUNT_ID = 'default';

export const ACCOUNT_PROVIDERS = ['claude-code', 'openai-codex', 'cursor-agent'] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];

/**
 * How a provider tells accounts apart. Claude and Codex keep each login in a CLI
 * config directory. Cursor keeps its login in the OS keychain, which a directory
 * cannot relocate, so an extra Cursor account is an API key held in secure storage.
 */
export const ACCOUNT_CREDENTIAL: Record<AccountProvider, 'config-dir' | 'api-key'> = {
  'claude-code': 'config-dir',
  'openai-codex': 'config-dir',
  'cursor-agent': 'api-key',
};

export interface AgentAccount {
  id: string;
  provider: AccountProvider;
  label: string;
  /** Absolute CLI config directory; present exactly when the provider uses config directories. */
  configDir?: string;
}

export type AccountResolution =
  | { kind: 'default' }
  | { kind: 'account'; account: AgentAccount }
  | { kind: 'missing'; accountId: string };

export function isAccountProvider(provider: unknown): provider is AccountProvider {
  return (ACCOUNT_PROVIDERS as readonly unknown[]).includes(provider);
}

export function normalizeAgentAccounts(raw: unknown): AgentAccount[] {
  if (!Array.isArray(raw)) return [];
  const accounts: AgentAccount[] = [];
  const seen = new Set<string>([DEFAULT_ACCOUNT_ID]);
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, provider, label, configDir } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) continue;
    if (!isAccountProvider(provider)) continue;
    const accountLabel = typeof label === 'string' && label.trim() ? label.trim() : id;
    if (ACCOUNT_CREDENTIAL[provider] === 'api-key') {
      seen.add(id);
      accounts.push({ id, provider, label: accountLabel });
      continue;
    }
    // A relative path would resolve against whatever cwd the CLI starts in.
    if (typeof configDir !== 'string' || !path.isAbsolute(configDir.trim())) continue;
    seen.add(id);
    accounts.push({ id, provider, label: accountLabel, configDir: configDir.trim() });
  }
  return accounts;
}

export function resolveAccount(
  accounts: readonly AgentAccount[],
  provider: AccountProvider,
  accountId: string | undefined,
): AccountResolution {
  if (!accountId || accountId === DEFAULT_ACCOUNT_ID) return { kind: 'default' };
  const account = accounts.find(candidate => candidate.id === accountId && candidate.provider === provider);
  return account ? { kind: 'account', account } : { kind: 'missing', accountId };
}

/** The slice of a project's AI overrides that decides the default agent. */
export interface AgentDefaultsOverrides {
  defaultModel?: string;
  defaultProvider?: string;
  providers?: Record<string, { defaultModel?: string } | undefined>;
  accountByProvider?: Record<string, string | undefined>;
}

export interface ResolvedAgentDefaults {
  /** The model new sessions start on: the project's, else the global default. */
  model: string | undefined;
  /** Only the project's own choice, so a consumer can layer it over a global default that changes. */
  projectModel: string | undefined;
  accountByProvider: Partial<Record<AccountProvider, string>>;
}

export function resolveAgentDefaults(input: {
  globalModel: string | undefined;
  overrides: AgentDefaultsOverrides | undefined;
  defaultModelForProvider: (provider: string) => string | undefined;
}): ResolvedAgentDefaults {
  const { globalModel, overrides, defaultModelForProvider } = input;
  const chosenModel = projectModel(overrides, defaultModelForProvider);
  return {
    model: chosenModel ?? globalModel,
    projectModel: chosenModel,
    accountByProvider: projectAccounts(overrides),
  };
}

function projectModel(
  overrides: AgentDefaultsOverrides | undefined,
  defaultModelForProvider: (provider: string) => string | undefined,
): string | undefined {
  if (!overrides) return undefined;
  if (overrides.defaultModel) return overrides.defaultModel;
  const provider = overrides.defaultProvider;
  if (!provider) return undefined;
  const providerModel = overrides.providers?.[provider]?.defaultModel;
  if (!providerModel) return defaultModelForProvider(provider);
  return providerModel.includes(':') ? providerModel : `${provider}:${providerModel}`;
}

function projectAccounts(overrides: AgentDefaultsOverrides | undefined): Partial<Record<AccountProvider, string>> {
  const chosen: Partial<Record<AccountProvider, string>> = {};
  for (const [provider, accountId] of Object.entries(overrides?.accountByProvider ?? {})) {
    if (isAccountProvider(provider) && accountId) chosen[provider] = accountId;
  }
  return chosen;
}
