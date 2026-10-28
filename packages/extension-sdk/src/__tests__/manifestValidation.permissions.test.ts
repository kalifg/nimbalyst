// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { effectiveModulePermissions, validateBackendModules } from '../manifestValidation';

describe('backend module permissions', () => {
  it('accepts ai-session-prompt alongside ai-sessions and keeps it in the effective grant list', () => {
    const issues = validateBackendModules([
      { id: 'inbox', entry: 'backend/index.js', runtime: 'worker-thread', permissions: ['ai-sessions', 'ai-session-prompt'],
        enablement: { default: 'disabled', promptOn: 'firstUse', purpose: 'Send review prompts to PR review sessions.' } },
    ]);
    expect(issues.filter((i) => i.severity !== 'warning')).toEqual([]);
    expect(effectiveModulePermissions(['ai-session-prompt'])).toEqual(['ai-session-prompt']);
  });
});
