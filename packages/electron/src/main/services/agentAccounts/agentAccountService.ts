import { randomUUID } from 'node:crypto';
import { ModelIdentifier, type AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getAgentAccounts, getDefaultAIModel, saveAgentAccounts } from '../../utils/store';
import { accountFor } from './accountLookup';
import { deleteAccountSecret, getAccountSecret, setAccountSecret } from './accountSecrets';
import { getAIProviderOverridesWithWorktreeFallback } from '../../utils/aiSettingsMerge';
import {
  DEFAULT_ACCOUNT_ID,
  ACCOUNT_CREDENTIAL,
  isAccountProvider,
  normalizeAgentAccounts,
  resolveAgentDefaults,
  type AgentAccount,
  type ResolvedAgentDefaults,
} from './agentAccounts';

export function listAgentAccounts(): AgentAccount[] {
  return getAgentAccounts();
}

export function addAgentAccount(input: {
  provider: string;
  label: string;
  configDir?: string;
  apiKey?: string;
}): AgentAccount {
  if (!isAccountProvider(input.provider)) throw new Error(`Accounts are not supported for provider "${input.provider}"`);
  const label = input.label.trim();
  if (!label) throw new Error('Account name is required');
  const usesApiKey = ACCOUNT_CREDENTIAL[input.provider] === 'api-key';
  const apiKey = input.apiKey?.trim();
  if (usesApiKey && !apiKey) throw new Error('API key is required');
  const account: AgentAccount = {
    id: randomUUID(),
    provider: input.provider,
    label,
    ...(usesApiKey ? {} : { configDir: input.configDir?.trim() }),
  };
  if (normalizeAgentAccounts([account]).length === 0) throw new Error('Config directory must be an absolute path');
  if (usesApiKey) setAccountSecret(account.id, apiKey!);
  try {
    saveAgentAccounts([...getAgentAccounts(), account]);
  } catch (error) {
    if (usesApiKey) deleteAccountSecret(account.id);
    throw error;
  }
  return account;
}

export function removeAgentAccount(accountId: string): void {
  const removed = getAgentAccounts().find(account => account.id === accountId);
  saveAgentAccounts(getAgentAccounts().filter(account => account.id !== accountId));
  if (removed && ACCOUNT_CREDENTIAL[removed.provider] === 'api-key') deleteAccountSecret(accountId);
}

export function resolveDefaultsForWorkspace(workspacePath: string | undefined): ResolvedAgentDefaults {
  return resolveAgentDefaults({
    globalModel: getDefaultAIModel(),
    overrides: getAIProviderOverridesWithWorktreeFallback(workspacePath),
    defaultModelForProvider: provider => {
      try {
        return ModelIdentifier.getDefaultModelId(provider as AIProviderType);
      } catch {
        return undefined;
      }
    },
  });
}

interface AccountBoundSession {
  id: string;
  provider: string;
  workspacePath?: string;
  providerConfig?: Record<string, unknown> | null;
}

/**
 * The account a session runs under, fixed on its first turn from the project
 * default so later changes to that default never move a conversation between logins.
 */
export async function ensureSessionAccount(session: AccountBoundSession, fallbackWorkspacePath?: string): Promise<string | undefined> {
  if (!isAccountProvider(session.provider)) return undefined;
  const stored = session.providerConfig?.accountId;
  if (typeof stored === 'string' && stored) return stored;

  const accountId = resolveDefaultsForWorkspace(session.workspacePath ?? fallbackWorkspacePath).accountByProvider[session.provider] ?? DEFAULT_ACCOUNT_ID;
  const providerConfig = { ...session.providerConfig, accountId };
  await AISessionsRepository.updateMetadata(session.id, { providerConfig } as never);
  session.providerConfig = providerConfig;
  return accountId;
}

export interface AccountRuntime {
  /** Claude / Codex: the account's CLI config directory. */
  accountConfigDir?: string;
  /** Cursor: the account's API key, from secure storage. */
  accountApiKey?: string;
}

/** What to hand the provider for this session's turn; empty for the global login. */
export async function sessionAccountRuntime(
  session: AccountBoundSession,
  fallbackWorkspacePath?: string,
): Promise<AccountRuntime> {
  const accountId = await ensureSessionAccount(session, fallbackWorkspacePath);
  const account = accountFor(session.provider, accountId);
  if (!account) return {};
  if (ACCOUNT_CREDENTIAL[account.provider] === 'config-dir') return { accountConfigDir: account.configDir };
  const accountApiKey = getAccountSecret(account.id);
  if (!accountApiKey) {
    throw new Error(`The API key for account "${account.label}" is unavailable. Unlock secure storage or re-add the account.`);
  }
  return { accountApiKey };
}
