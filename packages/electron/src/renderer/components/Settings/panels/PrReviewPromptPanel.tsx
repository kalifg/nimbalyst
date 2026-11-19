/**
 * PrReviewPromptPanel — edit the draft the GitHub panel's "Review PR" button
 * starts a session with. Global tab: the global level. Project tab: a private
 * "just for me" level and the team's committed `.nimbalyst/prompts/pr-review.md`.
 * Both tabs preview the effective prompt for the open project, part by part.
 *
 * Levels compose bottom-up (built-in, global, shared, just for me); see
 * shared/promptTemplates.ts.
 */

import type { JSX } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { SettingsScope } from '../SettingsView';
import {
  PROMPT_TEMPLATE_LEVEL_LABELS,
  composePromptTemplate,
  sharedPromptTemplateRelativePath,
  type PromptTemplateLayers,
  type PromptTemplateLevel,
  type PromptTemplateMode,
  type PromptTemplateOverride,
  type PromptTemplatePlaceholder,
} from '../../../../shared/promptTemplates';

const PROMPT_ID = 'pr-review';
const SHARED_PATH = sharedPromptTemplateRelativePath(PROMPT_ID);

type EditableLevel = Exclude<PromptTemplateLevel, 'builtin'>;
type DraftMode = 'inherit' | PromptTemplateMode;
interface Draft {
  mode: DraftMode;
  text: string;
}

type SharedStatus =
  | { state: 'missing' }
  | { state: 'loaded'; override: PromptTemplateOverride }
  | { state: 'ignored'; reason: string };

interface PromptTemplateConfig {
  builtin: string;
  placeholders: readonly PromptTemplatePlaceholder[];
  global: PromptTemplateOverride | null;
  project: { personal: PromptTemplateOverride | null; shared: { relativePath: string; status: SharedStatus } } | null;
}

type IpcResponse<T> = { success: true; data: T } | { success: false; error: string };

const LEVEL_COPY: Record<EditableLevel, { title: string; storage: string; inherit: string }> = {
  global: {
    title: 'Global',
    storage: "Saved in Nimbalyst's app settings on this computer. Applies to every project.",
    inherit: 'Use built-in default',
  },
  'project-personal': {
    title: 'Just for me',
    storage:
      "Saved in Nimbalyst's private data for this project on this computer (workspace-settings.json in the app data folder). Never written to the repository.",
    inherit: 'Use shared and global',
  },
  'project-shared': {
    title: 'Shared with the team',
    storage: `Saved in ${SHARED_PATH} in this project. Saving writes that file in the repository and creates a git change for you to commit.`,
    inherit: 'Use global',
  },
};

function toDraft(override: PromptTemplateOverride | null | undefined): Draft {
  return override ? { mode: override.mode, text: override.text } : { mode: 'inherit', text: '' };
}

function toOverride(draft: Draft): PromptTemplateOverride | null {
  return draft.mode === 'inherit' || !draft.text.trim() ? null : { mode: draft.mode, text: draft.text };
}

function sameOverride(a: PromptTemplateOverride | null, b: PromptTemplateOverride | null): boolean {
  return a === b || (!!a && !!b && a.mode === b.mode && a.text.trim() === b.text.trim());
}

function savedOverride(config: PromptTemplateConfig, level: EditableLevel): PromptTemplateOverride | null {
  if (level === 'global') return config.global;
  if (level === 'project-personal') return config.project?.personal ?? null;
  const status = config.project?.shared.status;
  return status?.state === 'loaded' ? status.override : null;
}

interface PrReviewPromptPanelProps {
  scope: SettingsScope;
  workspacePath?: string;
}

