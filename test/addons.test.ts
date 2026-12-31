import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const cli = resolve(import.meta.dirname, '../src/cli.ts');
const read = (file: string) => readFileSync(resolve(import.meta.dirname, '..', file), 'utf8');
let temp: string;
let root: string;
let tree: string;

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'wtm-hook-')));
  root = join(temp, 'app');
  tree = join(temp, 'wt');
  mkdirSync(join(root, 'node_modules/dep'), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  git('init', '-qb', 'main');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'base');
  git('worktree', 'add', '-q', '-b', 'feature', tree);
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

/** Runs the hook from a folder unrelated to the session, as agy does. */
const hook = (agent: string, input: string) =>
  spawnSync(process.execPath, [cli, 'auto', '--hook', agent], { cwd: temp, input, encoding: 'utf8' });

test('the Codex hook links the session worktree and says so', () => {
  const run = hook('codex', JSON.stringify({ cwd: tree, hook_event_name: 'SessionStart' }));
  assert.equal(run.status, 0);
  assert.match(run.stdout, /linked node_modules/);
  assert.ok(lstatSync(join(tree, 'node_modules')).isSymbolicLink());
  // A second session has nothing to do and adds nothing to the context.
  assert.equal(hook('codex', JSON.stringify({ cwd: tree })).stdout, '');
});

test('the agy hook uses the workspace paths and always answers with JSON', () => {
  const run = hook('agy', JSON.stringify({ workspacePaths: [tree], cwd: temp }));
  assert.match(JSON.parse(run.stdout).injectSteps[0].systemMessage.systemMessage, /linked node_modules/);
  assert.ok(lstatSync(join(tree, 'node_modules')).isSymbolicLink());
  for (const input of [JSON.stringify({ workspacePaths: [root] }), JSON.stringify({ cwd: temp }), 'not json']) {
    const quiet = hook('agy', input);
    assert.equal(quiet.status, 0);
    assert.deepEqual(JSON.parse(quiet.stdout), {});
  }
});

test('both add-ons ship the same skill and valid manifests', () => {
  assert.equal(read('addons/codex/skills/worktrees/SKILL.md'), read('addons/agy/skills/worktrees/SKILL.md'));
  for (const file of ['addons/codex/.codex-plugin/plugin.json', 'addons/codex/hooks/hooks.json', 'addons/agy/plugin.json', 'addons/agy/hooks.json', '.agents/plugins/marketplace.json']) {
    JSON.parse(read(file));
  }
});

test('every installable folder carries the root license', () => {
  for (const folder of ['extension', 'claude-mod', 'addons/codex', 'addons/agy']) {
    assert.equal(read(`${folder}/LICENSE`), read('LICENSE'), folder);
  }
});
