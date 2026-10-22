// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PromptTemplateOverride } from '../../../../shared/promptTemplates';

const mocks = vi.hoisted(() => ({
  global: new Map<string, PromptTemplateOverride>(),
  personal: new Map<string, PromptTemplateOverride>(),
  saveProject: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../utils/store', () => ({
  getGlobalPromptTemplate: (id: string) => mocks.global.get(id) ?? null,
  setGlobalPromptTemplate: (id: string, override: PromptTemplateOverride | null) => {
    if (override) mocks.global.set(id, override);
    else mocks.global.delete(id);
  },
  getProjectPromptTemplate: (workspacePath: string, id: string) => mocks.personal.get(`${workspacePath}\0${id}`) ?? null,
  saveProjectPromptTemplate: (workspacePath: string, id: string, override: PromptTemplateOverride | null) => {
    mocks.saveProject(workspacePath, id, override);
    if (override) mocks.personal.set(`${workspacePath}\0${id}`, override);
    else mocks.personal.delete(`${workspacePath}\0${id}`);
  },
}));

vi.mock('../../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: mocks.warn, error: vi.fn(), debug: vi.fn() } },
}));

import {
  readSharedPromptTemplate,
  resetPromptTemplateWarnings,
  resolvePromptTemplate,
  savePromptTemplateLevel,
} from '../PromptTemplateService';

let base: string;
let workspace: string;
let outside: string;

