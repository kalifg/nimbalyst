import { safeHandle } from '../utils/ipcRegistry';
import {
  addAgentAccount,
  listAgentAccounts,
  removeAgentAccount,
  resolveDefaultsForWorkspace,
} from '../services/agentAccounts/agentAccountService';

export function registerAgentAccountHandlers(): void {
  safeHandle('agent-accounts:list', async () => listAgentAccounts());

  safeHandle('agent-accounts:add', async (_event, input: { provider: string; label: string; configDir: string }) =>
    addAgentAccount(input));

  safeHandle('agent-accounts:remove', async (_event, accountId: string) => {
    removeAgentAccount(accountId);
  });

  safeHandle('agent-accounts:resolve-defaults', async (_event, workspacePath: string) => {
    if (typeof workspacePath !== 'string' || !workspacePath) {
      throw new Error('agent-accounts:resolve-defaults requires a workspacePath');
    }
    return resolveDefaultsForWorkspace(workspacePath);
  });
}
