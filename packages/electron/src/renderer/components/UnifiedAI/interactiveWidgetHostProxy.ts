import type { InteractiveWidgetHost, RequestUserInputResponse } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';

export function getDiffPeekSizeForInteractiveWidgetHost(
  host: InteractiveWidgetHost | null | undefined,
): InteractiveWidgetHost['diffPeekSize'] {
  return host?.diffPeekSize ?? null;
}

export async function respondToRequestUserInput(
  sessionId: string,
  promptId: string,
  response: RequestUserInputResponse,
): Promise<void> {
  const result = await window.electronAPI.invoke('messages:respond-to-prompt', {
    sessionId,
    promptId,
    promptType: 'request_user_input_request' as const,
    response,
    respondedBy: 'desktop' as const,
  });
  if (result?.success === false) {
    throw new Error(result?.error || 'The form response was not accepted.');
  }
}
