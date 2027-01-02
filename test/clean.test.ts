import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { candidates, clean, restore } from '../src/clean.ts';
import { create, list, remove } from '../src/core.ts';
import { match, shellInit } from '../src/nav.ts';
import { isListening, portFor } from '../src/ports.ts';

let temp: string;
let root: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
const commit = (cwd: string, file: string, text: string) => {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', file);
};
const scan = () => candidates(root, { minIdleHours: 0 });
const named = async (branch: string) => (await scan()).find((c) => c.branch === branch);
const hasBranch = (name: string) => git(root, 'branch', '--list', name).trim() !== '';

/** A branch in its own worktree whose work reaches main as one squashed commit. */
async function squashed(name: string) {
  const { path } = await create(root, name);
  commit(path, `${name}.txt`, name);
  git(root, 'merge', '--squash', '-q', name);
  git(root, 'commit', '-qm', `squash ${name}`);
  return path;
}

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'wtm-clean-')));
  root = join(temp, 'app');
  mkdirSync(root);
  git(root, 'init', '-qb', 'main');
  commit(root, '.gitignore', 'node_modules/\n.env\n*.db\ndist/\n');
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

test('finds squash-merged work, leaves unfinished work, and can undo', async () => {
  const path = await squashed('done');
  const open = (await create(root, 'open')).path;
  commit(open, 'open.txt', 'x');
  const found = await scan();
  assert.deepEqual(found.map((c) => [c.branch, c.landed, c.ready]), [['done', 'squashed', true]]);
  const [result] = await clean(root, [{ path, head: found[0].head }], { minIdleHours: 0 });
  assert.equal(result.error, undefined);
  assert.ok(result.branchDeleted && !existsSync(path) && !hasBranch('done'));
  assert.equal(await restore(root, result), path);
  assert.ok(existsSync(join(path, 'done.txt')) && hasBranch('done'));
});

test('a fresh branch is only offered once it has been left alone', async () => {
  await create(root, 'fresh');
  const [now] = await candidates(root);
  assert.deepEqual(now.blockers, ['used recently']);
  assert.equal((await named('fresh'))!.ready, true);
});

test('uncommitted work and locks block; ignored files need to be agreed to', async () => {
  const dirty = await squashed('dirty');
  writeFileSync(join(dirty, 'new.txt'), 'wip');
  const locked = await squashed('locked');
  git(root, 'worktree', 'lock', locked);
  const data = await squashed('data');
  writeFileSync(join(data, 'local.db'), 'only here');
  mkdirSync(join(data, 'dist'));
  writeFileSync(join(data, 'dist/out.js'), 'build');
  assert.deepEqual((await named('dirty'))!.blockers, ['uncommitted changes']);
  assert.deepEqual((await named('locked'))!.blockers, ['locked']);
  const found = (await named('data'))!;
  assert.deepEqual([found.ready, found.alsoDeletes], [false, ['local.db']]);
  await assert.rejects(remove(root, 'data'), /local\.db/);
  const [refused] = await clean(root, [{ path: data, head: found.head }], { minIdleHours: 0 });
  assert.match(refused.error!, /Ignored files/);
  const [done] = await clean(root, [{ path: data, head: found.head, seen: found.alsoDeletes }], { minIdleHours: 0 });
  assert.equal(done.error, undefined);
});

test('leaves a worktree that moved after it was previewed, and one in use', async () => {
  const path = await squashed('moved');
  const before = (await named('moved'))!;
  commit(path, 'later.txt', 'later');
  const [result] = await clean(root, [{ path, head: before.head }], { minIdleHours: 0 });
  assert.match(result.error!, /No longer|new commits/);
  assert.ok(existsSync(path));

  const busy = await squashed('busy');
  const child = spawn('sleep', ['5'], { cwd: busy, stdio: 'ignore' });
  await new Promise((done) => child.once('spawn', done));
  assert.deepEqual((await named('busy'))!.blockers, ['a process is running in it']);
  child.kill();
});

test('never loses commits that are only on a detached HEAD', async () => {
  const path = join(temp, 'loose');
  git(root, 'worktree', 'add', '-q', '--detach', path);
  commit(path, 'only.txt', 'only');
  await assert.rejects(remove(root, path), /detached HEAD/);
  assert.equal((await scan()).length, 0);
});

test('go matches the closest name first', () => {
  const tree = (branch: string) => ({ path: `/w/${branch}`, branch, head: 'a', isMain: false, bare: false, locked: false, prunable: false });
  const trees = [tree('login'), tree('fix-login'), tree('logging')];
  assert.deepEqual(match(trees, 'login').map((w) => w.branch), ['login']);
  assert.deepEqual(match(trees, 'log').map((w) => w.branch), ['login', 'logging']);
  assert.deepEqual(match(trees, 'fxl').map((w) => w.branch), ['fix-login']);
  assert.match(shellInit('zsh'), /cd "\$out"/);
});

test('each worktree keeps its own port and shows when something answers', async () => {
  const a = (await create(root, 'a')).path;
  const b = (await create(root, 'b')).path;
  const first = await portFor(a, [a, b]);
  assert.equal(await portFor(a, [a, b]), first);
  assert.notEqual(await portFor(b, [a, b]), first);
  const server = createServer().listen(first, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  assert.ok(await isListening(first));
  assert.deepEqual((await list(root)).filter((w) => w.branch === 'a').map((w) => [w.port, w.live]), [[first, true]]);
  server.close();
});

test('commits that change nothing are never pre-picked, and their branch is kept', async () => {
  const { path } = await create(root, 'started');
  git(path, 'commit', '--allow-empty', '-qm', 'start work');
  assert.deepEqual((await candidates(root))[0].blockers, ['used recently']);
  const later = (await named('started'))!;
  assert.deepEqual([later.landed, later.ready], ['empty', false]);
  const [done] = await clean(root, [{ path, head: later.head }], { minIdleHours: 0 });
  assert.deepEqual([done.error, done.branchDeleted, hasBranch('started')], [undefined, false, true]);
});

test('every loss is named at once, so force never deletes something unmentioned', async () => {
  const path = await squashed('both');
  writeFileSync(join(path, 'both.txt'), 'edited');
  writeFileSync(join(path, 'local.db'), 'only here');
  await assert.rejects(remove(root, 'both'), (e: Error) => /Uncommitted/.test(e.message) && /local\.db/.test(e.message));
});

test('a paused rebase is kept', async () => {
  const path = await squashed('paused');
  execFileSync('git', ['rebase', '-i', 'HEAD~1'], { cwd: path, env: { ...process.env, GIT_SEQUENCE_EDITOR: 'sed -i.bak s/^pick/edit/', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, stdio: 'ignore' });
  assert.ok((await candidates(root, { minIdleHours: 0 })).every((c) => c.blockers.includes('unfinished rebase')));
  await assert.rejects(remove(root, path), /rebase is unfinished/);
});

test('undo can be tried again after it half worked', async () => {
  const path = await squashed('retry');
  const [gone] = await clean(root, [{ path, head: (await named('retry'))!.head }], { minIdleHours: 0 });
  git(root, 'branch', 'retry', gone.head);
  assert.equal(await restore(root, gone), path);
});
