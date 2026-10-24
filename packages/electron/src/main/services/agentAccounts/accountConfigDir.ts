import { getAgentAccounts } from '../../utils/store';
import { DEFAULT_ACCOUNT_ID, isAccountProvider, resolveAccountConfigDir, type AccountProvider } from './agentAccounts';

const PROVIDER_LABELS: Record<AccountProvider, string> = {
  'claude-code': 'Claude Code',
  'openai-codex': 'Codex',
};

/**
 * Config dir for an explicit account id. A deleted account fails the turn:
 * falling back to the global login would bill and read history from the wrong org.
 */
export function accountConfigDirFor(provider: string, accountId: string | undefined): string | undefined {
  if (!isAccountProvider(provider)) return undefined;
  if (!accountId || accountId === DEFAULT_ACCOUNT_ID) return undefined;
  const resolution = resolveAccountConfigDir(getAgentAccounts(), provider, accountId);
  if (resolution.kind === 'missing') {
    throw new Error(
      `${PROVIDER_LABELS[provider]} account "${resolution.accountId}" is no longer configured. ` +
      'Add it back in Settings, or start a new session.',
    );
  }
  return resolution.kind === 'account' ? resolution.configDir : undefined;
}