export function PrReviewPromptPanel({ scope, workspacePath }: PrReviewPromptPanelProps): JSX.Element {
  const isProject = scope === 'project';
  const levels = useMemo<EditableLevel[]>(
    () => (isProject ? ['project-personal', 'project-shared'] : ['global']),
    [isProject],
  );
  const [config, setConfig] = useState<PromptTemplateConfig | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<EditableLevel, Draft>>>({});
  const [loadError, setLoadError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const response = (await window.electronAPI.invoke(
        'prompt-templates:get-config',
        PROMPT_ID,
        workspacePath,
      )) as IpcResponse<PromptTemplateConfig>;
      if (!response.success) throw new Error(response.error);
      setConfig(response.data);
      setDrafts({
        global: toDraft(response.data.global),
        'project-personal': toDraft(response.data.project?.personal),
        'project-shared': toDraft(savedOverride(response.data, 'project-shared')),
      });
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [workspacePath]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const layersFrom = useCallback(
    (source: (level: EditableLevel) => PromptTemplateOverride | null): PromptTemplateLayers => ({
      global: source('global'),
      projectShared: config?.project ? source('project-shared') : null,
      projectPersonal: config?.project ? source('project-personal') : null,
    }),
    [config],
  );

  const draftOrSaved = useCallback(
    (level: EditableLevel): PromptTemplateOverride | null => {
      const draft = levels.includes(level) ? drafts[level] : undefined;
      return draft ? toOverride(draft) : config ? savedOverride(config, level) : null;
    },
    [drafts, config, levels],
  );

  const preview = useMemo(() => composePromptTemplate(PROMPT_ID, layersFrom(draftOrSaved)), [layersFrom, draftOrSaved]);

  /** The prompt the levels under `level` produce, to start a Replace from. */
  const belowText = useCallback(
    (level: EditableLevel): string => {
      const all = layersFrom(draftOrSaved);
      const below: PromptTemplateLayers =
        level === 'global' ? {} : level === 'project-shared' ? { global: all.global } : { global: all.global, projectShared: all.projectShared };
      return composePromptTemplate(PROMPT_ID, below).template;
    },
    [layersFrom, draftOrSaved],
  );

  const save = useCallback(
    async (level: EditableLevel, override: PromptTemplateOverride | null) => {
      const response = (await window.electronAPI.invoke('prompt-templates:save', {
        id: PROMPT_ID,
        level,
        workspacePath,
        override,
      })) as IpcResponse<{ ok: true }>;
      if (!response.success) throw new Error(response.error);
      await reload();
    },
    [workspacePath, reload],
  );

  const hasUnsaved = !!config && levels.some((level) => {
    const draft = drafts[level];
    return !!draft && !sameOverride(toOverride(draft), savedOverride(config, level));
  });

  return (
    <div className="pr-review-prompt-panel provider-panel flex flex-col" data-testid="pr-review-prompt-panel">
      <div className="provider-panel-header mb-5 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-1.5 text-[var(--nim-text)]">
          PR Review Prompt
        </h3>
        <p className="provider-panel-description text-[13px] leading-relaxed text-[var(--nim-text-muted)]">
          The draft a new session starts with when you click Review PR in the GitHub panel. You can still edit it
          before sending; nothing is sent automatically. Each level replaces the levels below it or adds text before
          or after them: built-in, then global, then the project&apos;s shared file, then your own project setting.
        </p>
      </div>

      {loadError ? (
        <div className="flex flex-col items-start gap-2 py-4 text-[var(--nim-error)] text-sm">
          <span>{loadError}</span>
          <button className="text-xs text-[var(--nim-primary)] hover:underline" onClick={() => void reload()}>
            Retry
          </button>
        </div>
      ) : !config ? (
        <div className="py-6 text-sm text-[var(--nim-text-muted)]">Loading…</div>
      ) : isProject && !config.project ? (
        <p className="text-sm text-[var(--nim-text-muted)]">Open a local project to configure its review prompt.</p>
      ) : (
        <>
          <PlaceholderList placeholders={config.placeholders} />
          {levels.map((level) => (
            <LevelEditor
              key={level}
              level={level}
              draft={drafts[level] ?? { mode: 'inherit', text: '' }}
              saved={savedOverride(config, level)}
              sharedStatus={level === 'project-shared' ? config.project?.shared.status : undefined}
              onChange={(draft) => setDrafts((previous) => ({ ...previous, [level]: draft }))}
              startText={() => belowText(level)}
              onSave={(override) => save(level, override)}
            />
          ))}
          <PromptPreview
            segments={preview.segments}
            hasUnsaved={hasUnsaved}
            projectOpen={!!config.project}
          />
        </>
      )}
    </div>
  );
}

function PlaceholderList({ placeholders }: { placeholders: readonly PromptTemplatePlaceholder[] }): JSX.Element {
  return (
    <div className="pr-review-prompt-placeholders mb-5" data-testid="pr-review-prompt-placeholders">
      <div className="text-[13px] font-medium text-[var(--nim-text)] mb-1.5">Placeholders</div>
      <p className="text-[12px] text-[var(--nim-text-muted)] mb-2">
        Filled in when you click Review PR, at every level. Unknown placeholders are left as written.
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {placeholders.map((placeholder) => (
          <span key={placeholder.name} className="text-[12px] text-[var(--nim-text-muted)]">
            <code className="text-[11px] bg-[var(--nim-code-bg)] px-1 py-[1px] rounded text-[var(--nim-text)]">
              {`{{${placeholder.name}}}`}
            </code>{' '}
            {placeholder.description}
          </span>
        ))}
      </div>
    </div>
  );
}

interface LevelEditorProps {
  level: EditableLevel;
  draft: Draft;
  saved: PromptTemplateOverride | null;
  sharedStatus?: SharedStatus;
  onChange: (draft: Draft) => void;
  startText: () => string;
  onSave: (override: PromptTemplateOverride | null) => Promise<void>;
}

function LevelEditor({ level, draft, saved, sharedStatus, onChange, startText, onSave }: LevelEditorProps): JSX.Element {
  const copy = LEVEL_COPY[level];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const isShared = level === 'project-shared';
  const sharedFileExists = !!sharedStatus && sharedStatus.state !== 'missing';
  const dirty = !sameOverride(toOverride(draft), saved);
  const canReset = isShared ? sharedFileExists : !!saved;

  const run = async (override: PromptTemplateOverride | null) => {
    setBusy(true);
    setError(null);
    try {
      await onSave(override);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setConfirmingDelete(false);
    }
  };

  const handleModeChange = (mode: DraftMode) => {
    const text = mode === 'replace' && !draft.text.trim() ? startText() : draft.text;
    onChange({ mode, text });
  };

  const handleReset = () => {
    if (isShared && sharedFileExists && !confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    onChange({ mode: 'inherit', text: '' });
    void run(null);
  };

  return (
    <section
      className="pr-review-prompt-level provider-panel-section py-3 mb-4 border-b border-[var(--nim-border)]"
      data-testid={`pr-review-prompt-level-${level}`}
    >
      <div className="text-[14px] font-semibold text-[var(--nim-text)] mb-1">{copy.title}</div>
      <p className="pr-review-prompt-storage text-[12px] text-[var(--nim-text-muted)] mb-3 flex items-start gap-1.5">
        <MaterialSymbol icon={isShared ? 'folder_shared' : 'lock'} size={14} className="shrink-0 mt-[1px]" />
        <span>{copy.storage}</span>
      </p>

      {sharedStatus?.state === 'ignored' && (
        <div className="pr-review-prompt-ignored flex items-start gap-2 p-2.5 mb-3 rounded-md border border-[var(--nim-warning)] text-[12px] text-[var(--nim-text)]">
          <MaterialSymbol icon="warning" size={14} className="text-[var(--nim-warning)] shrink-0 mt-[1px]" />
          <span>
            {SHARED_PATH} is being ignored because {sharedStatus.reason}. Reviews use the levels below it until the file
            is fixed.
          </span>
        </div>
      )}

      <label className="block text-[12px] font-medium text-[var(--nim-text)] mb-1.5" htmlFor={`pr-review-prompt-mode-${level}`}>
        Mode
      </label>
      <select
        id={`pr-review-prompt-mode-${level}`}
        data-testid={`pr-review-prompt-mode-${level}`}
        className="w-full max-w-sm px-2.5 py-2 mb-3 text-[13px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
        value={draft.mode}
        onChange={(event) => handleModeChange(event.target.value as DraftMode)}
      >
        <option value="inherit">{copy.inherit}</option>
        <option value="replace">Replace the prompt below</option>
        <option value="prepend">Add before the prompt below</option>
        <option value="append">Add after the prompt below</option>
      </select>

      {draft.mode !== 'inherit' && (
        <textarea
          data-testid={`pr-review-prompt-text-${level}`}
          aria-label={`${copy.title} review prompt`}
          className="w-full min-h-[160px] px-2.5 py-2 mb-3 font-mono text-[12px] leading-relaxed bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)] resize-y"
          value={draft.text}
          onChange={(event) => onChange({ mode: draft.mode, text: event.target.value })}
          spellCheck={false}
        />
      )}

      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          data-testid={`pr-review-prompt-save-${level}`}
          className="px-3 py-1.5 rounded text-xs bg-[var(--nim-primary)] text-white border-none disabled:opacity-50 disabled:cursor-not-allowed"
          disabled={!dirty || busy}
          onClick={() => void run(toOverride(draft))}
        >
          {isShared ? `Save to ${SHARED_PATH}` : 'Save'}
        </button>
        <button
          type="button"
          data-testid={`pr-review-prompt-reset-${level}`}
          className="px-3 py-1.5 rounded text-xs bg-[var(--nim-bg-secondary)] text-[var(--nim-text)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)] disabled:opacity-50 disabled:cursor-not-allowed"
          disabled={(!canReset && !dirty) || busy}
          onClick={handleReset}
        >
          {confirmingDelete ? `Delete ${SHARED_PATH}` : 'Reset to default'}
        </button>
        {confirmingDelete && (
          <button
            type="button"
            className="px-3 py-1.5 rounded text-xs bg-transparent text-[var(--nim-text-muted)] border-none hover:underline"
            onClick={() => setConfirmingDelete(false)}
          >
            Cancel
          </button>
        )}
        {error && <span className="text-[12px] text-[var(--nim-error)]">{error}</span>}
      </div>
    </section>
  );
}

function PromptPreview({
  segments,
  hasUnsaved,
  projectOpen,
}: {
  segments: Array<{ level: PromptTemplateLevel; text: string }>;
  hasUnsaved: boolean;
  projectOpen: boolean;
}): JSX.Element {
  return (
    <div className="pr-review-prompt-preview mt-2" data-testid="pr-review-prompt-preview">
      <div className="text-[13px] font-medium text-[var(--nim-text)] mb-1">
        Effective prompt{projectOpen ? ' for this project' : ''}
        {hasUnsaved && <span className="ml-2 text-[11px] font-normal text-[var(--nim-text-faint)]">includes unsaved changes</span>}
      </div>
      {!projectOpen && (
        <p className="text-[12px] text-[var(--nim-text-muted)] mb-2">
          No project is open, so this shows the global and built-in levels only.
        </p>
      )}
      <div className="flex flex-col gap-2">
        {segments.map((segment, index) => (
          <div
            key={`${segment.level}-${index}`}
            className="pr-review-prompt-preview-segment border-l-2 border-[var(--nim-primary)] pl-3"
            data-level={segment.level}
          >
            <div className="text-[11px] uppercase tracking-wide text-[var(--nim-text-faint)] mb-1">
              {PROMPT_TEMPLATE_LEVEL_LABELS[segment.level]}
            </div>
            <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-[var(--nim-text-muted)]">
              {segment.text}
            </pre>
          </div>
        ))}
      </div>
    </div>
  );
}