function writeShared(content: string): string {
  const file = path.join(workspace, '.nimbalyst', 'prompts', 'pr-review.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();
}

const status = async () => (await readSharedPromptTemplate(workspace, 'pr-review')).status;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-templates-')));
  workspace = path.join(base, 'workspace');
  outside = path.join(base, 'outside');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  mocks.global.clear();
  mocks.personal.clear();
  mocks.saveProject.mockReset();
  mocks.warn.mockReset();
  resetPromptTemplateWarnings();
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('readSharedPromptTemplate', () => {
  it('reads a file without frontmatter as a replacement, and mode from frontmatter', async () => {
    writeShared('Team review for {{url}}\n');
    expect(await status()).toEqual({ state: 'loaded', override: { mode: 'replace', text: 'Team review for {{url}}' } });

    writeShared('---\nmode: append\n---\n\nAlso check the docs.\n');
    expect(await status()).toEqual({ state: 'loaded', override: { mode: 'append', text: 'Also check the docs.' } });
  });

  it('reports a missing file as missing, not as a problem', async () => {
    expect(await status()).toEqual({ state: 'missing' });
  });

  it.each([
    ['empty', ''],
    ['empty after its frontmatter', '---\nmode: prepend\n---\n   \n'],
    ['invalid YAML frontmatter', '---\nmode: [append\n---\nBody'],
    ['an unknown mode', '---\nmode: sideways\n---\nBody'],
    ['frontmatter that is not a mapping', '---\n- append\n---\nBody'],
    ['unclosed frontmatter', '---\nmode: append\nBody'],
  ])('ignores a file that is %s', async (_label, content) => {
    writeShared(content);
    expect((await status()).state).toBe('ignored');
  });

  it('ignores a file over 32 KB', async () => {
    writeShared('x'.repeat(32 * 1024 + 1));
    expect(await status()).toEqual({ state: 'ignored', reason: 'it is larger than 32 KB' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('ignores an unreadable file', async () => {
    const file = writeShared('Body');
    fs.chmodSync(file, 0o000);
    expect((await status()).state).toBe('ignored');
    fs.chmodSync(file, 0o644);
  });

  it.skipIf(process.platform === 'win32')('ignores symlinks that leave the workspace, at the file or a folder', async () => {
    fs.writeFileSync(path.join(outside, 'prompt.md'), 'Outside text');
    fs.mkdirSync(path.join(workspace, '.nimbalyst', 'prompts'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'prompt.md'), path.join(workspace, '.nimbalyst', 'prompts', 'pr-review.md'));
    expect(await status()).toEqual({ state: 'ignored', reason: 'it resolves outside the project folder' });

    fs.rmSync(path.join(workspace, '.nimbalyst'), { recursive: true });
    fs.mkdirSync(path.join(outside, 'prompts'));
    fs.writeFileSync(path.join(outside, 'prompts', 'pr-review.md'), 'Outside text');
    fs.symlinkSync(outside, path.join(workspace, '.nimbalyst'));
    expect(await status()).toEqual({ state: 'ignored', reason: 'it resolves outside the project folder' });
  });

  it.skipIf(process.platform === 'win32')('follows a symlink that stays inside the workspace', async () => {
    fs.writeFileSync(path.join(workspace, 'REVIEW.md'), 'Inside text');
    fs.mkdirSync(path.join(workspace, '.nimbalyst', 'prompts'), { recursive: true });
    fs.symlinkSync(path.join(workspace, 'REVIEW.md'), path.join(workspace, '.nimbalyst', 'prompts', 'pr-review.md'));
    expect(await status()).toEqual({ state: 'loaded', override: { mode: 'replace', text: 'Inside text' } });
  });
});

describe('resolvePromptTemplate', () => {
  const values = { url: 'https://github.com/o/r/pull/7', remote: 'o/r', prNumber: '7' };

  it('layers the personal project level over the shared file over global', async () => {
    mocks.global.set('pr-review', { mode: 'replace', text: 'Global {{prNumber}}' });
    writeShared('---\nmode: append\n---\nShared {{remote}}');
    mocks.personal.set(`${workspace}\0pr-review`, { mode: 'prepend', text: 'Mine' });

    const resolved = await resolvePromptTemplate('pr-review', workspace, values);

    expect(resolved).toEqual({
      text: 'Mine\n\nGlobal 7\n\nShared o/r',
      sources: ['project-personal', 'project-shared', 'global'],
      warnings: [],
    });
  });

  it('falls back below a bad shared file with a warning instead of failing', async () => {
    mocks.global.set('pr-review', { mode: 'replace', text: 'Global' });
    writeShared('---\nmode: sideways\n---\nShared');

    const resolved = await resolvePromptTemplate('pr-review', workspace, values);

    expect(resolved.text).toBe('Global');
    expect(resolved.sources).toEqual(['global']);
    expect(resolved.warnings).toHaveLength(1);
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('.nimbalyst/prompts/pr-review.md'), expect.anything());
  });

  it('warns about unknown placeholders once per template', async () => {
    mocks.global.set('pr-review', { mode: 'replace', text: '{{url}} {{reviewer}}' });

    const first = await resolvePromptTemplate('pr-review', workspace, values);
    await resolvePromptTemplate('pr-review', workspace, values);

    expect(first.text).toBe('https://github.com/o/r/pull/7 {{reviewer}}');
    expect(mocks.warn).toHaveBeenCalledOnce();
  });
});

describe('savePromptTemplateLevel', () => {
  it('saves "just for me" to the private workspace store and nothing in the repository', async () => {
    const override = { mode: 'append' as const, text: 'Mine' };
    await savePromptTemplateLevel({ id: 'pr-review', level: 'project-personal', workspacePath: workspace, override });

    expect(mocks.saveProject).toHaveBeenCalledWith(workspace, 'pr-review', override);
    expect(listFiles(workspace)).toEqual([]);
  });

  it('saves "shared with the team" as .nimbalyst/prompts/pr-review.md only, and reads it back', async () => {
    fs.writeFileSync(path.join(workspace, 'README.md'), 'readme');
    await savePromptTemplateLevel({
      id: 'pr-review',
      level: 'project-shared',
      workspacePath: workspace,
      override: { mode: 'prepend', text: 'Team first' },
    });

    expect(mocks.saveProject).not.toHaveBeenCalled();
    expect(listFiles(workspace)).toEqual(['.nimbalyst/prompts/pr-review.md', 'README.md']);
    expect(await status()).toEqual({ state: 'loaded', override: { mode: 'prepend', text: 'Team first' } });

    await savePromptTemplateLevel({ id: 'pr-review', level: 'project-shared', workspacePath: workspace, override: null });
    expect(listFiles(workspace)).toEqual(['README.md']);
  });

  it.skipIf(process.platform === 'win32')('refuses to write through a symlink or into a folder outside the workspace', async () => {
    const override = { mode: 'replace' as const, text: 'Team' };
    fs.mkdirSync(path.join(workspace, '.nimbalyst', 'prompts'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'target.md'), path.join(workspace, '.nimbalyst', 'prompts', 'pr-review.md'));
    await expect(
      savePromptTemplateLevel({ id: 'pr-review', level: 'project-shared', workspacePath: workspace, override }),
    ).rejects.toThrow(/symlink/);

    fs.rmSync(path.join(workspace, '.nimbalyst'), { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, '.nimbalyst'));
    await expect(
      savePromptTemplateLevel({ id: 'pr-review', level: 'project-shared', workspacePath: workspace, override }),
    ).rejects.toThrow(/outside the project folder/);
    expect(listFiles(outside)).toEqual([]);
  });

  it('refuses a prompt over 32 KB at every level', async () => {
    const override = { mode: 'replace' as const, text: 'x'.repeat(32 * 1024 + 1) };
    for (const level of ['global', 'project-personal', 'project-shared'] as const) {
      await expect(savePromptTemplateLevel({ id: 'pr-review', level, workspacePath: workspace, override })).rejects.toThrow(/32 KB/);
    }
    expect(mocks.global.size + mocks.personal.size).toBe(0);
    expect(listFiles(workspace)).toEqual([]);
  });
});
