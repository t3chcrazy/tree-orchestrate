import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { diff, fileHistory, graph, group, lanes, renamed } from '../src/insight.ts';

test('a merge opens a second lane that closes where the branches split', () => {
  const rows = lanes([
    { sha: 'm', parents: ['a', 'b'] },
    { sha: 'b', parents: ['base'] },
    { sha: 'a', parents: ['base'] },
    { sha: 'base', parents: [] },
  ]);
  assert.deepEqual(rows.map((r) => r.lane), [0, 1, 0, 0]);
  assert.deepEqual(rows[0].to, [0, 1]);
  assert.deepEqual(rows[3].from, [0, 1]);
});

test('rename notation gives the path before and after', () => {
  assert.deepEqual(renamed('src/{old => new}/a.ts'), ['src/old/a.ts', 'src/new/a.ts']);
  assert.deepEqual(renamed('src/{ => sub}/a.ts'), ['src/a.ts', 'src/sub/a.ts']);
  assert.deepEqual(renamed('a => b'), ['a', 'b']);
  assert.deepEqual(renamed('plain'), ['plain']);
});

test('graph, file history across a rename, and diff read a real repository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wtm-insight-'));
  const g = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
  g('init', '-qb', 'main');
  writeFileSync(join(dir, 'one.txt'), 'a\nb\nc\n');
  g('add', '.');
  g('commit', '-qm', 'first');
  renameSync(join(dir, 'one.txt'), join(dir, 'two.txt'));
  g('add', '-A');
  g('commit', '-qm', 'rename, with a | pipe');

  const rows = await graph(dir);
  assert.deepEqual(rows.map((r) => r.subject), ['rename, with a | pipe', 'first']);
  assert.ok(rows[0].refs.includes('main'));

  const found = await fileHistory(dir, 'two');
  assert.equal(found.file, 'two.txt');
  assert.deepEqual(found.commits.map((c) => c.paths), [['one.txt', 'two.txt'], ['one.txt']]);
  assert.match(await diff(dir, found.commits[0].sha, found.commits[0].paths), /rename to two\.txt/);
  assert.match(await diff(dir, rows[1].sha), /A\s+one\.txt/);
  await assert.rejects(graph(dir, '--all'), /Invalid revision/);
});

test('pull requests are grouped by what the signed-in person has to do', () => {
  const pr = (number: number, author: string, extra = {}) => ({
    number, title: 't', headRefName: `b${number}`, url: 'u', isDraft: false, reviewDecision: '', mergeable: 'MERGEABLE',
    additions: 1, deletions: 0, author: { login: author }, reviewRequests: [], statusCheckRollup: [], ...extra,
  });
  const groups = group([
    pr(1, 'me', { reviewDecision: 'APPROVED' }),
    pr(2, 'me', { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }),
    pr(3, 'them', { reviewRequests: [{ login: 'me' }] }),
    pr(4, 'me'),
    pr(5, 'me', { isDraft: true }),
    pr(6, 'them'),
  ], 'me');
  assert.deepEqual(groups.map((g) => [g.title, g.prs.map((p) => p.number)]), [
    ['Needs your review', [3]], ['Needs your fix', [2]], ['Ready to merge', [1]],
    ['Waiting on others', [4]], ['Your drafts', [5]], ['Other open', [6]],
  ]);
});
