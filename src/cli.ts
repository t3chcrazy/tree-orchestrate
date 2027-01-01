#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { autoLink, changes, create, linkWorktree, list, lock, prune, remove, unlinkWorktree, type Item, type Method } from './core.ts';
import { git } from './git.ts';
import { checkoutPullRequest, diff, fileHistory, graph, pullRequests } from './insight.ts';

const HELP = `Usage: wtm <command>

  list [--json]                 Show every worktree, its stack and dependency state
  create <branch> [--base ref] [--path dir] [--no-link]
  link [branch|path]            Reuse the root checkout's dependencies
  unlink [branch|path]          Remove what link added, so you can install separately
  remove <branch|path>          Remove a worktree (the branch is kept unless --delete-branch)
  changes [branch|path]         Show uncommitted files in a worktree
  lock|unlock <branch|path>     Protect a worktree from removal, or lift that
  prune                         Forget worktrees whose folders are gone
  graph [ref] [--json]          Commit graph of all branches, or of one
  history <file> [--json]       Commits that changed a file, following renames
  diff <commit> [file...]       Files a commit changed, or its changes to files
  prs [--json]                  Open pull requests, grouped by what you need to do
  pr <number>                   Open a pull request's branch in a worktree
  restack [path]                Run 'gh stack rebase' in a worktree
  auto [--hook codex|agy]       Link the current worktree if it needs it (for agent hooks)

Options: --symlink | --clone    Override the link method
         --force                Discard changes (remove, unlink)

Settings live in .tree-orchestrate.json at the root checkout.`;

/**
 * Runs from an agent's session-start hook. It reads the session's folders from the hook's JSON
 * and never fails, so a problem here cannot disturb the session.
 */
async function auto(hook?: string) {
  let folders = [process.cwd()];
  const notes: string[] = [];
  try {
    if (hook) {
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      const event = JSON.parse(input) as { cwd?: string; workspacePaths?: string[] };
      // agy runs plugin hooks in the plugin's own folder, so only the event says where the session is.
      folders = event.workspacePaths?.length ? event.workspacePaths : event.cwd ? [event.cwd] : folders;
    }
    for (const folder of folders) {
      const done = await autoLink(folder);
      if (done?.items.length) {
        notes.push(`tree-orchestrate linked ${done.items.map((i) => i.path).join(', ')} from the root checkout into ${done.path}.`);
      }
    }
  } catch (error) {
    console.error(`tree-orchestrate: ${(error as Error).message}`);
  }
  const text = notes.join('\n');
  // agy expects JSON; Codex adds plain output to the session's context.
  if (hook === 'agy') console.log(JSON.stringify(text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {}));
  else if (text) console.log(text);
}

const report = (items: Item[]) => {
  if (!items.length) console.log('Nothing to link.');
  for (const { kind, path, reason } of items) console.log(`${kind.padEnd(7)}${path}${reason ? `  (${reason})` : ''}`);
};

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: 'boolean' }, force: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      symlink: { type: 'boolean' }, clone: { type: 'boolean' }, 'no-link': { type: 'boolean' },
      base: { type: 'string' }, path: { type: 'string' }, hook: { type: 'string' },
      'delete-branch': { type: 'boolean' },
    },
  });
  const [command, target] = positionals;
  const cwd = process.cwd();
  const method: Method | undefined = values.clone ? 'clone' : values.symlink ? 'symlink' : undefined;
  const need = () => {
    if (!target) throw new Error(`'${command}' needs a branch or path.`);
    return target;
  };

  if (values.help || !command) return console.log(HELP);
  switch (command) {
    case 'auto':
      return auto(values.hook);
    case 'list': {
      const trees = await list(cwd);
      if (values.json) return console.log(JSON.stringify(trees, null, 2));
      for (const t of trees) {
        const flags = [
          t.isMain ? 'root' : `deps: ${t.deps}`,
          t.changes && `${t.changes} changed`,
          (t.ahead || t.behind) && `+${t.ahead} -${t.behind}`,
          t.stack && `on ${t.stack.parent}${t.stack.needsRestack ? ' (needs restack)' : ''}`,
          t.prunable && 'missing on disk',
        ].filter(Boolean).join(', ');
        console.log(`${t.branch ?? `detached ${t.head.slice(0, 7)}`}  [${flags}]\n  ${t.path}`);
      }
      return;
    }
    case 'create': {
      const { path, items } = await create(
        cwd, need(), { base: values.base, path: values.path, link: !values['no-link'] }, { method });
      console.log(path);
      if (!values['no-link']) report(items);
      return;
    }
    case 'link':
      return report(await linkWorktree(cwd, target, { method }));
    case 'unlink': {
      const removed = await unlinkWorktree(cwd, target, values.force);
      return console.log(removed.length ? `Removed: ${removed.join(', ')}` : 'Nothing to remove.');
    }
    case 'remove': {
      const tree = (await list(cwd)).find((t) => t.branch === need() || t.path === target);
      console.log(`Removed ${await remove(cwd, need(), values.force)}`);
      // -d only: git refuses to drop a branch with commits that are nowhere else.
      if (values['delete-branch'] && tree?.branch) console.log((await git(cwd, 'branch', '-d', tree.branch)).trim());
      return;
    }
    case 'changes':
      return console.log((await changes(cwd, target ?? cwd)) || 'Nothing uncommitted.');
    case 'lock':
    case 'unlock':
      return console.log(`${command === 'lock' ? 'Locked' : 'Unlocked'} ${await lock(cwd, need(), command === 'lock')}`);
    case 'prune':
      return console.log((await prune(cwd)) || 'Nothing to prune.');
    case 'graph': {
      const rows = await graph(cwd, target);
      if (values.json) return console.log(JSON.stringify(rows));
      for (const r of rows) {
        const refs = r.refs.length ? `(${r.refs.join(', ')}) ` : '';
        console.log(`${'│ '.repeat(r.lane)}● ${r.sha.slice(0, 7)} ${refs}${r.subject}  - ${r.author}, ${r.when}`);
      }
      return;
    }
    case 'history': {
      const found = await fileHistory(cwd, need());
      if (values.json) return console.log(JSON.stringify(found));
      if (!found.file) {
        return console.log(found.matches.length ? `Several files match:\n${found.matches.join('\n')}` : 'No tracked file matches.');
      }
      console.log(found.file);
      for (const c of found.commits) console.log(`${c.sha.slice(0, 7)} +${c.added} -${c.removed}  ${c.subject}  - ${c.author}, ${c.when}`);
      return;
    }
    case 'diff':
      return console.log(await diff(cwd, need(), positionals.slice(2)));
    case 'prs': {
      const groups = await pullRequests(cwd);
      if (values.json) return console.log(JSON.stringify(groups));
      if (!groups.length) return console.log('No open pull requests.');
      for (const g of groups) {
        console.log(g.title);
        for (const p of g.prs) console.log(`  #${p.number} ${p.title}  [${p.branch}, checks ${p.checks}${p.conflicts ? ', conflicts' : ''}]`);
      }
      return;
    }
    case 'pr': {
      const made = await checkoutPullRequest(cwd, Number(need()));
      return console.log(`${made.branch}\n${made.path}`);
    }
    case 'restack': {
      const child = spawn('gh', ['stack', 'rebase'], { cwd: target ?? cwd, stdio: 'inherit' });
      child.on('error', (e) => { console.error(e.message); process.exitCode = 1; });
      child.on('exit', (code) => { process.exitCode = code ?? 1; });
      return;
    }
    default:
      throw new Error(`Unknown command '${command}'.\n\n${HELP}`);
  }
}

main().catch((error) => {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
});
