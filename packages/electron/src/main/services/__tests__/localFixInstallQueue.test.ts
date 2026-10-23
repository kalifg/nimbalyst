// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { handOffApprovedLocalBuild } from '../localFixInstallQueue';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'local fixes '));
  directories.push(home);
  const state = join(home, '.local/state/nimbalyst-update');
  const resources = join(home, 'Applications/.Nimbalyst.app.staged/Contents/Resources');
  const installer = join(home, '.local/bin/nimbalyst-swap');
  await mkdir(state, { recursive: true });
  await mkdir(resources, { recursive: true });
  await mkdir(join(home, '.local/bin'), { recursive: true });
  await writeFile(installer, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(join(resources, 'app.asar'), 'approved build');
  const digest = createHash('sha256').update('approved build').digest('hex');
  const launchInstaller = vi.fn().mockResolvedValue(undefined);
  const options = {
    home, stateDirectory: state, packaged: true, platform: 'darwin',
    executablePath: join(home, 'Applications/Nimbalyst.app/Contents/MacOS/Nimbalyst'),
    pid: 123, launchInstaller,
  };
  return { state, resources, digest, options, launchInstaller };
}

describe('approved local build startup', () => {
  it('does not launch a competing legacy installer in a managed build', async () => {
    const f = await fixture();
    await writeFile(join(f.state, 'approved-install.sha256'), f.digest);
    expect(await handOffApprovedLocalBuild({ ...f.options, coordinatedUpdate: true })).toBe(false);
    expect(f.launchInstaller).not.toHaveBeenCalled();
    expect(await readFile(join(f.state, 'approved-install.sha256'), 'utf8')).toBe(f.digest);
  });

  it('leaves unapproved builds alone and consumes approval only once', async () => {
    const f = await fixture();
    expect(await handOffApprovedLocalBuild(f.options)).toBe(false);
    expect(f.launchInstaller).not.toHaveBeenCalled();
    await writeFile(join(f.state, 'approved-install.sha256'), f.digest);
    expect(await handOffApprovedLocalBuild(f.options)).toBe(true);
    expect(f.launchInstaller).toHaveBeenCalledOnce();
    expect(await readFile(join(f.state, 'installing.sha256'), 'utf8')).toBe(f.digest);
    expect(await handOffApprovedLocalBuild(f.options)).toBe(false);
    expect(f.launchInstaller).toHaveBeenCalledOnce();
  });

  it('rejects a replacement artifact and ignores dev and other installations', async () => {
    const f = await fixture();
    await writeFile(join(f.state, 'approved-install.sha256'), f.digest);
    await writeFile(join(f.resources, 'app.asar'), 'new unapproved build');
    expect(await handOffApprovedLocalBuild(f.options)).toBe(false);
    await writeFile(join(f.resources, 'app.asar'), 'approved build');
    expect(await handOffApprovedLocalBuild({ ...f.options, packaged: false })).toBe(false);
    expect(await handOffApprovedLocalBuild({ ...f.options, platform: 'linux' })).toBe(false);
    expect(await handOffApprovedLocalBuild({ ...f.options, executablePath: '/Applications/Nimbalyst.app/Contents/MacOS/Nimbalyst' })).toBe(false);
    expect(f.launchInstaller).not.toHaveBeenCalled();
  });

  it('restores approval if the detached installer cannot start', async () => {
    const f = await fixture();
    await writeFile(join(f.state, 'approved-install.sha256'), f.digest);
    f.launchInstaller.mockRejectedValue(new Error('spawn failed'));
    await expect(handOffApprovedLocalBuild(f.options)).rejects.toThrow('spawn failed');
    expect(await readFile(join(f.state, 'approved-install.sha256'), 'utf8')).toBe(f.digest);
  });

  it('launches the detached installer with approved arguments and paths containing spaces', async () => {
    const f = await fixture();
    const bin = join(f.options.home, '.local/bin');
    await writeFile(join(bin, 'nimbalyst-swap'),
      '#!/bin/sh\nprintf "%s" "$*" > "${0%/*}/launched"\n', { mode: 0o700 });
    await writeFile(join(f.state, 'approved-install.sha256'), f.digest);
    expect(await handOffApprovedLocalBuild({
      ...f.options, pid: 2147483647, launchInstaller: undefined,
    })).toBe(true);
    await vi.waitFor(async () => {
      expect(await readFile(join(bin, 'launched'), 'utf8')).toBe('--force --approved');
    });
  });
});
