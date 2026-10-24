import { randomUUID } from 'node:crypto';
import { ModelIdentifier, type AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getAgentAccounts, getDefaultAIModel, saveAgentAccounts } from '../../utils/store';
import { accountConfigDirFor } from './accountConfigDir';
import { getAIProviderOverridesWithWorktreeFallback } from '../../utils/aiSettingsMerge';
import {
  DEFAULT_ACCOUNT_ID,
  isAccountProvider,
  normalizeAgentAccounts,
  resolveAgentDefaults,
  type AgentAccount,
  type ResolvedAgentDefaults,
} from './agentAccounts';

export function listAgentAccounts(): AgentAccount[] {
  return getAgentAccounts();
}

export function addAgentAccount(input: { provider: string; label: string; configDir: string }): AgentAccount {
  if (!isAccountProvider(input.provider)) throw new Error(`Accounts are not supported for provider "${input.provider}"`);
  const label = input.label.trim();
  if (!label) throw new Error('Account name is required');
  const account: AgentAccount = { id: randomUUID(), provider: input.provider, label, configDir: input.configDir.trim() };
  if (normalizeAgentAccounts([account]).length === 0) throw new Error('Config directory must be an absolute path');
  saveAgentAccounts([...getAgentAccounts(), account]);
  return account;
}

export function removeAgentAccount(accountId: string): void {
  saveAgentAccounts(getAgentAccounts().filter(account => account.id !== accountId));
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

/** Config dir to hand the provider for this session's turn; undefined for the global login. */
export async function sessionAccountConfigDir(session: AccountBoundSession, fallbackWorkspacePath?: string): Promise<string | undefined> {
  const accountId = await ensureSessionAccount(session, fallbackWorkspacePath);
  return accountConfigDirFor(session.provider, accountId);
}
