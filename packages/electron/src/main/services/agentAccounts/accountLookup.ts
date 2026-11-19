import { getAgentAccounts } from '../../utils/store';
import {
  DEFAULT_ACCOUNT_ID,
  isAccountProvider,
  resolveAccount,
  type AccountProvider,
  type AgentAccount,
} from './agentAccounts';

const PROVIDER_LABELS: Record<AccountProvider, string> = {
  'claude-code': 'Claude Code',
  'openai-codex': 'Codex',
  'cursor-agent': 'Cursor',
};

/**
 * The stored account for an explicit account id, or undefined for the CLI's global login.
 * A deleted account fails the turn: falling back to the global login would bill and
 * read history from the wrong org.
 */
export function accountFor(provider: string, accountId: string | undefined): AgentAccount | undefined {
  if (!isAccountProvider(provider)) return undefined;
  if (!accountId || accountId === DEFAULT_ACCOUNT_ID) return undefined;
  const resolution = resolveAccount(getAgentAccounts(), provider, accountId);
  if (resolution.kind === 'missing') {
    throw new Error(
      `${PROVIDER_LABELS[provider]} account "${resolution.accountId}" is no longer configured. ` +
      'Add it back in Settings, or start a new session.',
    );
  }
  return resolution.kind === 'account' ? resolution.account : undefined;
}

export function accountConfigDirFor(provider: string, accountId: string | undefined): string | undefined {
  return accountFor(provider, accountId)?.configDir;
}
