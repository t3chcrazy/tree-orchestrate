import { existsSync, lstatSync, statSync, type Stats } from 'node:fs';
import { appendFile, cp, mkdir, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { exec, git, gitOk } from './git.ts';

export type Method = 'auto' | 'symlink' | 'clone';

export interface Config {
  /** Where new worktrees go, relative to the root checkout. `{repo}` is its folder name. */
  worktreeDir: string;
  /** Folders to reuse from the root: a name (matched at any depth) or a path from the root. */
  link: string[];
  /** Files to copy from the root. `*` matches within one path segment. */
  copy: string[];
  method: Method;
  /** Ignored files that can be deleted with a worktree without asking. */
  disposable: string[];
}

export interface Item {
  path: string;
  kind: 'shared' | 'clone' | 'file';
  /** Why a clone was chosen over a symlink. */
  reason?: string;
  /** Install marker time when cloned, set only when the lockfile differed. */
  stale?: number;
}

export type DepsStatus = 'none' | 'shared' | 'shared-outdated' | 'copy' | 'needs-install' | 'own' | 'missing';

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];
const MARKERS = ['.package-lock.json', '.yarn-integrity', '.modules.yaml'];

const lstat = (p: string): Stats | undefined => lstatSync(p, { throwIfNoEntry: false });
const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);
const read = (p: string) => readFile(p, 'utf8').catch(() => undefined);

export function matches(rel: string, pattern: string): boolean {
  const subject = pattern.includes('/') ? rel : basename(rel);
  const re = pattern.replace(/^\/|\/$/g, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*');
  return new RegExp(`^${re}$`).test(subject);
}

/** Untracked folders and files in the root that the config asks to reuse. */
async function sources(root: string, config: Config) {
  const out = await git(root, 'ls-files', '-z', '--others', '--directory');
  const dirs: string[] = [];
  const files: string[] = [];
  for (const entry of out.split('\0').filter(Boolean)) {
    const rel = entry.replace(/\/$/, '');
    const isDir = entry.endsWith('/') || statSync(join(root, rel), { throwIfNoEntry: false })?.isDirectory();
    if (isDir) {
      if (config.link.some((p) => matches(rel, p))) dirs.push(rel);
    } else if (config.copy.some((p) => matches(rel, p))) files.push(rel);
  }
  return { dirs, files };
}

/** Lockfiles (or, without any, dependency lists) that govern a folder's node_modules. */
async function manifest(tree: string, dir: string): Promise<string> {
  const found: string[] = [];
  for (let d = dir; ; d = dirname(d)) {
    for (const name of LOCKFILES) {
      const text = await read(join(tree, d, name));
      if (text !== undefined) found.push(`${join(d, name)}\n${text}`);
    }
    if (d === '.') break;
  }
  if (found.length) return found.join('\n');
  const pkg = await read(join(tree, dir, 'package.json'));
  if (pkg === undefined) return '';
  try {
    const { dependencies, devDependencies, optionalDependencies } = JSON.parse(pkg);
    return JSON.stringify([dependencies, devDependencies, optionalDependencies]);
  } catch {
    return pkg;
  }
}

/** yarn, pnpm and bun install through a symlinked node_modules, which would change the root. */
async function writesThroughLinks(root: string, rel: string): Promise<boolean> {
  if (basename(rel) !== 'node_modules') return false;
  for (let d = dirname(rel); ; d = dirname(d)) {
    if (['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'].some((f) => existsSync(join(root, d, f)))) return true;
    if (d === '.') return false;
  }
}

async function lockfileDiffers(root: string, tree: string, rel: string): Promise<boolean> {
  if (basename(rel) !== 'node_modules') return false;
  const dir = dirname(rel);
  return (await manifest(root, dir)) !== (await manifest(tree, dir));
}

/**
 * Workspace packages are links from node_modules back into the checkout. Sharing such a folder
 * would make the worktree run the root branch's source.
 */
async function hasWorkspaceLinks(root: string, rel: string): Promise<boolean> {
  if (basename(rel) !== 'node_modules') return false;
  const base = join(root, rel);
  const scan = async (dir: string): Promise<boolean> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, entry.name);
      if (entry.isDirectory() && entry.name.startsWith('@')) {
        if (await scan(full)) return true;
      } else if (entry.isSymbolicLink()) {
        const target = resolve(dir, await readlink(full));
        if (inside(root, target) && !relative(root, target).split(sep).includes('node_modules')) return true;
      }
    }
    return false;
  };
  return scan(base);
}

