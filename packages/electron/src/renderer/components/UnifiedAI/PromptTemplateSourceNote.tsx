import React from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { sessionPromptTemplateSourceAtom } from '../../store/atoms/sessions';

/**
 * Which prompt levels a session's launch draft came from, so a review that
 * reads differently is explained and a prompt supplied by the repository is
 * never invisible. Renders nothing for sessions not launched from one.
 */
export const PromptTemplateSourceNote: React.FC<{ sessionId: string }> = React.memo(({ sessionId }) => {
  const label = useAtomValue(sessionPromptTemplateSourceAtom(sessionId));
  if (!label) return null;
  return (
    <div
      className="prompt-template-source-note flex items-center gap-1 px-3 pt-1 text-[11px] text-[var(--nim-text-faint)]"
      data-testid="prompt-template-source-note"
      title="Configure in Settings > PR Review Prompt"
    >
      <MaterialSymbol icon="description" size={12} />
      <span>{label}</span>
    </div>
  );
});
PromptTemplateSourceNote.displayName = 'PromptTemplateSourceNote';
