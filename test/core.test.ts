import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { create, linkWorktree, list, remove, unlinkWorktree } from '../src/core.ts';

let temp: string;
let root: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const commit = (cwd: string, file: string, text: string) => {
  write(join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', file);
};
const isLink = (p: string) => lstatSync(p).isSymbolicLink();
const info = async (branch: string) => (await list(root)).find((w) => w.branch === branch)!;

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'wtm-')));
  root = join(temp, 'app');
  mkdirSync(root);
  git(root, 'init', '-qb', 'main');
  // The trailing slash is the case that does not match a symlink.
  commit(root, '.gitignore', 'node_modules/\n.env\n');
  commit(root, 'package-lock.json', 'v1');
  write(join(root, 'node_modules/dep/index.js'), 'root');
  write(join(root, '.env'), 'SECRET=1');
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

test('create shares node_modules, copies env files and stays clean', async () => {
  const { path } = await create(root, 'feature/x');
  assert.equal(path, join(temp, 'app.worktrees', 'feature-x'));
  assert.ok(isLink(join(path, 'node_modules')));
  assert.equal(readFileSync(join(path, '.env'), 'utf8'), 'SECRET=1');
  assert.equal(git(path, 'status', '--porcelain'), '');
  assert.equal((await info('feature/x')).deps, 'shared');
});

test('a different lockfile gets a private copy that does not touch the root', async () => {
  git(root, 'switch', '-qc', 'other');
  commit(root, 'package-lock.json', 'v2');
  git(root, 'switch', '-q', 'main');
  const { path, items } = await create(root, 'other');
  assert.ok(!isLink(join(path, 'node_modules')));
  assert.equal(items.find((i) => i.path === 'node_modules')?.reason, 'lockfile differs from root');
  writeFileSync(join(path, 'node_modules/dep/index.js'), 'changed');
  assert.equal(readFileSync(join(root, 'node_modules/dep/index.js'), 'utf8'), 'root');
});

test('a shared link is reported outdated, and relinking replaces it with a copy', async () => {
  const { path } = await create(root, 'feature');
  commit(path, 'package-lock.json', 'v2');
  assert.equal((await info('feature')).deps, 'shared-outdated');
  await linkWorktree(root, 'feature');
  assert.ok(!isLink(join(path, 'node_modules')));
  assert.ok(existsSync(join(root, 'node_modules/dep/index.js')));
});

test('works with a worktree made by plain git anywhere, and never overwrites a real folder', async () => {
  const path = join(temp, 'elsewhere', 'deep');
  git(root, 'worktree', 'add', '-q', '--detach', path);
  write(join(path, 'node_modules/mine'), 'keep');
  await linkWorktree(path);
  assert.equal(readFileSync(join(path, 'node_modules/mine'), 'utf8'), 'keep');
  assert.equal((await list(root)).find((w) => w.path === path)!.deps, 'own');
  await unlinkWorktree(path);
  assert.ok(existsSync(join(path, 'node_modules/mine')));
});

test('workspace packages resolve inside the worktree, not the root', async () => {
  commit(root, 'packages/lib/index.js', 'lib');
  symlinkSync('../packages/lib', join(root, 'node_modules/lib'));
  const { path } = await create(root, 'ws');
  assert.equal(realpathSync(join(path, 'node_modules/lib')), join(path, 'packages/lib'));
});

test('links nested package folders', async () => {
  commit(root, 'packages/a/index.js', 'a');
  write(join(root, 'packages/a/node_modules/x/index.js'), 'x');
  const { path } = await create(root, 'mono');
  assert.ok(isLink(join(path, 'packages/a/node_modules')));
  assert.equal(git(path, 'status', '--porcelain'), '');
});

test('remove refuses to lose work, then removes without touching the root', async () => {
  const { path } = await create(root, 'gone');
  write(join(path, 'new.txt'), 'work');
  await assert.rejects(remove(root, 'gone'), /Uncommitted/);
  rmSync(join(path, 'new.txt'));
  writeFileSync(join(path, '.env'), 'SECRET=2');
  await assert.rejects(remove(root, 'gone'), /Edited copies/);
  await remove(root, 'gone', true);
  assert.ok(!existsSync(path));
  assert.ok(existsSync(join(root, 'node_modules/dep/index.js')));
  await assert.rejects(remove(root, 'main', true), /root checkout/);
});

test('settings from the repository file and the caller change the behaviour', async () => {
  write(join(root, '.tree-orchestrate.json'), JSON.stringify({ worktreeDir: '../trees', method: 'clone' }));
  const first = await create(root, 'one');
  assert.equal(first.path, join(temp, 'trees', 'one'));
  assert.ok(!isLink(join(first.path, 'node_modules')));
  const second = await create(root, 'two', {}, { method: 'symlink' });
  assert.ok(isLink(join(second.path, 'node_modules')));
});

test('reports stacks and a parent that moved', async () => {
  const a = (await create(root, 'a')).path;
  commit(a, 'a.txt', 'a');
  const b = (await create(root, 'b', { base: 'a' })).path;
  commit(b, 'b.txt', 'b');
  assert.deepEqual((await info('b')).stack, { parent: 'a', needsRestack: false, source: 'git' });
  assert.equal((await info('a')).stack, undefined);
  commit(a, 'a2.txt', 'a2');
  assert.deepEqual((await info('b')).stack, { parent: 'a', needsRestack: true, source: 'git' });
  assert.equal((await info('a')).stack, undefined);
});

test('package managers that write through links get a private copy', async () => {
  commit(root, 'yarn.lock', 'y');
  const { path } = await create(root, 'yarned');
  assert.ok(!isLink(join(path, 'node_modules')));
});

test('unlink leaves a folder that an install put in place of the link', async () => {
  const { path } = await create(root, 'installed');
  rmSync(join(path, 'node_modules'));
  write(join(path, 'node_modules/new'), 'mine');
  await unlinkWorktree(root, 'installed');
  assert.ok(existsSync(join(path, 'node_modules/new')));
});

test('a worktree whose folder was deleted can be removed by path or branch', async () => {
  const first = await create(root, 'gone-by-path');
  const second = await create(root, 'gone-by-name');
  rmSync(first.path, { recursive: true, force: true });
  rmSync(second.path, { recursive: true, force: true });
  await assert.rejects(linkWorktree(root, first.path), /no longer exists/);
  await remove(root, first.path);
  await remove(root, 'gone-by-name');
  assert.equal((await list(root)).length, 1);
});
