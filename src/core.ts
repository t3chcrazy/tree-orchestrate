import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { editedCopies, ignoredFiles, link, readState, status, unlink, type Config, type DepsStatus, type Item } from './deps.ts';
import { git, gitOk } from './git.ts';
import { isListening, savedPort } from './ports.ts';
import { stackInfo, type StackInfo } from './stack.ts';

export type { Config, DepsStatus, Item, Method } from './deps.ts';
export type { StackInfo } from './stack.ts';

export const CONFIG_FILE = '.tree-orchestrate.json';
export const DEFAULTS: Config = {
  worktreeDir: '../{repo}.worktrees',
  link: ['node_modules'],
  copy: ['.env*'],
  method: 'auto',
  disposable: ['dist', '.next', 'coverage', '.turbo', '__pycache__', '.DS_Store'],
};

export interface Worktree {
  path: string;
  head: string;
  branch?: string;
  isMain: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

export interface WorktreeInfo extends Worktree {
  /** Uncommitted and untracked files. */
  changes: number;
  base?: string;
  ahead: number;
  behind: number;
  deps: DepsStatus;
  stack?: StackInfo;
  /** The port kept for this worktree, once something has asked for one. */
  port?: number;
  /** Whether something is answering on that port. */
  live?: boolean;
}

/** Every worktree of the repository, whichever tool created it. The root checkout comes first. */
export async function worktrees(cwd: string): Promise<Worktree[]> {
  const out = await git(cwd, 'worktree', 'list', '--porcelain', '-z');
  return out.split('\0\0').filter(Boolean).map((block, index) => {
    const fields = new Map(block.split('\0').map((line) => {
      const [key, ...rest] = line.split(' ');
      return [key, rest.join(' ')] as const;
    }));
    return {
      path: fields.get('worktree')!,
      head: fields.get('HEAD') ?? '',
      branch: fields.get('branch')?.replace('refs/heads/', ''),
      isMain: index === 0,
      bare: fields.has('bare'),
      locked: fields.has('locked'),
      prunable: fields.has('prunable'),
    };
  });
}

/** Defaults, then the repository's config file, then the caller's settings. */
export async function loadConfig(root: string, overrides: Partial<Config> = {}): Promise<Config> {
  const file = join(root, CONFIG_FILE);
  const fromFile = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : {};
  const set = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
  return { ...DEFAULTS, ...fromFile, ...set };
}

/** The folder new worktrees go in, from the `worktreeDir` setting. */
export const worktreeParent = (root: string, config: Config) =>
  resolve(root, config.worktreeDir.replace(/^~(?=\/|$)/, homedir()).replaceAll('{repo}', basename(root)));

export async function context(cwd: string, overrides?: Partial<Config>) {
  const all = await worktrees(cwd);
  const [main] = all;
  if (main.bare) throw new Error('Bare repositories have no root checkout to take dependencies from.');
  return { all, root: main.path, config: await loadConfig(main.path, overrides) };
}

/** Finds a worktree by branch name or by any path inside it. */
export async function find(all: Worktree[], cwd: string, target = '.'): Promise<Worktree> {
  const byBranch = all.find((w) => w.branch === target);
  if (byBranch) return byBranch;
  const path = await realpath(resolve(cwd, target)).catch(() => undefined);
  const top = path && (await git(path, 'rev-parse', '--show-toplevel').catch(() => '')).trim();
  // A worktree whose folder was deleted can still be named by the path git recorded.
  const match = all.find((w) => w.path === top) ?? all.find((w) => w.prunable && w.path === resolve(cwd, target));
  if (!match) throw new Error(`No worktree for '${target}'.`);
  return match;
}

export async function trunkBranch(root: string): Promise<string | undefined> {
  const remote = (await git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').catch(() => '')).trim();
  for (const name of [remote.replace(/^origin\//, ''), 'main', 'master']) {
    if (name && (await gitOk(root, 'rev-parse', '--verify', '-q', `refs/heads/${name}`))) return name;
  }
  return remote || undefined;
}

export async function list(cwd: string, overrides?: Partial<Config>): Promise<WorktreeInfo[]> {
  const { all, root, config } = await context(cwd, overrides);
  const trunk = await trunkBranch(root);
  const branches = all.flatMap((w) => w.branch ?? []);
  return Promise.all(all.map(async (w) => {
    const info: WorktreeInfo = { ...w, changes: 0, base: trunk, ahead: 0, behind: 0, deps: 'none' };
    if (w.prunable || !existsSync(w.path)) return info;
    // One broken worktree must not hide all the others.
    try {
    info.changes = (await git(w.path, 'status', '--porcelain', '--untracked-files=normal')).split('\n').filter(Boolean).length;
    info.port = await savedPort(w.path);
    if (info.port) info.live = await isListening(info.port);
    info.deps = await status(root, w.path, config);
    if (trunk && w.head) {
      const counts = await git(w.path, 'rev-list', '--left-right', '--count', `${trunk}...HEAD`);
      [info.behind, info.ahead] = counts.trim().split(/\s+/).map(Number);
    }
    if (trunk && w.branch && w.branch !== trunk) info.stack = await stackInfo(w.path, w.branch, trunk, branches);
    } catch {
      return info;
    }
    return info;
  }));
}

export async function linkWorktree(cwd: string, target?: string, overrides?: Partial<Config>): Promise<Item[]> {
  const { all, root, config } = await context(cwd, overrides);
  const tree = await find(all, cwd, target);
  if (tree.prunable) throw new Error(`The folder ${tree.path} no longer exists.`);
  return link(root, tree.path, config);
}

/**
 * For agent session hooks: links a worktree that has no dependencies yet, and does nothing
 * anywhere else, including outside a git repository.
 */
export async function autoLink(cwd: string): Promise<{ path: string; items: Item[] } | undefined> {
  if (!(await gitOk(cwd, 'rev-parse', '--show-toplevel'))) return undefined;
  const all = await worktrees(cwd);
  const tree = await find(all, cwd, cwd);
  if (tree.isMain || all[0].bare) return undefined;
  const { root, config } = await context(cwd);
  if ((await status(root, tree.path, config)) !== 'missing') return undefined;
  return { path: tree.path, items: await link(root, tree.path, config) };
}

export async function unlinkWorktree(cwd: string, target?: string, force = false): Promise<string[]> {
  const { all, root } = await context(cwd);
  return unlink(root, (await find(all, cwd, target)).path, force);
}

export interface CreateOptions {
  base?: string;
  path?: string;
  link?: boolean;
}

export async function create(cwd: string, branch: string, options: CreateOptions = {}, overrides?: Partial<Config>) {
  const { root, config } = await context(cwd, overrides);
  await git(root, 'check-ref-format', '--branch', branch);
  if (options.base?.startsWith('-')) throw new Error(`Invalid base '${options.base}'.`);
  const path = options.path
    ? resolve(cwd, options.path)
    : resolve(worktreeParent(root, config), branch.replaceAll('/', '-'));
  await mkdir(resolve(path, '..'), { recursive: true });

  const local = await gitOk(root, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`);
  const remote = (await git(root, 'for-each-ref', '--format=%(refname)', `refs/remotes/*/${branch}`)).trim();
  if (local || (remote && !options.base)) await git(root, 'worktree', 'add', path, branch);
  else await git(root, 'worktree', 'add', '-b', branch, path, options.base ?? 'HEAD');

  const tree = await realpath(path);
  const items = options.link === false ? [] : await link(root, tree, config);
  return { path: tree, items };
}

/** Uncommitted files in a worktree, one `XY path` line each. */
export async function changes(cwd: string, target: string): Promise<string> {
  const { all } = await context(cwd);
  return (await git((await find(all, cwd, target)).path, 'status', '--short')).trimEnd();
}

/** A locked worktree cannot be removed or pruned until it is unlocked. */
export async function lock(cwd: string, target: string, on: boolean): Promise<string> {
  const { all, root } = await context(cwd);
  const tree = await find(all, cwd, target);
  if (tree.isMain) throw new Error('The root checkout cannot be locked.');
  await git(root, 'worktree', on ? 'lock' : 'unlock', tree.path);
  return tree.path;
}

export async function prune(cwd: string): Promise<string> {
  const { root } = await context(cwd);
  return (await git(root, 'worktree', 'prune', '--verbose')).trim();
}

export interface RemoveOptions {
  /** Delete ignored files that exist nowhere else. Uncommitted changes are still refused. */
  discardIgnored?: boolean;
}

/** A rebase or bisect that is paused in a worktree, which removing it would throw away. */
export async function unfinished(tree: string): Promise<'rebase' | 'bisect' | undefined> {
  const dir = resolve(tree, (await git(tree, 'rev-parse', '--git-dir')).trim());
  if (existsSync(join(dir, 'rebase-merge')) || existsSync(join(dir, 'rebase-apply'))) return 'rebase';
  return existsSync(join(dir, 'BISECT_LOG')) ? 'bisect' : undefined;
}

/** Removes a worktree, keeping its branch. Refuses to lose work unless `force` is set. */
export async function remove(cwd: string, target: string, force = false, options: RemoveOptions = {}, overrides?: Partial<Config>): Promise<string> {
  const { all, root, config } = await context(cwd, overrides);
  const tree = await find(all, cwd, target);
  if (tree.isMain) throw new Error('Refusing to remove the root checkout.');
  if (tree.locked) throw new Error('This worktree is locked. Run `git worktree unlock` first.');
  // Nothing on disk to lose: git only has to forget the record.
  if (tree.prunable) {
    await git(root, 'worktree', 'remove', tree.path);
    return tree.path;
  }
  const inner = all.find((w) => w.path.startsWith(tree.path + sep));
  if (inner) throw new Error(`Another worktree lives inside this one: ${inner.path}`);
  // Everything is checked before anything is touched, and every loss is named at once, because
  // `force` agrees to all of them.
  if (!force) {
    const losses: string[] = [];
    const dirty = await git(tree.path, 'status', '--porcelain', '--untracked-files=normal');
    if (dirty.trim()) losses.push(`Uncommitted changes (use --force to discard):\n${dirty.trimEnd()}`);
    const edited = await editedCopies(root, tree.path);
    if (edited.length) losses.push(`Edited copies would be lost (use --force to discard): ${edited.join(', ')}`);
    const midway = await unfinished(tree.path);
    if (midway) losses.push(`A ${midway} is unfinished and would be lost (use --force to discard).`);
    if (!tree.branch && !(await git(root, 'for-each-ref', '--count=1', `--contains=${tree.head}`)).trim()) {
      losses.push(`The commits at this detached HEAD are on no branch and would be lost (use --force to discard). To keep them: git branch <name> ${tree.head.slice(0, 7)}`);
    }
    if (!options.discardIgnored) {
      const ignored = await ignoredFiles(root, tree.path, config);
      if (ignored.length) {
        losses.push(`Ignored files would be deleted (use --discard-ignored to allow it): ${ignored.join(', ')}`);
      }
    }
    if (losses.length) throw new Error(losses.join('\n'));
  }
  // Links go first so that nothing can reach the root's folders through them.
  const linked = (await readState(tree.path)).length > 0;
  if (linked) await unlink(root, tree.path, true);
  try {
    await git(root, 'worktree', 'remove', ...(force ? ['--force'] : []), tree.path);
  } catch (error) {
    // Git can still refuse, for example with submodules. Put the dependencies back.
    if (linked) await link(root, tree.path, config);
    throw error;
  }
  return tree.path;
}