/** Copy-on-write where the filesystem supports it, so a clone costs little time and disk. */
async function clone(from: string, to: string): Promise<void> {
  const source = await realpath(from);
  try {
    if (process.platform === 'darwin') await exec('cp', ['-c', '-R', source, to], dirname(to));
    else if (process.platform === 'linux') await exec('cp', ['-a', '--reflink=auto', source, to], dirname(to));
    else await cp(source, to, { recursive: true, verbatimSymlinks: true });
  } catch {
    await rm(to, { recursive: true, force: true });
    await cp(source, to, { recursive: true, verbatimSymlinks: true });
  }
}

const marker = (dir: string) =>
  Math.max(0, ...MARKERS.map((m) => statSync(join(dir, m), { throwIfNoEntry: false })?.mtimeMs ?? 0));

const statePath = async (tree: string) =>
  join(resolve(tree, (await git(tree, 'rev-parse', '--git-dir')).trim()), 'tree-orchestrate.json');

export async function readState(tree: string): Promise<Item[]> {
  const text = await read(await statePath(tree));
  return text ? (JSON.parse(text) as Item[]) : [];
}

const writeState = async (tree: string, items: Item[]) =>
  writeFile(await statePath(tree), JSON.stringify(items, null, 2));

/**
 * `node_modules/` in .gitignore does not match a symlink, which would then show as untracked,
 * risk being committed and block `git worktree remove`.
 */
async function ignore(tree: string, rel: string): Promise<void> {
  if (await gitOk(tree, 'check-ignore', '-q', '--', rel)) return;
  const file = resolve(tree, (await git(tree, 'rev-parse', '--git-common-dir')).trim(), 'info', 'exclude');
  await mkdir(dirname(file), { recursive: true });
  const line = `/${rel.split(sep).join('/')}`;
  const current = (await read(file)) ?? '';
  if (current.split('\n').includes(line)) return;
  await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
}

const isOurLink = async (root: string, dest: string) =>
  !!lstat(dest)?.isSymbolicLink() && inside(root, resolve(dirname(dest), await readlink(dest)));

/** A destination is usable only if its parent is a real folder inside the worktree. */
async function parentInside(tree: string, dest: string): Promise<boolean> {
  const parent = await realpath(dirname(dest)).catch(() => undefined);
  return parent !== undefined && inside(tree, parent);
}

export async function link(root: string, tree: string, config: Config): Promise<Item[]> {
  if (root === tree) throw new Error('This is the root checkout; there is nothing to link.');
  const { dirs, files } = await sources(root, config);
  const state = new Map((await readState(tree)).map((i) => [i.path, i]));
  const workspaces = (await Promise.all(dirs.map((d) => hasWorkspaceLinks(root, d)))).includes(true);

  for (const rel of dirs) {
    const dest = join(tree, rel);
    if (!(await parentInside(tree, dest))) continue;
    const differs = await lockfileDiffers(root, tree, rel);
    const reason =
      config.method === 'clone' ? 'clone requested'
      : config.method === 'symlink' ? undefined
      : differs ? 'lockfile differs from root'
      : workspaces && basename(rel) === 'node_modules' ? 'workspace packages must resolve inside this worktree'
      : await writesThroughLinks(root, rel) ? 'this package manager would install into the root through a link'
      : undefined;

    const existing = lstat(dest);
    if (existing) {
      // Only ever replace a symlink we made. Real folders are left alone.
      if (!(await isOurLink(root, dest)) || !reason) continue;
      await rm(dest);
    }
    if (reason) {
      await clone(join(root, rel), dest);
      state.set(rel, { path: rel, kind: 'clone', reason, stale: differs ? marker(dest) : undefined });
    } else {
      await symlink(join(root, rel), dest, 'junction');
      state.set(rel, { path: rel, kind: 'shared' });
    }
    await ignore(tree, rel);
    await writeState(tree, [...state.values()]);
  }

  for (const rel of files) {
    const dest = join(tree, rel);
    if (lstat(dest) || !(await parentInside(tree, dest))) continue;
    await cp(join(root, rel), dest, { dereference: true });
    state.set(rel, { path: rel, kind: 'file' });
    await ignore(tree, rel);
  }

  await writeState(tree, [...state.values()]);
  return [...state.values()];
}

