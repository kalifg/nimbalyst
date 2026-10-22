/**
 * Configurable prompts for panel actions (today: the PR panel's "Review PR").
 *
 * A prompt is built bottom-up from four levels: the built-in default, then the
 * global setting, then the project's shared file
 * (`.nimbalyst/prompts/<id>.md`), then the project's private setting. Each
 * level either replaces everything below it or adds its text before or after
 * it, the same prepend/append semantics as the voice agent's custom prompt.
 * Placeholders are filled once, after composition, so every level (the
 * built-in default included) goes through the same substitution.
 *
 * Pure: no Node or DOM dependencies, so the settings preview composes with the
 * same code the main process uses to resolve a draft.
 */

export const PROMPT_TEMPLATE_IDS = ['pr-review'] as const;
export type PromptTemplateId = typeof PROMPT_TEMPLATE_IDS[number];

export const PROMPT_TEMPLATE_MODES = ['replace', 'prepend', 'append'] as const;
export type PromptTemplateMode = typeof PROMPT_TEMPLATE_MODES[number];

/** Levels from lowest to highest precedence. */
export const PROMPT_TEMPLATE_LEVELS = ['builtin', 'global', 'project-shared', 'project-personal'] as const;
export type PromptTemplateLevel = typeof PROMPT_TEMPLATE_LEVELS[number];

/** One configured level. Text that is empty after trimming counts as not configured. */
export interface PromptTemplateOverride {
  mode: PromptTemplateMode;
  text: string;
}

/** Templates larger than this are refused (settings) or ignored (shared file). */
export const PROMPT_TEMPLATE_MAX_BYTES = 32 * 1024;

export const PROMPT_TEMPLATE_LEVEL_LABELS: Record<PromptTemplateLevel, string> = {
  builtin: 'built-in',
  global: 'global',
  'project-shared': 'project (shared)',
  'project-personal': 'project (just for me)',
};

export interface PromptTemplatePlaceholder {
  name: string;
  description: string;
}

export interface PromptTemplateDefinition {
  id: PromptTemplateId;
  /** Names the prompt in the source note: "Review prompt: global". */
  label: string;
  defaultTemplate: string;
  placeholders: readonly PromptTemplatePlaceholder[];
}

const PR_REVIEW_DEFAULT_TEMPLATE = [
  'Review pull request {{url}} (repo {{remote}}, PR #{{prNumber}}) and report your findings here.',
  '',
  'Review only: preserve the shared checkout, index, and refs. Do not fix production code, commit, push, merge, or post anything to GitHub.',
  'You may create focused tests or reproduction code and run tests or builds needed to verify correctness and assumptions. Use a separate temporary clone or checkout of the exact PR head; do not fetch into or switch the shared checkout. Give delegated reviewers test-capable tools, not read-only scope.',
  '',
  '1. Read the PR: `gh pr view {{prNumber}} --repo {{remote}}` and `gh pr diff {{prNumber}} --repo {{remote}}`, plus the surrounding code for context.',
  '2. Look for correctness bugs, regressions, missing tests, and mismatches with the conventions already used in the files it touches.',
  '3. Reply with a one-line recommendation, then the findings most important first, each citing file and line. Include the reviewed head SHA, test commands and results, and any verification limits; distinguish reproduced findings from source inspection and inference.',
].join('\n');

export const PROMPT_TEMPLATES: Record<PromptTemplateId, PromptTemplateDefinition> = {
  'pr-review': {
    id: 'pr-review',
    label: 'Review prompt',
    // #1556: a self-contained prompt, not a repo-private slash command.
    defaultTemplate: PR_REVIEW_DEFAULT_TEMPLATE,
    placeholders: [
      { name: 'url', description: 'Pull request web URL' },
      { name: 'remote', description: 'owner/repo' },
      { name: 'prNumber', description: 'Pull request number' },
      { name: 'headSha', description: 'Head commit SHA' },
      { name: 'baseBranch', description: 'Branch the PR merges into' },
      { name: 'headBranch', description: 'Branch the PR comes from' },
      { name: 'title', description: 'Pull request title' },
      { name: 'author', description: 'Author login' },
    ],
  },
};

export function isPromptTemplateId(value: unknown): value is PromptTemplateId {
  return typeof value === 'string' && (PROMPT_TEMPLATE_IDS as readonly string[]).includes(value);
}

export function isPromptTemplateMode(value: unknown): value is PromptTemplateMode {
  return typeof value === 'string' && (PROMPT_TEMPLATE_MODES as readonly string[]).includes(value);
}

