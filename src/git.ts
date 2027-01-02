import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function exec(cmd: string, args: string[], cwd: string): Promise<string> {
  const { stdout } = await run(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

// Without optional locks a `status` never rewrites the index under an agent that is working.
export const git = (cwd: string, ...args: string[]) => exec('git', ['--no-optional-locks', ...args], cwd);

/** True when the git command exits 0. */
export const gitOk = (cwd: string, ...args: string[]) =>
  git(cwd, ...args).then(() => true, () => false);
