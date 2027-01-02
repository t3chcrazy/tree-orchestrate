/** Read-only views of a repository (commit graph, file history, pull requests) and opening a PR in a worktree. */
import { create , type Config } from './core.ts';
import { exec, git, gitOk } from './git.ts';

export interface GraphRow {
  sha: string;
  subject: string;
  author: string;
  when: string;
  refs: string[];
  /** Column of this commit's dot. */
  lane: number;
  /** Columns whose line runs straight past this row. */
  through: number[];
  /** Columns whose line comes down from above into the dot. */
  from: number[];
  /** Columns whose line leaves the dot downwards. */
  to: number[];
}

export interface FileCommit {
  sha: string;
  subject: string;
  author: string;
  when: string;
  added: number;
  removed: number;
  /** The file's path in this commit, and before it when this commit renamed it. */
  paths: string[];
}

export interface FileHistory {
  file?: string;
  /** Tracked files to choose from when the query names more than one. */
  matches: string[];
  commits: FileCommit[];
}

export interface PullRequest {
  number: number;
  title: string;
  branch: string;
  url: string;
  author: string;
  draft: boolean;
  checks: 'pass' | 'fail' | 'pending' | 'none';
  conflicts: boolean;
  review: string;
  added: number;
  removed: number;
}

export interface PullRequestGroup {
  title: string;
  prs: PullRequest[];
}

const FIELD = '\x1f';
const RECORD = '\x1e';

/** A branch, tag or commit typed by a person must never be read by git as an option. */
function revision(ref: string): string {
  if (!ref || ref.startsWith('-')) throw new Error(`Invalid revision '${ref}'.`);
  return ref;
}

/** Assigns every commit, newest first, a column so that each line of history stays in one. */
export function lanes(commits: { sha: string; parents: string[] }[]) {
  const waiting: (string | undefined)[] = [];
  const free = () => {
    const found = waiting.indexOf(undefined);
    return found < 0 ? waiting.length : found;
  };

  return commits.map(({ sha, parents }) => {
    const from = waiting.flatMap((want, i) => (want === sha ? [i] : []));
    const lane = from.length ? from[0] : free();
    const through = waiting.flatMap((want, i) => (want && want !== sha ? [i] : []));
    for (const i of from) waiting[i] = undefined;

    const to: number[] = [];
    for (const [n, parent] of parents.entries()) {
      let column = waiting.indexOf(parent);
      // The first parent continues straight down; a merged one joins the line already waiting for it.
      if (n === 0) column = lane;
      else if (column < 0) column = free();
      waiting[column] = parent;
      to.push(column);
    }
    while (waiting.length && waiting.at(-1) === undefined) waiting.pop();

    return { lane, through, from, to };
  });
}

export async function graph(cwd: string, ref?: string, limit = 40): Promise<GraphRow[]> {
  const out = await git(
    cwd, 'log', '--topo-order', `-n${limit}`, '--decorate=short',
    `--format=%H${FIELD}%P${FIELD}%an${FIELD}%ar${FIELD}%D${FIELD}%s${RECORD}`,
    ...(ref ? [revision(ref)] : ['--branches', '--remotes', 'HEAD']), '--',
  );
  const commits = out.split(RECORD).map((r) => r.replace(/^\n/, '')).filter(Boolean).map((record) => {
    const [sha, parents, author, when, refs, subject] = record.split(FIELD);
    return {
      sha, parents: parents ? parents.split(' ') : [], author, when, subject,
      refs: refs.split(', ').map((r) => r.replace(/^HEAD -> /, '')).filter((r) => r && r !== 'HEAD' && !r.endsWith('/HEAD')),
    };
  });
  const placed = lanes(commits);
  return commits.map(({ parents: _, ...commit }, i) => ({ ...commit, ...placed[i] }));
}

/** `dir/{old => new}/f` or `old => new`, as numstat writes a rename, as [before, after]. */
export function renamed(path: string): string[] {
  const braced = path.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (braced) {
    const [, head, before, after, tail] = braced;
    return [before, after].map((part) => `${head}${part}${tail}`.replace('//', '/'));
  }
  return path.split(' => ');
}

export async function fileHistory(cwd: string, query: string, limit = 30): Promise<FileHistory> {
  const root = (await git(cwd, 'rev-parse', '--show-toplevel')).trim();
  const wanted = query.trim();
  if (!wanted) return { matches: [], commits: [] };
  const tracked = (await git(root, 'ls-files', '-z')).split('\0').filter(Boolean);
  const exact = tracked.includes(wanted) ? wanted : undefined;
  const near = exact ? [] : tracked.filter((f) => f.toLowerCase().includes(wanted.toLowerCase()));
  const file = exact ?? (near.length === 1 ? near[0] : undefined);
  if (!file) return { matches: near.slice(0, 8), commits: [] };

  const out = await git(
    root, '-c', 'core.quotePath=false', 'log', '--follow', '--numstat', `-n${limit}`,
    `--format=${RECORD}%H${FIELD}%an${FIELD}%ar${FIELD}%s`, '--', file,
  );
  const commits = out.split(RECORD).filter(Boolean).map((record) => {
    const [head, ...stats] = record.split('\n');
    const [sha, author, when, subject] = head.split(FIELD);
    const [added, removed, path] = (stats.find(Boolean) ?? `0\t0\t${file}`).split('\t');
    // Binary files report "-" for both counts.
    return { sha, author, when, subject, added: Number(added) || 0, removed: Number(removed) || 0, paths: renamed(path) };
  });
  return { file, matches: [], commits };
}

