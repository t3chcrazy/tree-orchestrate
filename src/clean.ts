import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { context, create, remove, trunkBranch, unfinished, type Config, type Worktree } from './core.ts';
import { editedCopies, ignoredFiles } from './deps.ts';
import { git, gitOk } from './git.ts';

const run = promisify(execFile);

/**
 * `ancestor`: nothing on it is missing from the trunk. `squashed`: its changes are there anyway.
 * `empty`: it has commits of its own that change nothing, so it may only just have been started.
 */
export type Landed = 'ancestor' | 'squashed' | 'empty' | 'no' | 'unknown';

export interface Candidate {
  path: string;
  branch?: string;
  head: string;
  landed: Landed;
  /** Why it is safe, in words. */
  reason: string;
  /** Why it must not be removed. Empty means it can be. */
  blockers: string[];
  /** Ignored files that exist only here. */
  alsoDeletes: string[];
  /** Safe enough to be ticked before the person looks. */
  ready: boolean;
}

export interface Removed {
  path: string;
  branch?: string;
  head: string;
  branchDeleted: boolean;
  error?: string;
}

/** Compares with the local and the remote trunk, as either may be the newer one. */
export async function landed(root: string, head: string, targets: string[]): Promise<Landed> {
  for (const target of targets) {
    if (await gitOk(root, 'merge-base', '--is-ancestor', head, target)) return 'ancestor';
  }
  for (const target of targets) {
    const base = (await git(root, 'merge-base', target, head).catch(() => '')).trim();
    if (base && (await git(root, 'rev-parse', `${base}^{tree}`)) === (await git(root, 'rev-parse', `${head}^{tree}`))) return 'empty';
  }
  let unknown = !targets.length;
  for (const target of targets) {
    try {
      // Merging it in would change nothing, so a squash or rebase already brought the work over.
      const merged = (await git(root, 'merge-tree', '--write-tree', target, head)).split('\n')[0];
      if (merged === (await git(root, 'rev-parse', `${target}^{tree}`)).trim()) return 'squashed';
    } catch (error) {
      // Exit 1 is a conflict: definitely not landed. Anything else, such as old git, is no proof.
      if ((error as { code?: unknown }).code !== 1) unknown = true;
    }
  }
  return unknown ? 'unknown' : 'no';
}

export async function targetsFor(root: string): Promise<{ trunk?: string; targets: string[] }> {
  const trunk = await trunkBranch(root);
  if (!trunk) return { targets: [] };
  const name = trunk.replace(/^origin\//, '');
  const targets: string[] = [];
  for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
    if (await gitOk(root, 'rev-parse', '--verify', '-q', ref)) targets.push(ref);
  }
  return { trunk: name, targets };
}

/**
 * Deletes a branch whose work is safe elsewhere. `git branch -d` refuses squash-merged ones, so
 * those are proved landed and dropped only if they still point at the commit that was proved.
 */
export async function dropBranch(cwd: string, branch: string, head: string): Promise<void> {
  const { all, root } = await context(cwd);
  const { targets } = await targetsFor(root);
  if (!all.some((w) => w.branch === branch) && (await landed(root, head, targets)) === 'squashed') {
    await git(root, 'update-ref', '-d', `refs/heads/${branch}`, head);
    await git(root, 'config', '--remove-section', `branch.${branch}`).catch(() => {});
  } else await git(root, 'branch', '-d', branch);
}

