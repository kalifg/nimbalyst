// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROMPT_TEMPLATES } from '../../../../../shared/promptTemplates';
import { PrReviewPromptPanel } from '../PrReviewPromptPanel';

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: ({ icon }: { icon: string }) => <span>{icon}</span>,
}));

const invoke = vi.fn();

function config(shared: unknown = { state: 'missing' }) {
  return {
    id: 'pr-review',
    builtin: PROMPT_TEMPLATES['pr-review'].defaultTemplate,
    placeholders: PROMPT_TEMPLATES['pr-review'].placeholders,
    global: { mode: 'append', text: 'Global tail' },
    project: { personal: null, shared: { relativePath: '.nimbalyst/prompts/pr-review.md', status: shared } },
  };
}

beforeEach(() => {
  invoke.mockReset().mockImplementation(async (channel: string) =>
    channel === 'prompt-templates:get-config' ? { success: true, data: config() } : { success: true, data: { ok: true } });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke } });
});

afterEach(cleanup);

function edit(level: string, mode: string, text: string) {
  fireEvent.change(screen.getByTestId(`pr-review-prompt-mode-${level}`), { target: { value: mode } });
  fireEvent.change(screen.getByTestId(`pr-review-prompt-text-${level}`), { target: { value: text } });
}

describe('PrReviewPromptPanel on the Project tab', () => {
  it('saves "just for me" and "shared with the team" to their own levels and previews them in order', async () => {
    render(<PrReviewPromptPanel scope="project" workspacePath="/ws" />);
    await screen.findByTestId('pr-review-prompt-level-project-shared');

    edit('project-personal', 'prepend', 'Mine first');
    edit('project-shared', 'append', 'Team tail');

    const levels = Array.from(document.querySelectorAll('.pr-review-prompt-preview-segment')).map((el) => el.getAttribute('data-level'));
    expect(levels).toEqual(['project-personal', 'builtin', 'global', 'project-shared']);

    fireEvent.click(screen.getByTestId('pr-review-prompt-save-project-personal'));
    fireEvent.click(screen.getByTestId('pr-review-prompt-save-project-shared'));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('prompt-templates:save', {
        id: 'pr-review', level: 'project-personal', workspacePath: '/ws', override: { mode: 'prepend', text: 'Mine first' },
      });
      expect(invoke).toHaveBeenCalledWith('prompt-templates:save', {
        id: 'pr-review', level: 'project-shared', workspacePath: '/ws', override: { mode: 'append', text: 'Team tail' },
      });
    });
  });

  it('asks before Reset deletes an existing shared file, then clears that level', async () => {
    invoke.mockImplementation(async (channel: string) =>
      channel === 'prompt-templates:get-config'
        ? { success: true, data: config({ state: 'ignored', reason: 'it is empty' }) }
        : { success: true, data: { ok: true } });
    render(<PrReviewPromptPanel scope="project" workspacePath="/ws" />);
    const reset = await screen.findByTestId('pr-review-prompt-reset-project-shared');

    fireEvent.click(reset);
    expect(invoke).not.toHaveBeenCalledWith('prompt-templates:save', expect.anything());
    fireEvent.click(reset);

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('prompt-templates:save', {
      id: 'pr-review', level: 'project-shared', workspacePath: '/ws', override: null,
    }));
  });
});