/** The files a commit changed, or its changes to the given paths, cut to a readable length. */
export async function diff(cwd: string, sha: string, paths: string[] = [], max = 200): Promise<string> {
  const root = (await git(cwd, 'rev-parse', '--show-toplevel')).trim();
  const out = paths.length
    ? await git(root, 'show', '--format=', '-M', '--no-color', revision(sha), '--', ...paths)
    : await git(root, 'show', '--format=', '--name-status', '-M', revision(sha), '--');
  const all = out.trimEnd().split('\n');
  return all.length > max ? [...all.slice(0, max), `… ${all.length - max} more lines`].join('\n') : all.join('\n');
}

interface RawPullRequest {
  number: number;
  title: string;
  headRefName: string;
  url: string;
  isDraft: boolean;
  reviewDecision: string;
  mergeable: string;
  additions: number;
  deletions: number;
  author: { login: string };
  reviewRequests: { login?: string }[];
  statusCheckRollup: { status?: string; conclusion?: string; state?: string }[] | null;
}

function checks(rollup: RawPullRequest['statusCheckRollup']): PullRequest['checks'] {
  if (!rollup?.length) return 'none';
  const bad = ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
  if (rollup.some((c) => bad.includes(c.conclusion || c.state || ''))) return 'fail';
  const waiting = rollup.some((c) => (c.status ? c.status !== 'COMPLETED' : ['PENDING', 'EXPECTED'].includes(c.state ?? '')));
  return waiting ? 'pending' : 'pass';
}

/** Groups open pull requests by what the person signed in to `gh` has to do about them. */
export function group(raw: RawPullRequest[], me: string): PullRequestGroup[] {
  const titles = ['Needs your review', 'Needs your fix', 'Ready to merge', 'Waiting on others', 'Your drafts', 'Other open'];
  const groups = titles.map((title) => ({ title, prs: [] as PullRequest[] }));
  for (const r of raw) {
    const pr: PullRequest = {
      number: r.number, title: r.title, branch: r.headRefName, url: r.url, author: r.author.login,
      draft: r.isDraft, checks: checks(r.statusCheckRollup), conflicts: r.mergeable === 'CONFLICTING',
      review: r.reviewDecision, added: r.additions, removed: r.deletions,
    };
    let at = 'Other open';
    if (pr.author !== me) {
      if (r.reviewRequests.some((q) => q.login === me)) at = 'Needs your review';
    } else if (pr.draft) at = 'Your drafts';
    else if (pr.conflicts || pr.checks === 'fail' || pr.review === 'CHANGES_REQUESTED') at = 'Needs your fix';
    else if (pr.review === 'APPROVED' && pr.checks !== 'pending') at = 'Ready to merge';
    else at = 'Waiting on others';
    groups.find((g) => g.title === at)!.prs.push(pr);
  }
  return groups.filter((g) => g.prs.length);
}

const FIELDS = 'number,title,headRefName,url,isDraft,reviewDecision,mergeable,additions,deletions,author,reviewRequests,statusCheckRollup';

async function gh(cwd: string, ...args: string[]): Promise<string> {
  try {
    return await exec('gh', args, cwd);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') throw new Error('Install the GitHub CLI (gh) and run `gh auth login`.');
    throw error;
  }
}

export async function pullRequests(cwd: string): Promise<PullRequestGroup[]> {
  const [list, me] = await Promise.all([
    gh(cwd, 'pr', 'list', '--state', 'open', '--limit', '50', '--json', FIELDS),
    gh(cwd, 'api', 'user', '--jq', '.login'),
  ]);
  return group(JSON.parse(list) as RawPullRequest[], me.trim());
}

/** Puts a pull request's branch in a worktree, reusing one that already has it. */
export async function checkoutPullRequest(cwd: string, number: number, overrides?: Partial<Config>): Promise<{ path: string; branch: string }> {
  if (!Number.isInteger(number) || number < 1) throw new Error('Give a pull request number.');
  const pr = JSON.parse(await gh(cwd, 'pr', 'view', String(number), '--json', 'headRefName,isCrossRepository')) as {
    headRefName: string; isCrossRepository: boolean;
  };
  // A fork's branch name can collide with one of ours, so it gets a name of its own.
  const branch = pr.isCrossRepository ? `pr-${number}` : revision(pr.headRefName);
  const taken = (await git(cwd, 'worktree', 'list', '--porcelain')).split('\n\n')
    .find((block) => block.includes(`\nbranch refs/heads/${branch}\n`) || block.endsWith(`\nbranch refs/heads/${branch}`));
  if (taken) return { path: taken.split('\n')[0].slice('worktree '.length), branch };

  const local = await gitOk(cwd, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`);
  if (pr.isCrossRepository) {
    if (!local) await git(cwd, 'fetch', 'origin', `pull/${number}/head:${branch}`);
  } else await git(cwd, 'fetch', 'origin', branch);
  return { path: (await create(cwd, branch, {}, overrides)).path, branch };
}
