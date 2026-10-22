// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  PROMPT_TEMPLATES,
  composePromptTemplate,
  fillPromptTemplatePlaceholders,
  formatPromptTemplateSources,
  type PrReviewPromptValues,
} from '../promptTemplates';

const BUILTIN = PROMPT_TEMPLATES['pr-review'].defaultTemplate;
const compose = (layers: Parameters<typeof composePromptTemplate>[1]) => composePromptTemplate('pr-review', layers);

const values: PrReviewPromptValues = {
  url: 'https://github.com/nimbalyst/nimbalyst/pull/809',
  remote: 'nimbalyst/nimbalyst',
  prNumber: '809',
  headSha: 'abc123',
  baseBranch: 'main',
  headBranch: 'feature/x',
  title: 'Add {{url}} handling',
  author: 'octocat',
};

describe('composePromptTemplate', () => {
  it('produces exactly the pre-configurable review draft when nothing is configured', () => {
    // Frozen copy of the draft `buildReviewContributionDraft` produced before
    // the prompt became configurable (#1556 wording plus focused verification).
    const remote = 'nimbalyst/nimbalyst';
    const prNumber = 809;
    const url = `https://github.com/${remote}/pull/${prNumber}`;
    const before = [
      `Review pull request ${url} (repo ${remote}, PR #${prNumber}) and report your findings here.`,
      '',
      'Review only: preserve the shared checkout, index, and refs. Do not fix production code, commit, push, merge, or post anything to GitHub.',
      'You may create focused tests or reproduction code and run tests or builds needed to verify correctness and assumptions. Use a separate temporary clone or checkout of the exact PR head; do not fetch into or switch the shared checkout. Give delegated reviewers test-capable tools, not read-only scope.',
      '',
      `1. Read the PR: \`gh pr view ${prNumber} --repo ${remote}\` and \`gh pr diff ${prNumber} --repo ${remote}\`, plus the surrounding code for context.`,
      '2. Look for correctness bugs, regressions, missing tests, and mismatches with the conventions already used in the files it touches.',
      '3. Reply with a one-line recommendation, then the findings most important first, each citing file and line. Include the reviewed head SHA, test commands and results, and any verification limits; distinguish reproduced findings from source inspection and inference.',
    ].join('\n');

    const composed = compose({});
    const filled = fillPromptTemplatePlaceholders(composed.template, values);

    expect(filled).toEqual({ text: before, unknown: [] });
    expect(composed.sources).toEqual(['builtin']);
  });

  it.each([
    ['global', { global: { mode: 'replace' as const, text: 'G' } }],
    ['project-shared', { projectShared: { mode: 'replace' as const, text: 'S' } }],
    ['project-personal', { projectPersonal: { mode: 'replace' as const, text: 'P' } }],
  ])('a replacing %s level alone hides the built-in default', (level, layers) => {
    const composed = compose(layers);
    expect(composed.sources).toEqual([level]);
    expect(composed.template).not.toContain('Review pull request');
  });

  it.each([
    ['prepend', (text: string) => `${text}\n\n${BUILTIN}`],
    ['append', (text: string) => `${BUILTIN}\n\n${text}`],
  ] as const)('%s on any single level wraps the built-in default', (mode, expected) => {
    for (const key of ['global', 'projectShared', 'projectPersonal'] as const) {
      expect(compose({ [key]: { mode, text: '  extra  ' } }).template).toBe(expected('extra'));
    }
  });

  it('applies each pair of levels bottom-up, the higher one over the lower', () => {
    expect(compose({ global: { mode: 'replace', text: 'G' }, projectShared: { mode: 'append', text: 'S' } }))
      .toMatchObject({ template: 'G\n\nS', sources: ['project-shared', 'global'] });
    expect(compose({ global: { mode: 'append', text: 'G' }, projectShared: { mode: 'replace', text: 'S' } }))
      .toMatchObject({ template: 'S', sources: ['project-shared'] });
    expect(compose({ global: { mode: 'replace', text: 'G' }, projectPersonal: { mode: 'prepend', text: 'P' } }))
      .toMatchObject({ template: 'P\n\nG', sources: ['project-personal', 'global'] });
    expect(compose({ projectShared: { mode: 'prepend', text: 'S' }, projectPersonal: { mode: 'replace', text: 'P' } }))
      .toMatchObject({ template: 'P', sources: ['project-personal'] });
  });

  it('stacks prepends and appends in level order around everything below', () => {
    const composed = compose({
      global: { mode: 'append', text: 'G' },
      projectShared: { mode: 'prepend', text: 'S' },
      projectPersonal: { mode: 'append', text: 'P' },
    });
    expect(composed.template).toBe(`S\n\n${BUILTIN}\n\nG\n\nP`);
    expect(composed.segments.map((segment) => segment.level)).toEqual(['project-shared', 'builtin', 'global', 'project-personal']);
    expect(composed.sources).toEqual(['project-personal', 'project-shared', 'global', 'builtin']);
  });

  it('gives the personal project level the last word over the shared file and global', () => {
    const composed = compose({
      global: { mode: 'replace', text: 'G' },
      projectShared: { mode: 'replace', text: 'S' },
      projectPersonal: { mode: 'replace', text: 'P' },
    });
    expect(composed).toMatchObject({ template: 'P', sources: ['project-personal'] });
  });

  it('treats blank or malformed levels as not configured', () => {
    const composed = compose({
      global: { mode: 'replace', text: '   ' },
      projectShared: { mode: 'sideways' as never, text: 'S' },
    });
    expect(composed).toMatchObject({ template: BUILTIN, sources: ['builtin'] });
  });
});

describe('fillPromptTemplatePlaceholders', () => {
  it('fills every known placeholder, once, and leaves unknown ones as written', () => {
    const template = PROMPT_TEMPLATES['pr-review'].placeholders.map(({ name }) => `${name}={{${name}}}`).join(' ');
    const filled = fillPromptTemplatePlaceholders(`${template} {{ prNumber }} {{reviewer}} {{reviewer}} {{notes}}`, values);

    expect(filled.text).toBe(
      'url=https://github.com/nimbalyst/nimbalyst/pull/809 remote=nimbalyst/nimbalyst prNumber=809 headSha=abc123 ' +
        'baseBranch=main headBranch=feature/x title=Add {{url}} handling author=octocat 809 {{reviewer}} {{reviewer}} {{notes}}',
    );
    expect(filled.unknown).toEqual(['reviewer', 'notes']);
  });
});

describe('formatPromptTemplateSources', () => {
  it('names the contributing levels, highest first', () => {
    expect(formatPromptTemplateSources('pr-review', ['project-shared', 'global'])).toBe('Review prompt: project (shared) + global');
    expect(formatPromptTemplateSources('pr-review', [])).toBe('Review prompt: built-in');
  });
});
