import { atom } from 'jotai';
import { activeWorkspacePathAtom } from './openProjects';

/** Each project's own default model for new sessions, keyed by workspace path. */
export const projectDefaultModelsAtom = atom<Record<string, string | undefined>>({});

export const projectDefaultModelAtom = atom((get) => {
  const workspacePath = get(activeWorkspacePathAtom);
  return workspacePath ? get(projectDefaultModelsAtom)[workspacePath] : undefined;
});
