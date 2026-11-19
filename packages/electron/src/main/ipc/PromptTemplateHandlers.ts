/**
 * PromptTemplateHandlers - IPC for the configurable panel prompts.
 *
 *   prompt-templates:get-config  every level of one prompt, for the settings panel
 *   prompt-templates:save        write one level (global, project-shared, project-personal)
 *   prompt-templates:resolve     the draft for a launch, resolved from what is configured now
 */

import log from 'electron-log/main';
import { safeHandle } from '../utils/ipcRegistry';
import {
  isPromptTemplateId,
  normalizePromptTemplateOverride,
} from '../../shared/promptTemplates';
import {
  getPromptTemplateConfig,
  resolvePromptTemplate,
  savePromptTemplateLevel,
  type EditablePromptTemplateLevel,
  type PromptTemplateConfig,
  type ResolvedPromptTemplate,
} from '../services/promptTemplates/PromptTemplateService';

const logger = log.scope('PromptTemplateHandlers');

type Response<T> = { success: true; data: T } | { success: false; error: string };

const EDITABLE_LEVELS: readonly EditablePromptTemplateLevel[] = ['global', 'project-shared', 'project-personal'];

function failure(error: unknown): { success: false; error: string } {
  return { success: false, error: error instanceof Error ? error.message : String(error) };
}

export function registerPromptTemplateHandlers(): void {
  safeHandle(
    'prompt-templates:get-config',
    async (_event, id: unknown, workspacePath?: string): Promise<Response<PromptTemplateConfig>> => {
      if (!isPromptTemplateId(id)) return { success: false, error: `Unknown prompt: ${String(id)}` };
      try {
        return { success: true, data: await getPromptTemplateConfig(id, workspacePath || undefined) };
      } catch (error) {
        logger.error('prompt-templates:get-config failed', { id, workspacePath, error });
        return failure(error);
      }
    },
  );

  safeHandle(
    'prompt-templates:save',
    async (
      _event,
      payload: { id?: unknown; level?: unknown; workspacePath?: string; override?: unknown } | undefined,
    ): Promise<Response<{ ok: true }>> => {
      const { id, level, workspacePath, override } = payload ?? {};
      if (!isPromptTemplateId(id)) return { success: false, error: `Unknown prompt: ${String(id)}` };
      if (!EDITABLE_LEVELS.includes(level as EditablePromptTemplateLevel)) {
        return { success: false, error: `Unknown prompt level: ${String(level)}` };
      }
      if (override != null && !normalizePromptTemplateOverride(override)) {
        return { success: false, error: 'A prompt needs a mode (replace, prepend or append) and some text' };
      }
      try {
        await savePromptTemplateLevel({
          id,
          level: level as EditablePromptTemplateLevel,
          workspacePath: workspacePath || undefined,
          override: normalizePromptTemplateOverride(override),
        });
        return { success: true, data: { ok: true } };
      } catch (error) {
        logger.error('prompt-templates:save failed', { id, level, workspacePath, error });
        return failure(error);
      }
    },
  );

  safeHandle(
    'prompt-templates:resolve',
    async (
      _event,
      id: unknown,
      workspacePath: string | undefined,
      values: Record<string, string> | undefined,
    ): Promise<Response<ResolvedPromptTemplate>> => {
      if (!isPromptTemplateId(id)) return { success: false, error: `Unknown prompt: ${String(id)}` };
      try {
        return { success: true, data: await resolvePromptTemplate(id, workspacePath || undefined, values ?? {}) };
      } catch (error) {
        logger.error('prompt-templates:resolve failed', { id, workspacePath, error });
        return failure(error);
      }
    },
  );
}
