/**
 * Main-process side of the configurable panel prompts: reads and writes each
 * level and resolves a prompt when the user starts the action. Composition and
 * placeholder rules live in `shared/promptTemplates.ts`.
 *
 * Levels and where they are saved:
 *   global            app settings (`promptTemplates`)
 *   project-shared    `<workspace>/.nimbalyst/prompts/<id>.md`, committed with the repo
 *   project-personal  the private workspace store (`promptTemplateOverrides`)
 *
 * The shared file is repository-controlled text placed into an agent prompt.
 * It is only read from inside the workspace (a symlink that resolves outside
 * it is ignored), is capped at PROMPT_TEMPLATE_MAX_BYTES, and anything wrong
 * with it falls back to the levels below with a warning, never an error: a
 * bad file must not stop a review from starting.
 */

import { promises as fs, type Stats } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
  PROMPT_TEMPLATES,
  PROMPT_TEMPLATE_MAX_BYTES,
  composePromptTemplate,
  fillPromptTemplatePlaceholders,
  isPromptTemplateMode,
  normalizePromptTemplateOverride,
  promptTemplateByteLength,
  sharedPromptTemplateRelativePath,
  type PromptTemplateId,
  type PromptTemplateLevel,
  type PromptTemplateOverride,
  type PromptTemplatePlaceholder,
} from '../../../shared/promptTemplates';
import {
  getGlobalPromptTemplate,
  getProjectPromptTemplate,
  saveProjectPromptTemplate,
  setGlobalPromptTemplate,
} from '../../utils/store';
import { logger } from '../../utils/logger';

export type SharedPromptTemplateStatus =
  | { state: 'missing' }
  | { state: 'loaded'; override: PromptTemplateOverride }
  | { state: 'ignored'; reason: string };

export interface SharedPromptTemplateRead {
  relativePath: string;
  status: SharedPromptTemplateStatus;
}

const FRONTMATTER_PATTERN = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** Parse a shared prompt file: optional YAML frontmatter (`mode:`), then the template. */
export function parseSharedPromptTemplate(raw: string): { override: PromptTemplateOverride } | { error: string } {
  const content = raw.replace(/^\uFEFF/, '');
  let body = content;
  let mode: unknown = 'replace';
  if (/^---[ \t]*\r?\n/.test(content)) {
    const match = FRONTMATTER_PATTERN.exec(content);
    if (!match) return { error: 'its frontmatter has no closing ---' };
    let data: unknown;
    try {
      data = match[1] ? yaml.load(match[1], { schema: yaml.CORE_SCHEMA }) : null;
    } catch (error) {
      return { error: `its frontmatter is not valid YAML (${error instanceof Error ? error.message.split('\n')[0] : String(error)})` };
    }
    if (data !== null && data !== undefined) {
      if (typeof data !== 'object' || Array.isArray(data)) return { error: 'its frontmatter is not a key: value mapping' };
      const declared = (data as { mode?: unknown }).mode;
      if (declared !== undefined) mode = declared;
    }
    body = content.slice(match[0].length);
  }
  if (!isPromptTemplateMode(mode)) return { error: `its mode must be replace, prepend or append, not ${JSON.stringify(mode)}` };
  if (!body.trim()) return { error: 'it is empty' };
  return { override: { mode, text: body.trim() } };
}

export function serializeSharedPromptTemplate(override: PromptTemplateOverride): string {
  const text = `${override.text.trim()}\n`;
  return override.mode === 'replace' ? text : `---\nmode: ${override.mode}\n---\n\n${text}`;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function sharedPromptPath(workspacePath: string, id: PromptTemplateId): string {
  return path.join(workspacePath, ...sharedPromptTemplateRelativePath(id).split('/'));
}

export async function readSharedPromptTemplate(workspacePath: string, id: PromptTemplateId): Promise<SharedPromptTemplateRead> {
  const relativePath = sharedPromptTemplateRelativePath(id);
  const ignored = (reason: string): SharedPromptTemplateRead => ({ relativePath, status: { state: 'ignored', reason } });
  const filePath = sharedPromptPath(workspacePath, id);
  try {
    await fs.lstat(filePath);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { relativePath, status: { state: 'missing' } };
    return ignored(`it could not be read (${code ?? String(error)})`);
  }
  let resolved: string;
  let root: string;
  try {
    [root, resolved] = await Promise.all([fs.realpath(workspacePath), fs.realpath(filePath)]);
  } catch (error) {
    return ignored(`it could not be resolved (${errorCode(error) ?? String(error)})`);
  }
  if (!isInside(root, resolved)) return ignored('it resolves outside the project folder');
  let raw: string;
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) return ignored('it is not a regular file');
    if (stat.size > PROMPT_TEMPLATE_MAX_BYTES) return ignored(`it is larger than ${PROMPT_TEMPLATE_MAX_BYTES / 1024} KB`);
    raw = await fs.readFile(resolved, 'utf8');
  } catch (error) {
    return ignored(`it could not be read (${errorCode(error) ?? String(error)})`);
  }
  if (promptTemplateByteLength(raw) > PROMPT_TEMPLATE_MAX_BYTES) {
    return ignored(`it is larger than ${PROMPT_TEMPLATE_MAX_BYTES / 1024} KB`);
  }
  const parsed = parseSharedPromptTemplate(raw);
  if ('error' in parsed) return ignored(parsed.error);
  return { relativePath, status: { state: 'loaded', override: parsed.override } };
}

/**
 * Make sure `dir` and each existing ancestor below `root` resolve inside it,
 * so `mkdir -p` cannot create folders through a symlink that leaves the project.
 */
