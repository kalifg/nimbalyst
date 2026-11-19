// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../host/hostEnvironment', () => ({
  getHostEnvironment: () => ({ isPackaged: () => true }),
}));
vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../claudeCode/cliPathResolver', () => ({
  resolveClaudeAgentCliPath: async () => '/fake/claude',
}));
vi.mock('../../../../electron/claudeCodeEnvironment', () => ({
  setupClaudeCodeEnvironment: () => ({}),
  resolveNativeBinaryPath: () => undefined,
}));

import { buildSdkOptions } from '../claudeCode/sdkOptionsBuilder';

function makeDeps(config: Record<string, unknown> = {}) {
  return {
    resolveModelVariant: () => 'opus',
    getMcpServersSnapshot: async () => ({}),
    createCanUseToolHandler: () => () => true,
    toolHooksService: {
      createPreToolUseHook: () => () => ({}),
      createPostToolUseHook: () => () => ({}),
      createPermissionDeniedHook: () => () => ({}),
    },
    teammateManager: {
      resolveTeamContext: async () => undefined,
      packagedBuildOptions: undefined as any,
    } as any,
    sessions: { getSessionId: () => null },
    config,
    abortController: new AbortController(),
  } as unknown as Parameters<typeof buildSdkOptions>[0];
}

function makeParams(overrides: Record<string, unknown> = {}) {
  return {
    message: 'hello',
    workspacePath: '/tmp/workspace',
    settingsEnv: {},
    shellEnv: {},
    systemPrompt: '',
    currentMode: undefined,
    imageContentBlocks: [],
    documentContentBlocks: [],
    ...overrides,
  } as unknown as Parameters<typeof buildSdkOptions>[1];
}

describe('buildSdkOptions account config dir', () => {
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  });

  it('runs the session under the chosen account, ahead of process, shell and settings env', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/ambient/process';
    const deps = makeDeps({ accountConfigDir: '/accounts/work' });
    const { options } = await buildSdkOptions(
      deps,
      makeParams({
        shellEnv: { CLAUDE_CONFIG_DIR: '/ambient/shell' },
        settingsEnv: { CLAUDE_CONFIG_DIR: '/ambient/settings' },
      }),
    );
    expect((options.env as Record<string, string>).CLAUDE_CONFIG_DIR).toBe('/accounts/work');
    expect(deps.teammateManager.packagedBuildOptions.env.CLAUDE_CONFIG_DIR).toBe('/accounts/work');
    expect(deps.teammateManager.lastUsedAccountConfigDir).toBe('/accounts/work');
  });

  it('leaves the CLI global resolution alone when no account is chosen', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/ambient/process';
    const deps = makeDeps();
    const { options } = await buildSdkOptions(deps, makeParams());
    expect((options.env as Record<string, string>).CLAUDE_CONFIG_DIR).toBe('/ambient/process');
    expect(deps.teammateManager.lastUsedAccountConfigDir).toBeUndefined();
  });
});
