// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../utils/logger', () => ({ logger: { main: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } } }));
vi.mock('../shellEnvironment', () => ({ getShellEnvironment: () => ({ CLAUDE_CONFIG_DIR: '/ambient/shell' }) }));
vi.mock('../ClaudeSettingsManager', () => ({
  ClaudeSettingsManager: { getInstance: () => ({ getUserLevelEnv: async () => ({}) }) },
}));

import { claudeUsageService } from '../ClaudeUsageService';

describe('ClaudeUsageService account following', () => {
  const service = claudeUsageService as any;

  it('reads the usage of the account the latest session runs under, then of the global login again', async () => {
    const refresh = vi.spyOn(service, 'refresh').mockResolvedValue({} as never);

    service.setActiveAccountConfigDir('/accounts/work');
    expect((await service.resolveClaudeEnv()).CLAUDE_CONFIG_DIR).toBe('/accounts/work');

    service.setActiveAccountConfigDir(undefined);
    expect((await service.resolveClaudeEnv()).CLAUDE_CONFIG_DIR).toBe('/ambient/shell');

    await Promise.resolve();
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not refetch when the account has not changed', async () => {
    const refresh = vi.spyOn(service, 'refresh').mockResolvedValue({} as never);
    refresh.mockClear();
    service.setActiveAccountConfigDir(undefined);
    await Promise.resolve();
    expect(refresh).not.toHaveBeenCalled();
  });
});
