#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { autoLink, create, linkWorktree, list, remove, unlinkWorktree, type Item, type Method } from './core.ts';

const HELP = `Usage: wtm <command>

  list [--json]                 Show every worktree, its stack and dependency state
  create <branch> [--base ref] [--path dir] [--no-link]
  link [branch|path]            Reuse the root checkout's dependencies
  unlink [branch|path]          Remove what link added, so you can install separately
  remove <branch|path>          Remove a worktree (the branch is kept)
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
    case 'remove':
      return console.log(`Removed ${await remove(cwd, need(), values.force)}`);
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
