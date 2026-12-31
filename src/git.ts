import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function exec(cmd: string, args: string[], cwd: string): Promise<string> {
  const { stdout } = await run(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

export const git = (cwd: string, ...args: string[]) => exec('git', args, cwd);

/** True when the git command exits 0. */
export const gitOk = (cwd: string, ...args: string[]) =>
  git(cwd, ...args).then(() => true, () => false);