/** Copied files the user has since edited. Removing the worktree would lose those edits. */
export async function editedCopies(root: string, tree: string): Promise<string[]> {
  const edited: string[] = [];
  for (const { path, kind } of await readState(tree)) {
    if (kind !== 'file') continue;
    const mine = await read(join(tree, path));
    if (mine !== undefined && mine !== (await read(join(root, path)))) edited.push(path);
  }
  return edited;
}

/** Ignored files in a worktree that exist nowhere else, so removing it would lose them. */
export async function ignoredFiles(root: string, tree: string, config: Config): Promise<string[]> {
  const out = await git(tree, 'status', '--porcelain', '-z', '--ignored', '--untracked-files=normal');
  const ours = new Set((await readState(tree)).map((i) => i.path));
  const edited = new Set(await editedCopies(root, tree));
  const skip = [...config.link, ...config.disposable];
  const found: string[] = [];
  for (const entry of out.split('\0')) {
    if (!entry.startsWith('!! ')) continue;
    const rel = entry.slice(3).replace(/\/$/, '');
    if (skip.some((p) => matches(rel, p)) || (ours.has(rel) && !edited.has(rel))) continue;
    // A copy that still matches the root's file is not lost with the worktree.
    const mine = await read(join(tree, rel));
    if (mine !== undefined && mine === (await read(join(root, rel)))) continue;
    found.push(rel);
  }
  return found;
}

/** Removes what `link` added. Edited copies are kept unless `force` is set. */
export async function unlink(root: string, tree: string, force = false): Promise<string[]> {
  if (root === tree) throw new Error('This is the root checkout; there is nothing to unlink.');
  const keep = new Set(force ? [] : await editedCopies(root, tree));
  const removed: string[] = [];
  const left: Item[] = [];
  for (const item of await readState(tree)) {
    const dest = join(tree, item.path);
    if (keep.has(item.path)) left.push(item);
    // An install replaced our link with a real folder: that folder is the user's now.
    else if (item.kind === 'shared' && !lstat(dest)?.isSymbolicLink()) continue;
    else if (lstat(dest) && (await parentInside(tree, dest))) {
      // A symlink is removed on its own, never followed into the root.
      if (lstat(dest)!.isSymbolicLink()) await rm(dest);
      else await rm(dest, { recursive: true, force: true });
      removed.push(item.path);
    }
  }
  await writeState(tree, left);
  return removed;
}

export async function status(root: string, tree: string, config: Config): Promise<DepsStatus> {
  if (!existsSync(tree) || root === tree) return 'none';
  const { dirs } = await sources(root, config);
  const state = new Map((await readState(tree)).map((i) => [i.path, i]));
  const found = new Set<DepsStatus>();
  for (const rel of dirs) {
    const dest = join(tree, rel);
    if (!existsSync(dirname(dest))) continue;
    const stat = lstat(dest);
    const item = state.get(rel);
    if (!stat) found.add('missing');
    else if (stat.isSymbolicLink()) {
      found.add((await lockfileDiffers(root, tree, rel)) ? 'shared-outdated' : 'shared');
    } else if (item?.kind === 'clone') {
      found.add(item.stale !== undefined && marker(dest) === item.stale ? 'needs-install' : 'copy');
    } else found.add('own');
  }
  const order: DepsStatus[] = ['shared-outdated', 'needs-install', 'missing', 'copy', 'own', 'shared'];
  return order.find((s) => found.has(s)) ?? 'none';
}
