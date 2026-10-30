import { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { trackerItemsMapAtom } from '@nimbalyst/runtime/plugins/TrackerPlugin/trackerDataAtoms';
import { store } from '@nimbalyst/runtime/store';
import { refreshSessionListAtom, setSelectedWorkstreamAtom } from '../../store/atoms/sessions';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import { defaultAgentModelAtom } from '../../store/atoms/appSettings';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import {
  assertTrackerItemInWorkspace,
  buildTrackerLaunchContext,
  createTrackerSession,
} from './trackerSessionLaunch';

/** Start an agent session for a tracker item and show it in Agent mode. */
export function useLaunchTrackerSession(workspacePath: string | null | undefined) {
  const defaultModel = useAtomValue(defaultAgentModelAtom);
  const refreshSessionList = useSetAtom(refreshSessionListAtom);
  const setSelectedWorkstream = useSetAtom(setSelectedWorkstreamAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);

  return useCallback(async (trackerItemId: string) => {
    const trackerItem = store.get(trackerItemsMapAtom).get(trackerItemId);
    try {
      assertTrackerItemInWorkspace(trackerItem, workspacePath);
      const sessionId = await createTrackerSession(buildTrackerLaunchContext(trackerItemId, trackerItem), {
        workspacePath: trackerItem.system.workspace,
        defaultModel,
        invoke: (channel, ...args) => window.electronAPI.invoke(channel, ...args),
      });
      await refreshSessionList();
      setSelectedWorkstream({
        workspacePath: trackerItem.system.workspace,
        selection: { type: 'session', id: sessionId },
      });
      setWindowMode('agent');
    } catch (err) {
      console.error('[useLaunchTrackerSession] Failed to launch session:', err);
      errorNotificationService.showError('Session not started', err instanceof Error ? err.message : String(err));
    }
  }, [workspacePath, defaultModel, refreshSessionList, setSelectedWorkstream, setWindowMode]);
}
