// @vitest-environment node
import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { agentModeSettingsAtom, defaultAgentModelAtom } from '../appSettings';
import { activeWorkspacePathAtom } from '../openProjects';
import { projectDefaultModelsAtom } from '../projectAgentDefaults';

function storeWithGlobalModel(defaultModel: string) {
  const store = createStore();
  store.set(agentModeSettingsAtom, { ...store.get(agentModeSettingsAtom), defaultModel });
  return store;
}

describe('defaultAgentModelAtom', () => {
  it('uses the active project\'s model, and each project gets its own', () => {
    const store = storeWithGlobalModel('claude-code:opus-1m');
    store.set(projectDefaultModelsAtom, { '/work': 'openai-codex:gpt-5.5', '/home-lab': undefined });

    store.set(activeWorkspacePathAtom, '/work');
    expect(store.get(defaultAgentModelAtom)).toBe('openai-codex:gpt-5.5');

    store.set(activeWorkspacePathAtom, '/home-lab');
    expect(store.get(defaultAgentModelAtom)).toBe('claude-code:opus-1m');
  });

  it('keeps following the global default for a project without its own choice', () => {
    const store = storeWithGlobalModel('claude-code:opus-1m');
    store.set(activeWorkspacePathAtom, '/home-lab');
    store.set(agentModeSettingsAtom, { ...store.get(agentModeSettingsAtom), defaultModel: 'claude-code:sonnet' });
    expect(store.get(defaultAgentModelAtom)).toBe('claude-code:sonnet');
  });
});