async function assertDirectoryInside(root: string, workspacePath: string, dir: string): Promise<void> {
  let current = workspacePath;
  for (const part of path.relative(workspacePath, dir).split(path.sep)) {
    current = path.join(current, part);
    let resolved: string;
    try {
      resolved = await fs.realpath(current);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    if (!isInside(root, resolved)) throw new Error(`${path.relative(workspacePath, current)} resolves outside the project folder`);
  }
}

/**
 * Write (or, for null, delete) a prompt's shared file. Touches only
 * `.nimbalyst/prompts/<id>.md` and the folders above it.
 */
export async function writeSharedPromptTemplate(
  workspacePath: string,
  id: PromptTemplateId,
  override: PromptTemplateOverride | null,
): Promise<void> {
  const filePath = sharedPromptPath(workspacePath, id);
  const dir = path.dirname(filePath);
  const root = await fs.realpath(workspacePath);
  await assertDirectoryInside(root, workspacePath, dir);

  let existing: Stats | null = null;
  try {
    existing = await fs.lstat(filePath);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  if (existing?.isSymbolicLink()) {
    throw new Error(`${sharedPromptTemplateRelativePath(id)} is a symlink; edit the file it points to instead`);
  }

  const normalized = normalizePromptTemplateOverride(override);
  if (!normalized) {
    if (existing) await fs.unlink(filePath);
    return;
  }
  const content = serializeSharedPromptTemplate(normalized);
  if (promptTemplateByteLength(content) > PROMPT_TEMPLATE_MAX_BYTES) {
    throw new Error(`The prompt is larger than ${PROMPT_TEMPLATE_MAX_BYTES / 1024} KB`);
  }
  await fs.mkdir(dir, { recursive: true });
  await assertDirectoryInside(root, workspacePath, dir);
  await fs.writeFile(filePath, content, 'utf8');
}

export type EditablePromptTemplateLevel = Exclude<PromptTemplateLevel, 'builtin'>;

export async function savePromptTemplateLevel(options: {
  id: PromptTemplateId;
  level: EditablePromptTemplateLevel;
  workspacePath?: string;
  override: PromptTemplateOverride | null;
}): Promise<void> {
  const { id, level, workspacePath, override } = options;
  if (override && promptTemplateByteLength(override.text) > PROMPT_TEMPLATE_MAX_BYTES) {
    throw new Error(`The prompt is larger than ${PROMPT_TEMPLATE_MAX_BYTES / 1024} KB`);
  }
  if (level === 'global') {
    setGlobalPromptTemplate(id, override);
    return;
  }
  if (!workspacePath) throw new Error('workspacePath is required for a project prompt');
  if (level === 'project-personal') saveProjectPromptTemplate(workspacePath, id, override);
  else await writeSharedPromptTemplate(workspacePath, id, override);
}

export interface PromptTemplateConfig {
  id: PromptTemplateId;
  builtin: string;
  placeholders: readonly PromptTemplatePlaceholder[];
  global: PromptTemplateOverride | null;
  /** Null when no project is open. */
  project: {
    personal: PromptTemplateOverride | null;
    shared: SharedPromptTemplateRead;
  } | null;
}

export async function getPromptTemplateConfig(id: PromptTemplateId, workspacePath?: string): Promise<PromptTemplateConfig> {
  const definition = PROMPT_TEMPLATES[id];
  return {
    id,
    builtin: definition.defaultTemplate,
    placeholders: definition.placeholders,
    global: getGlobalPromptTemplate(id),
    project: workspacePath
      ? { personal: getProjectPromptTemplate(workspacePath, id), shared: await readSharedPromptTemplate(workspacePath, id) }
      : null,
  };
}

export interface ResolvedPromptTemplate {
  text: string;
  sources: PromptTemplateLevel[];
  warnings: string[];
}

const warnedTemplates = new Set<string>();

/** Test seam: forget which templates have already logged unknown placeholders. */
export function resetPromptTemplateWarnings(): void {
  warnedTemplates.clear();
}

/** Compose the levels configured right now and fill the placeholders. Never throws on a bad shared file. */
export async function resolvePromptTemplate(
  id: PromptTemplateId,
  workspacePath: string | undefined,
  values: Readonly<Record<string, string>>,
): Promise<ResolvedPromptTemplate> {
  const warnings: string[] = [];
  const shared = workspacePath ? await readSharedPromptTemplate(workspacePath, id) : null;
  if (shared?.status.state === 'ignored') {
    const warning = `Ignoring ${shared.relativePath}: ${shared.status.reason}`;
    warnings.push(warning);
    logger.main.warn(`[PromptTemplates] ${warning}`, { workspacePath });
  }
  const composed = composePromptTemplate(id, {
    global: getGlobalPromptTemplate(id),
    projectShared: shared?.status.state === 'loaded' ? shared.status.override : null,
    projectPersonal: workspacePath ? getProjectPromptTemplate(workspacePath, id) : null,
  });

  const knownValues: Record<string, string> = {};
  for (const { name } of PROMPT_TEMPLATES[id].placeholders) {
    if (typeof values[name] === 'string') knownValues[name] = values[name];
  }
  const filled = fillPromptTemplatePlaceholders(composed.template, knownValues);
  if (filled.unknown.length > 0) {
    const warning = `Unknown placeholders left as written: ${filled.unknown.map((name) => `{{${name}}}`).join(', ')}`;
    warnings.push(warning);
    const key = `${id}\0${composed.template}`;
    if (!warnedTemplates.has(key)) {
      if (warnedTemplates.size >= 100) warnedTemplates.clear();
      warnedTemplates.add(key);
      logger.main.warn(`[PromptTemplates] ${id}: ${warning}`, { sources: composed.sources });
    }
  }
  return { text: filled.text, sources: composed.sources, warnings };
}
