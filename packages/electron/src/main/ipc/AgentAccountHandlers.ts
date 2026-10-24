import { CursorAgentProvider } from '@nimbalyst/runtime/ai/server';
import { safeHandle } from '../utils/ipcRegistry';
import { getAccountSecret } from '../services/agentAccounts/accountSecrets';
import {
  addAgentAccount,
  listAgentAccounts,
  removeAgentAccount,
  resolveDefaultsForWorkspace,
} from '../services/agentAccounts/agentAccountService';

export function registerAgentAccountHandlers(): void {
  safeHandle('agent-accounts:list', async () => listAgentAccounts());

  safeHandle('agent-accounts:add', async (_event, input: { provider: string; label: string; configDir?: string; apiKey?: string }) =>
    addAgentAccount(input));

  safeHandle('agent-accounts:remove', async (_event, accountId: string) => {
    removeAgentAccount(accountId);
  });

  safeHandle('agent-accounts:check-cursor', async (_event, accountId: string) => {
    const apiKey = getAccountSecret(accountId);
    if (!apiKey) return { valid: false, message: 'The API key for this account is unavailable.' };
    return CursorAgentProvider.checkApiKey(apiKey);
  });

  safeHandle('agent-accounts:resolve-defaults', async (_event, workspacePath: string) => {
    if (typeof workspacePath !== 'string' || !workspacePath) {
      throw new Error('agent-accounts:resolve-defaults requires a workspacePath');
    }
    return resolveDefaultsForWorkspace(workspacePath);
  });
}
