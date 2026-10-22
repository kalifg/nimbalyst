import type { PullRequestRow } from '../../services/RendererPullRequestService';
import type { PromptTemplateLevel } from '../../../shared/promptTemplates';
import { buildDefaultReviewDraft, buildPrReviewPromptValues } from './prFormat';

export interface ReviewDraft {
  text: string;
  sources: PromptTemplateLevel[];
}

type ResolveResponse =
  | { success: true; data: { text: string; sources: PromptTemplateLevel[]; warnings: string[] } }
  | { success: false; error: string };

/**
 * The review draft from the prompt levels configured right now (resolved in
 * the main process, so an edit applies to the next click). Falls back to the
 * built-in draft rather than failing: a prompt problem never blocks a review.
 */
export async function resolveReviewDraft(
  workspacePath: string,
  remote: string,
  pr: PullRequestRow,
): Promise<ReviewDraft> {
  const values = buildPrReviewPromptValues(remote, pr);
  try {
    const response = (await window.electronAPI.invoke(
      'prompt-templates:resolve',
      'pr-review',
      workspacePath,
      values,
    )) as ResolveResponse;
    if (response?.success && typeof response.data?.text === 'string') {
      for (const warning of response.data.warnings ?? []) console.warn('[reviewDraft]', warning);
      return { text: response.data.text, sources: response.data.sources };
    }
    console.warn('[reviewDraft] Using the built-in review prompt:', response && !response.success ? response.error : response);
  } catch (error) {
    console.warn('[reviewDraft] Using the built-in review prompt:', error);
  }
  return { text: buildDefaultReviewDraft(values), sources: ['builtin'] };
}
