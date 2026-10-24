import path from 'node:path';

export const DEFAULT_ACCOUNT_ID = 'default';

export const ACCOUNT_PROVIDERS = ['claude-code', 'openai-codex'] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];

/** The CLI setting that points a provider at one account's credentials and history. */
export const ACCOUNT_ENV_VAR: Record<AccountProvider, 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'> = {
  'claude-code': 'CLAUDE_CONFIG_DIR',
  'openai-codex': 'CODEX_HOME',
};

export interface AgentAccount {
  id: string;
  provider: AccountProvider;
  label: string;
  configDir: string;
}

export type AccountResolution =
  | { kind: 'default' }
  | { kind: 'account'; configDir: string }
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
    // A relative path would resolve against whatever cwd the CLI starts in.
    if (typeof configDir !== 'string' || !path.isAbsolute(configDir.trim())) continue;
    seen.add(id);
    accounts.push({
      id,
      provider,
      label: typeof label === 'string' && label.trim() ? label.trim() : id,
      configDir: configDir.trim(),
    });
  }
  return accounts;
}

export function resolveAccountConfigDir(
  accounts: readonly AgentAccount[],
  provider: AccountProvider,
  accountId: string | undefined,
): AccountResolution {
  if (!accountId || accountId === DEFAULT_ACCOUNT_ID) return { kind: 'default' };
  const account = accounts.find(candidate => candidate.id === accountId && candidate.provider === provider);
  return account ? { kind: 'account', configDir: account.configDir } : { kind: 'missing', accountId };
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