/** Folders that running processes are working in. Undefined when that cannot be checked. */
async function busyFolders(): Promise<string[] | undefined> {
  let out: string;
  try {
    // A dead network mount can hang lsof, and every panel refresh waits for this.
    out = (await run('lsof', ['-a', '-d', 'cwd', '-Fn'], { timeout: 3000, maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (error) {
    const failed = error as { stdout?: string; killed?: boolean };
    // lsof exits 1 for processes it may not inspect, and still lists the rest.
    out = failed.killed ? '' : failed.stdout ?? '';
  }
  return out ? out.split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1)) : undefined;
}

const within = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);

/** Hours since the worktree's HEAD last moved. */
async function idleHours(tree: string): Promise<number> {
  const dir = resolve(tree, (await git(tree, 'rev-parse', '--git-dir')).trim());
  const log = join(dir, 'logs', 'HEAD');
  return (Date.now() - statSync(existsSync(log) ? log : dir).mtimeMs) / 3_600_000;
}

export interface ScanOptions {
  /** A worktree with no commits of its own looks merged, so it must also have been left alone. */
  minIdleHours?: number;
  fetch?: boolean;
}

/** Every worktree whose work is already in the trunk, with what stands in the way of removing it. */
export async function candidates(cwd: string, options: ScanOptions = {}, overrides?: Partial<Config>): Promise<Candidate[]> {
  const { all, root, config } = await context(cwd, overrides);
  if (options.fetch) await git(root, 'fetch', '--prune', 'origin');
  const { trunk, targets } = await targetsFor(root);
  const here = (await git(cwd, 'rev-parse', '--show-toplevel').catch(() => '')).trim();
  const busy = await busyFolders();
  const minIdle = options.minIdleHours ?? 24;

  const check = async (w: Worktree): Promise<Candidate | undefined> => {
    if (w.isMain || w.prunable || !existsSync(w.path) || (trunk && w.branch === trunk)) return undefined;
    const state = await landed(root, w.head, targets);
    if (state !== 'ancestor' && state !== 'squashed' && state !== 'empty') return undefined;
    const blockers: string[] = [];
    if (w.locked) blockers.push('locked');
    if (w.path === here) blockers.push('you are in it');
    if (all.some((o) => o !== w && within(w.path, o.path))) blockers.push('holds another worktree');
    if ((await git(w.path, 'status', '--porcelain', '--untracked-files=normal')).trim()) blockers.push('uncommitted changes');
    else if ((await editedCopies(root, w.path)).length) blockers.push('edited copies of root files');
    if (busy?.some((folder) => within(w.path, folder))) blockers.push('a process is running in it');
    if (state !== 'squashed' && (await idleHours(w.path)) < minIdle) blockers.push('used recently');
    const midway = await unfinished(w.path);
    if (midway) blockers.push(`unfinished ${midway}`);
    if (!w.branch && !(await git(root, 'for-each-ref', '--count=1', `--contains=${w.head}`)).trim()) {
      blockers.push('commits on no branch');
    }
    const alsoDeletes = blockers.length ? [] : await ignoredFiles(root, w.path, config);
    const reason = state === 'squashed' ? `Changes are already in ${trunk}`
      : state === 'empty' ? 'Its commits change nothing. The branch is kept'
      : `No commits missing from ${trunk}`;
    return {
      path: w.path, branch: w.branch, head: w.head, landed: state, reason,
      blockers,
      alsoDeletes,
      ready: state !== 'empty' && !blockers.length && !alsoDeletes.length && !!busy,
    };
  };

  const found = await Promise.all(all.map((w) => check(w).catch(() => undefined)));
  return found.filter((c): c is Candidate => !!c);
}

export interface Pick {
  path: string;
  /** The commit the person saw. A worktree that has moved since is left alone. */
  head: string;
  /** The ignored files the person agreed to delete. */
  seen?: string[];
}

/** Removes the picked worktrees and their landed branches, rechecking each one first. */
export async function clean(
  cwd: string, picks: Pick[], options: ScanOptions & { keepBranch?: boolean } = {}, overrides?: Partial<Config>,
): Promise<Removed[]> {
  const done: Removed[] = [];
  for (const pick of picks) {
    const { all, root } = await context(cwd, overrides);
    const now = (await candidates(cwd, { minIdleHours: options.minIdleHours }, overrides)).find((c) => c.path === pick.path);
    const result: Removed = { path: pick.path, branch: now?.branch, head: pick.head, branchDeleted: false };
    done.push(result);
    try {
      if (!now) throw new Error('No longer ready to clean up.');
      if (now.blockers.length) throw new Error(`Cannot remove: ${now.blockers.join(', ')}.`);
      if (now.head !== pick.head) throw new Error('It has new commits since you looked.');
      const unseen = now.alsoDeletes.filter((f) => !pick.seen?.includes(f));
      if (unseen.length) throw new Error(`Ignored files would be deleted: ${unseen.join(', ')}`);
      await remove(cwd, now.path, false, { discardIgnored: true }, overrides);
      // Another worktree stacked on this branch still needs it as its base.
      let needed = false;
      for (const other of all) {
        if (other.path === now.path || other.isMain || !other.head || other.head === now.head) continue;
        if (await gitOk(root, 'merge-base', '--is-ancestor', now.head, other.head)) needed ||= now.landed === 'squashed';
      }
      // Commits that change nothing exist only on their branch.
      if (now.branch && !options.keepBranch && !needed && now.landed !== 'empty') {
        // Deletes only if the branch still points at the commit that was checked.
        await git(root, 'update-ref', '-d', `refs/heads/${now.branch}`, now.head);
        await git(root, 'config', '--remove-section', `branch.${now.branch}`).catch(() => {});
        result.branchDeleted = true;
      }
    } catch (error) {
      result.error = (error as Error).message;
    }
  }
  return done;
}

/** Puts back a cleaned worktree and its branch. Ignored files are not restored. */
export async function restore(cwd: string, removed: Removed, overrides?: Partial<Config>): Promise<string> {
  const { root } = await context(cwd, overrides);
  if (!removed.branch) {
    await git(root, 'worktree', 'add', '--detach', removed.path, removed.head);
    return removed.path;
  }
  if (removed.branchDeleted) {
    // An earlier try may have made the branch and then failed, so an identical one is fine.
    const now = (await git(root, 'rev-parse', '--verify', '-q', `refs/heads/${removed.branch}`).catch(() => '')).trim();
    if (now && now !== removed.head) throw new Error(`Branch ${removed.branch} now points elsewhere. The removed commit is ${removed.head}.`);
    if (!now) await git(root, 'branch', removed.branch, removed.head);
  }
  return (await create(cwd, removed.branch, { path: removed.path }, overrides)).path;
}
