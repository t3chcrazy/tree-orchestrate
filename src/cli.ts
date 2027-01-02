#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { candidates, clean, dropBranch } from './clean.ts';
import { autoLink, changes, context, create, find, linkWorktree, list, lock, prune, remove, unlinkWorktree, type Item, type Method } from './core.ts';
import { git } from './git.ts';
import { match, shellInit } from './nav.ts';
import { isListening, portFor } from './ports.ts';
import { checkoutPullRequest, diff, fileHistory, graph, pullRequests } from './insight.ts';

const HELP = `Usage: wtm <command>

  list [--json]                 Show every worktree, its stack and dependency state
  go [name] [-c]                Print a worktree's folder, matched loosely; -c creates it
  shell-init zsh|bash|fish      Make 'wtm go' change folder: eval "$(wtm shell-init zsh)"
  clean [name...] [--yes]       Find worktrees whose work is merged; --yes removes them
  run [--port n] -- <cmd...>    Run a command with this worktree's own PORT ({port} works too)
  port [branch|path]            Print the worktree's port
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
         --discard-ignored      Let remove delete ignored files
         --fetch --keep-branch  Options for clean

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

const report = (items: Item[], print = console.log) => {
  if (!items.length) print('Nothing to link.');
  for (const { kind, path, reason } of items) print(`${kind.padEnd(7)}${path}${reason ? `  (${reason})` : ''}`);
};

/** stdout carries only the folder, so the shell function can `cd` into it. */
async function go(cwd: string, query: string | undefined, make: boolean) {
  const { all } = await context(cwd);
  const present = all.filter((w) => !w.prunable);
  let found = query ? match(present, query) : present;
  if (make && query && !found.some((w) => w.branch === query)) {
    const made = await create(cwd, query);
    console.error(`Created ${query}.`);
    return console.log(made.path);
  }
  if (!found.length) {
    const gone = query ? match(all, query).length : 0;
    throw new Error(gone ? `The folder for '${query}' was deleted. Run: wtm prune` : `No worktree matches '${query}'. Use -c to create it.`);
  }
  if (found.length > 1) {
    const lines = found.map((w, i) => `${String(i + 1).padStart(2)}  ${w.branch ?? w.head.slice(0, 7)}  ${w.path}`);
    if (!process.stdin.isTTY) throw new Error(`Several worktrees match:\n${lines.join('\n')}`);
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    const answer = await prompt.question(`${lines.join('\n')}\nNumber: `);
    prompt.close();
    const picked = found[Number(answer) - 1];
    if (!picked) throw new Error('Nothing picked.');
    found = [picked];
  }
  console.log(found[0].path);
}

async function cleanUp(cwd: string, names: string[], options: { yes?: boolean; json?: boolean; fetch?: boolean; keepBranch?: boolean }) {
  const found = await candidates(cwd, { fetch: options.fetch });
  const named = names.length
    ? names.map((name) => {
      const hit = found.find((c) => c.branch === name || c.path === name);
      if (!hit) throw new Error(`'${name}' is not ready to clean up.`);
      return hit;
    })
    : undefined;
  if (!options.yes) {
    if (options.json) return console.log(JSON.stringify(named ?? found));
    if (!found.length) return console.log('Nothing to clean up.');
    for (const c of named ?? found) {
      const mark = c.blockers.length ? 'keep ' : c.ready ? 'clean' : 'ask  ';
      console.log(`${mark}  ${c.branch ?? c.head.slice(0, 7)}  ${c.reason}`);
      if (c.blockers.length) console.log(`       kept: ${c.blockers.join(', ')}`);
      if (c.alsoDeletes.length) console.log(`       would also delete: ${c.alsoDeletes.join(', ')}`);
    }
    return console.log("\n'clean' is removed by: wtm clean --yes\n'ask' only when you name it: wtm clean <name> --yes");
  }
  // Naming a worktree is how you agree to lose its ignored files.
  const picks = (named ?? found.filter((c) => c.ready)).map((c) => ({ path: c.path, head: c.head, seen: named ? c.alsoDeletes : [] }));
  const done = await clean(cwd, picks, { keepBranch: options.keepBranch });
  if (options.json) console.log(JSON.stringify(done));
  else if (!done.length) console.log('Nothing to clean up.');
  else {
    for (const r of done) {
      console.log(r.error ? `failed   ${r.branch ?? r.path}: ${r.error}` : `removed  ${r.branch ?? r.path}`);
      if (r.branchDeleted) console.log(`         undo: git branch ${r.branch} ${r.head.slice(0, 10)}`);
    }
  }
  if (done.some((r) => r.error)) process.exitCode = 1;
}

async function runOnPort(cwd: string, command: string[], chosen?: string) {
  if (!command.length) throw new Error('Give a command after --, for example: wtm run -- npm run dev');
  const { all } = await context(cwd);
  const tree = await find(all, cwd);
  const port = chosen ? Number(chosen) : await portFor(tree.path, all.map((w) => w.path));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port '${chosen}'.`);
  if (await isListening(port)) throw new Error(`Port ${port} is already in use. Stop what is there, or pass --port.`);
  console.error(`PORT=${port}  http://localhost:${port}`);
  const [file, ...args] = command.map((part) => part.replaceAll('{port}', String(port)));
  const child = spawn(file, args, { cwd, stdio: 'inherit', env: { ...process.env, PORT: String(port) } });
  child.on('error', (e) => { console.error(e.message); process.exitCode = 1; });
  // Ctrl+C reaches the command too, so wait for it to finish; pass a kill on, or it keeps the port.
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: 'boolean' }, force: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      symlink: { type: 'boolean' }, clone: { type: 'boolean' }, 'no-link': { type: 'boolean' },
      base: { type: 'string' }, path: { type: 'string' }, hook: { type: 'string' },
      'delete-branch': { type: 'boolean' }, 'discard-ignored': { type: 'boolean' }, 'keep-branch': { type: 'boolean' },
      create: { type: 'boolean', short: 'c' }, yes: { type: 'boolean' }, fetch: { type: 'boolean' }, port: { type: 'string' },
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
    case 'go':
      return go(cwd, target, !!values.create);
    case 'shell-init':
      return console.log(shellInit(need()));
    case 'clean':
      return cleanUp(cwd, positionals.slice(1), { yes: values.yes, json: values.json, fetch: values.fetch, keepBranch: values['keep-branch'] });
    case 'run':
      return runOnPort(cwd, positionals.slice(1), values.port);
    case 'port': {
      const { all } = await context(cwd);
      return console.log(await portFor((await find(all, cwd, target)).path, all.map((w) => w.path)));
    }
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
      // The folder alone goes to stdout, so `cd "$(wtm create x)"` works.
      if (!values['no-link']) report(items, console.error);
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
      console.log(`Removed ${await remove(cwd, need(), values.force, { discardIgnored: values['discard-ignored'] })}`);
      if (values['delete-branch'] && tree?.branch) {
        await dropBranch(cwd, tree.branch, tree.head);
        console.log(`Deleted branch ${tree.branch} (was ${tree.head.slice(0, 10)}).`);
      }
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