/** A well-formed, non-empty override, or null. Never throws. */
export function normalizePromptTemplateOverride(value: unknown): PromptTemplateOverride | null {
  if (!value || typeof value !== 'object') return null;
  const { mode, text } = value as { mode?: unknown; text?: unknown };
  if (!isPromptTemplateMode(mode) || typeof text !== 'string' || !text.trim()) return null;
  return { mode, text };
}

/** UTF-8 byte length, without Node's Buffer. */
export function promptTemplateByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export interface PromptTemplateLayers {
  global?: PromptTemplateOverride | null;
  projectShared?: PromptTemplateOverride | null;
  projectPersonal?: PromptTemplateOverride | null;
}

export interface PromptTemplateSegment {
  level: PromptTemplateLevel;
  text: string;
}

export interface ComposedPromptTemplate {
  /** The template with placeholders still in place. */
  template: string;
  /** Contributing parts in draft order, for the settings preview. */
  segments: PromptTemplateSegment[];
  /** Contributing levels, highest precedence first, for the source note. */
  sources: PromptTemplateLevel[];
}

const SEGMENT_SEPARATOR = '\n\n';

export function composePromptTemplate(id: PromptTemplateId, layers: PromptTemplateLayers): ComposedPromptTemplate {
  let segments: PromptTemplateSegment[] = [{ level: 'builtin', text: PROMPT_TEMPLATES[id].defaultTemplate }];
  const ordered: Array<[PromptTemplateLevel, PromptTemplateOverride | null | undefined]> = [
    ['global', layers.global],
    ['project-shared', layers.projectShared],
    ['project-personal', layers.projectPersonal],
  ];
  for (const [level, raw] of ordered) {
    const override = normalizePromptTemplateOverride(raw);
    if (!override) continue;
    const segment = { level, text: override.text.trim() };
    if (override.mode === 'replace') segments = [segment];
    else if (override.mode === 'prepend') segments = [segment, ...segments];
    else segments = [...segments, segment];
  }
  const levels = new Set(segments.map((segment) => segment.level));
  return {
    template: segments.map((segment) => segment.text).join(SEGMENT_SEPARATOR),
    segments,
    sources: [...PROMPT_TEMPLATE_LEVELS].reverse().filter((level) => levels.has(level)),
  };
}

const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * Fill `{{name}}` placeholders in one pass, so a value that itself contains
 * `{{...}}` (a PR title, say) is never expanded again. Unknown names are left
 * as written and reported, in first-seen order, without duplicates.
 */
export function fillPromptTemplatePlaceholders(
  template: string,
  values: Readonly<Record<string, string>>,
): { text: string; unknown: string[] } {
  const unknown: string[] = [];
  const text = template.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(values, name)) return values[name];
    if (!unknown.includes(name)) unknown.push(name);
    return match;
  });
  return { text, unknown };
}

/** "Review prompt: project (shared) + global". */
export function formatPromptTemplateSources(id: PromptTemplateId, sources: readonly PromptTemplateLevel[]): string {
  const levels = sources.length > 0 ? sources : (['builtin'] as const);
  return `${PROMPT_TEMPLATES[id].label}: ${levels.map((level) => PROMPT_TEMPLATE_LEVEL_LABELS[level]).join(' + ')}`;
}

/** Workspace-relative location of a prompt's shared file, `/`-separated. */
export function sharedPromptTemplateRelativePath(id: PromptTemplateId): string {
  return `.nimbalyst/prompts/${id}.md`;
}

export type PrReviewPromptValues = {
  url: string;
  remote: string;
  prNumber: string;
  headSha: string;
  baseBranch: string;
  headBranch: string;
  title: string;
  author: string;
};

/** Session metadata key recording where a launch draft came from. */
export const PROMPT_TEMPLATE_SESSION_METADATA_KEY = 'promptTemplate';

export interface PromptTemplateSessionMetadata {
  id: PromptTemplateId;
  sources: PromptTemplateLevel[];
}

export function readPromptTemplateSessionMetadata(metadata: unknown): PromptTemplateSessionMetadata | null {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.[PROMPT_TEMPLATE_SESSION_METADATA_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const { id, sources } = raw as { id?: unknown; sources?: unknown };
  if (!isPromptTemplateId(id) || !Array.isArray(sources)) return null;
  const levels = sources.filter((level): level is PromptTemplateLevel =>
    (PROMPT_TEMPLATE_LEVELS as readonly string[]).includes(level as string));
  return { id, sources: levels };
}
