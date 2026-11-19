// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

let backing: Record<string, unknown> = {};

vi.mock('electron-store', () => {
  class FakeStore {
    path = '/mock/path/app-settings.json';
    get store() {
      return JSON.parse(JSON.stringify(backing));
    }
    get(key: string) {
      return JSON.parse(JSON.stringify(backing))[key];
    }
    set(key: string, value: unknown) {
      backing[key] = JSON.parse(JSON.stringify(value));
    }
    delete(key: string) {
      delete backing[key];
    }
  }
  return { default: FakeStore };
});

async function loadStore() {
  vi.resetModules();
  return import('../store');
}

const work = { id: 'work', provider: 'claude-code', label: 'Work', configDir: '/Users/m/.claude-work' };

describe('agent accounts persistence', () => {
  beforeEach(() => {
    backing = {};
  });

  it('loads state saved by a build without accounts as "no accounts"', async () => {
    backing = { defaultAIModel: 'claude-code:opus-1m' };
    const { getAgentAccounts } = await loadStore();
    expect(getAgentAccounts()).toEqual([]);
  });

  it('keeps the accounts across a second boot and drops corrupt entries on read', async () => {
    const first = await loadStore();
    first.saveAgentAccounts([work as never]);

    backing.agentAccounts = [...(backing.agentAccounts as unknown[]), { id: 'bad', provider: 'claude-code', configDir: 'relative' }];
    const second = await loadStore();
    expect(second.getAgentAccounts()).toEqual([work]);
  });
});
