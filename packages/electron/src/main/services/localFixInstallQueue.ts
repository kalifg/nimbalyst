import { createHash } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { access, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

interface LocalBuildOptions {
  home: string;
  stateDirectory: string;
  packaged: boolean;
  platform: string;
  executablePath: string;
  pid: number;
  coordinatedUpdate?: boolean;
  launchInstaller?: (installer: string, pid: number) => Promise<void>;
}

async function launchAfterExit(installer: string, pid: number): Promise<void> {
  const child = spawn('/bin/sh', [
    '-c',
    'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; exec "$2" --force --approved',
    'nimbalyst-local-install', String(pid), installer,
  ], { detached: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

export async function handOffApprovedLocalBuild(options: LocalBuildOptions): Promise<boolean> {
  if (options.coordinatedUpdate) return false;
  const { home, stateDirectory, packaged, platform, executablePath, pid } = options;
  if (!packaged || platform !== 'darwin'
    || executablePath !== join(home, 'Applications/Nimbalyst.app/Contents/MacOS/Nimbalyst')) return false;

  const approval = join(stateDirectory, 'approved-install.sha256');
  const installing = join(stateDirectory, 'installing.sha256');
  const archive = join(home, 'Applications/.Nimbalyst.app.staged/Contents/Resources/app.asar');
  const installer = join(home, '.local/bin/nimbalyst-swap');
  let approvedHash: string;
  try {
    approvedHash = (await readFile(approval, 'utf8')).trim();
    await access(archive, constants.R_OK);
    await access(installer, constants.X_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!/^[a-f0-9]{64}$/.test(approvedHash)) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== approvedHash) return false;

  // Claim before exiting: a failed installer must not cause a startup loop.
  await rename(approval, installing);
  try {
    await (options.launchInstaller ?? launchAfterExit)(installer, pid);
  } catch (error) {
    await rename(installing, approval);
    throw error;
  }
  return true;
}
