import { readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { git } from './git.ts';

const FIRST = 10000;
const SPAN = 10000;

const portFile = async (tree: string) =>
  join(resolve(tree, (await git(tree, 'rev-parse', '--git-dir')).trim()), 'tree-orchestrate-port');

/** The port already given to a worktree, if any. Reading never assigns one. */
export async function savedPort(tree: string): Promise<number | undefined> {
  const port = Number(await readFile(await portFile(tree), 'utf8').catch(() => ''));
  return port || undefined;
}

/**
 * A port of the worktree's own, so that two dev servers do not collide. It starts from a hash
 * of the folder, skips ports other worktrees hold, and is then remembered.
 */
export async function portFor(tree: string, others: string[] = []): Promise<number> {
  const saved = await savedPort(tree);
  if (saved) return saved;
  const held = new Set(await Promise.all(others.filter((p) => p !== tree).map((p) => savedPort(p).catch(() => undefined))));
  let hash = 0;
  for (const char of tree) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  let port = FIRST + (hash % SPAN);
  for (let tries = 0; held.has(port) && tries < SPAN; tries++) port = FIRST + ((port - FIRST + 1) % SPAN);
  await writeFile(await portFile(tree), String(port));
  return port;
}

const answers = (host: string, port: number) =>
  new Promise<boolean>((done) => {
    const socket = connect({ host, port });
    const end = (yes: boolean) => {
      socket.destroy();
      done(yes);
    };
    socket.setTimeout(200, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });

/** True when something on this computer is listening. Dev servers use either address family. */
export const isListening = async (port: number) =>
  (await Promise.all([answers('127.0.0.1', port), answers('::1', port)])).includes(true);
