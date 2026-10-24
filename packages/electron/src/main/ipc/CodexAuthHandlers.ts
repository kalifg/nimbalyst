/**
 * IPC handlers for Codex authentication.
 *
 * Drives the codex app-server's `account/*` RPCs through CodexAuthService.
 * The handlers are intentionally thin -- all protocol state lives in the
 * service.
 */

import { systemShell } from '../utils/systemShell';
import path from 'node:path';
import { safeHandle } from '../utils/ipcRegistry';
import { logger } from '../utils/logger';
import { codexAuthService, codexAuthServiceFor, type CodexAuthStatus } from '../services/CodexAuthService';
import { accountConfigDirFor } from '../services/agentAccounts/accountConfigDir';

const log = logger.ipc;
const CODEX_DOCS_URL = 'https://developers.openai.com/codex';

interface CheckLoginResult {
  installed: boolean;
  isLoggedIn: boolean;
  authMode: CodexAuthStatus['authMode'];
  email: string | null;
  planType: string | null;
  message: string;
  error?: string;
}

/** Auth service for one account (a deleted account throws); the global login when none is given. */
function authFor(accountId: string | undefined) {
  return codexAuthServiceFor(accountConfigDirFor('openai-codex', accountId));
}

function toCheckLoginResult(status: CodexAuthStatus): CheckLoginResult {
  const isLoggedIn = !!status.account;
  const email = status.account && status.account.type === 'chatgpt' ? status.account.email : null;
  const planType = status.planType;
  let message: string;
  if (!isLoggedIn) {
    message = 'Not signed in.';
  } else if (status.authMode === 'chatgpt') {
    message = planType ? `Signed in with ChatGPT (${planType}).` : 'Signed in with ChatGPT.';
  } else if (status.authMode === 'apikey') {
    message = 'Signed in with API key.';
  } else {
    message = 'Signed in.';
  }
  return {
    installed: true,
    isLoggedIn,
    authMode: status.authMode,
    email,
    planType,
    message,
  };
}

export function registerCodexAuthHandlers(): void {
  safeHandle('openai-codex:sandbox-status', async () => codexAuthService.getWindowsSandboxStatus());
  safeHandle('openai-codex:sandbox-setup', async (_event, mode: unknown, workspacePath: unknown) => {
    if (mode !== 'elevated' && mode !== 'unelevated') throw new Error('Invalid Windows sandbox mode.');
    if (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath)) throw new Error('An absolute workspace path is required.');
    return codexAuthService.setupWindowsSandbox(mode, workspacePath);
  });

  safeHandle('openai-codex:check-login', async (_event, accountId?: string): Promise<CheckLoginResult> => {
    try {
      const status = await authFor(accountId).getStatus();
      const result = toCheckLoginResult(status);
      // log.info('[CodexAuthHandlers] check-login:', { isLoggedIn: result.isLoggedIn, authMode: result.authMode });
      return result;
    } catch (error: any) {
      log.warn('[CodexAuthHandlers] check-login failed:', error?.message ?? error);
      return {
        installed: false,
        isLoggedIn: false,
        authMode: null,
        email: null,
        planType: null,
        message: 'Codex CLI is unavailable.',
        error: error?.message ?? 'Codex CLI is unavailable.',
      };
    }
  });

  safeHandle('openai-codex:login-chatgpt', async (_event, accountId?: string): Promise<{ success: boolean; loginId?: string; error?: string }> => {
    try {
      const started = await authFor(accountId).startChatGptLogin();
      log.info('[CodexAuthHandlers] login-chatgpt: opening', { loginId: started.loginId });
      await systemShell.openExternal(started.authUrl);
      return { success: true, loginId: started.loginId };
    } catch (error: any) {
      log.warn('[CodexAuthHandlers] login-chatgpt failed:', error?.message ?? error);
      return { success: false, error: error?.message ?? 'Login failed' };
    }
  });

  safeHandle('openai-codex:login-apikey', async (_event, apiKey: string, accountId?: string): Promise<{ success: boolean; error?: string }> => {
    try {
      await authFor(accountId).loginWithApiKey(apiKey);
      log.info('[CodexAuthHandlers] login-apikey: ok');
      return { success: true };
    } catch (error: any) {
      log.warn('[CodexAuthHandlers] login-apikey failed:', error?.message ?? error);
      return { success: false, error: error?.message ?? 'Login failed' };
    }
  });

  safeHandle('openai-codex:cancel-login', async (_event, accountId?: string): Promise<{ success: boolean; error?: string }> => {
    try {
      await authFor(accountId).cancelChatGptLogin();
      return { success: true };
    } catch (error: any) {
      return { success: false, error: error?.message ?? 'Cancel failed' };
    }
  });

  safeHandle('openai-codex:logout', async (_event, accountId?: string): Promise<{ success: boolean; error?: string }> => {
    try {
      await authFor(accountId).logout();
      log.info('[CodexAuthHandlers] logout: ok');
      return { success: true };
    } catch (error: any) {
      log.warn('[CodexAuthHandlers] logout failed:', error?.message ?? error);
      return { success: false, error: error?.message ?? 'Logout failed' };
    }
  });

  safeHandle('openai-codex:get-auth-docs-url', async () => {
    return { url: CODEX_DOCS_URL };
  });

  // Kept for backwards-compat with any caller that still invokes the old
  // shell-based "open Terminal" login. Now just runs the ChatGPT browser flow.
  safeHandle('openai-codex:login', async (): Promise<{ success: boolean; message: string; error?: string }> => {
    try {
      const started = await codexAuthService.startChatGptLogin();
      await systemShell.openExternal(started.authUrl);
      return { success: true, message: 'Opened ChatGPT login in your browser.' };
    } catch (error: any) {
      return { success: false, message: 'Failed to start Codex login.', error: error?.message ?? 'Login failed' };
    }
  });
}
