/**
 * Keeps each project's default-agent choice (model, from the main-process resolver)
 * in projectDefaultModelsAtom, so every new-session path reads one answer.
 */
import { store } from '@nimbalyst/runtime/store';
import { activeWorkspacePathAtom } from '../atoms/openProjects';
import { projectDefaultModelsAtom } from '../atoms/projectAgentDefaults';

export const PROJECT_AI_SETTINGS_CHANGED_EVENT = 'project-ai-settings-changed';

export async function refreshProjectAgentDefaults(workspacePath: string): Promise<void> {
  const resolved = await window.electronAPI.invoke('agent-accounts:resolve-defaults', workspacePath);
  store.set(projectDefaultModelsAtom, (previous) => ({ ...previous, [workspacePath]: resolved?.projectModel }));
}

let registered = false;

export function registerProjectAgentDefaultsListener(): void {
  if (registered || typeof window === 'undefined' || !window.electronAPI) return;
  registered = true;

  const refreshActive = () => {
    const workspacePath = store.get(activeWorkspacePathAtom);
    if (!workspacePath) return;
    refreshProjectAgentDefaults(workspacePath).catch((error) => {
      console.error('[projectAgentDefaultsListeners] failed to resolve project defaults:', error);
    });
  };

  store.sub(activeWorkspacePathAtom, refreshActive);
  window.addEventListener(PROJECT_AI_SETTINGS_CHANGED_EVENT, refreshActive);
  refreshActive();
}
