import { exec, git, gitOk } from './git.ts';

export interface StackInfo {
  parent: string;
  needsRestack: boolean;
  source: 'gh-stack' | 'git';
  pr?: { number: number; url: string; state: string };
}

interface GhStack {
  trunk: string;
  branches: { name: string; needsRebase: boolean; pr?: StackInfo['pr'] }[];
}

/** Reads `gh stack`'s own record. Undefined when gh is absent or the branch is not stacked. */
async function fromGh(cwd: string, branch: string): Promise<StackInfo | undefined> {
  try {
    const stack = JSON.parse(await exec('gh', ['stack', 'view', '--json'], cwd)) as GhStack;
    const i = stack.branches.findIndex((b) => b.name === branch);
    if (i < 0) return undefined;
    return {
      parent: i === 0 ? stack.trunk : stack.branches[i - 1].name,
      needsRestack: stack.branches[i].needsRebase,
      source: 'gh-stack',
      pr: stack.branches[i].pr,
    };
  } catch {
    return undefined;
  }
}

/** Infers the parent from commit history for stacks made without `gh stack`. */
async function fromGit(cwd: string, branch: string, trunk: string, others: string[]): Promise<StackInfo | undefined> {
  const list = await git(cwd, 'for-each-ref', '--format=%(refname:short)', `--merged=${branch}`, `--no-merged=${trunk}`, 'refs/heads');
  let best: { parent: string; distance: number } | undefined;
  for (const parent of list.split('\n').filter((b) => b && b !== branch)) {
    const distance = Number(await git(cwd, 'rev-list', '--count', `${parent}..${branch}`));
    // A branch at the same commit is a twin, not a parent.
    if (distance > 0 && (!best || distance < best.distance)) best = { parent, distance };
  }
  if (best) return { parent: best.parent, needsRestack: false, source: 'git' };

  // The parent may have moved since: its reflog still remembers where this branch forked from it.
  for (const parent of others.filter((b) => b !== branch && b !== trunk)) {
    const fork = (await git(cwd, 'merge-base', '--fork-point', parent, branch).catch(() => '')).trim();
    if (!fork || (await gitOk(cwd, 'merge-base', '--is-ancestor', fork, trunk))) continue;
    if (await gitOk(cwd, 'merge-base', '--is-ancestor', parent, branch)) continue;
    // Skip children: their history contains this branch's tip, or they were created at the fork.
    if (await gitOk(cwd, 'merge-base', '--is-ancestor', branch, parent)) continue;
    const created = (await git(cwd, 'reflog', 'show', '--format=%H', parent)).trim().split('\n').pop();
    if (created === fork) continue;
    return { parent, needsRestack: true, source: 'git' };
  }
  return undefined;
}

export const stackInfo = async (cwd: string, branch: string, trunk: string, others: string[]) =>
  (await fromGh(cwd, branch)) ?? (await fromGit(cwd, branch, trunk, others));
