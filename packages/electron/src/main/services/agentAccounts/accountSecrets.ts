import { getProviderCredentials } from '../credentials/providerCredentials';

const secretName = (accountId: string) => `agent-account:${accountId}`;

export function setAccountSecret(accountId: string, secret: string): void {
  getProviderCredentials().set(secretName(accountId), secret);
}

export function getAccountSecret(accountId: string): string | undefined {
  return getProviderCredentials().get(secretName(accountId));
}

export function deleteAccountSecret(accountId: string): void {
  getProviderCredentials().delete(secretName(accountId));
}
