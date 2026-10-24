import * as path from "node:path";
import type { AgentAccount } from "../agentAccounts/agentAccounts";
import { DEFAULT_ACCOUNT_ID } from "../agentAccounts/agentAccounts";
import { ClaudeCodeSource } from "./ClaudeCodeSource";
import { CodexSource } from "./CodexSource";
import { MultiRootSource } from "./MultiRootSource";
import type { ExternalSessionSource } from "./types";

/** Claude and Codex sources that read the CLI's global logs plus every configured account's. */
export function createAccountAwareSources(accounts: readonly AgentAccount[]): ExternalSessionSource[] {
  const withConfigDir = (provider: AgentAccount["provider"]) =>
    accounts.flatMap(account =>
      account.provider === provider && account.configDir ? [{ ...account, configDir: account.configDir }] : []
    );
  const claudeAccounts = withConfigDir("claude-code");
  const codexAccounts = withConfigDir("openai-codex");
  return [
    new MultiRootSource("claude-code", [
      { accountId: DEFAULT_ACCOUNT_ID, source: new ClaudeCodeSource() },
      ...claudeAccounts.map(account => ({
        accountId: account.id,
        source: new ClaudeCodeSource({ rootDir: path.join(account.configDir, "projects") }),
      })),
    ]),
    new MultiRootSource("openai-codex", [
      { accountId: DEFAULT_ACCOUNT_ID, source: new CodexSource() },
      ...codexAccounts.map(account => ({
        accountId: account.id,
        source: new CodexSource({ rootDir: path.join(account.configDir, "sessions") }),
      })),
    ]),
  ];
}
