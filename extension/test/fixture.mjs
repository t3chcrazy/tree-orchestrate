import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

/** A root checkout with dependencies, plus a worktree made by plain git. */
export function fixture() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'wtm-ext-')));
  const root = join(temp, 'app');
  const outside = join(temp, 'made-by-git');
  mkdirSync(join(root, 'node_modules/dep'), { recursive: true });
  writeFileSync(join(root, 'node_modules/dep/index.js'), 'root');
  git(root, 'init', '-qb', 'main');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(root, 'package-lock.json'), 'v1');
  git(root, 'add', '.gitignore', 'package-lock.json');
  git(root, 'commit', '-qm', 'base');
  git(root, 'worktree', 'add', '-q', '-b', 'outside', outside);
  return { temp, root, outside };
}
