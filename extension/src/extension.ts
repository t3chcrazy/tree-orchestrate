import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as vscode from 'vscode';
import {
  changes, create, linkWorktree, list, loadConfig, lock, remove, unlinkWorktree, worktreeParent, worktrees,
  type Config, type Method, type Worktree, type WorktreeInfo,
} from '../../src/core.ts';
import { git } from '../../src/git.ts';
import { checkoutPullRequest, diff, fileHistory, graph, pullRequests } from '../../src/insight.ts';

const settings = () => vscode.workspace.getConfiguration('treeOrchestrate', vscode.workspace.workspaceFolders?.[0]?.uri);

/** Only what the user actually set, so a repository's config file still applies otherwise. */
function overrides(): Partial<Config> {
  const config = settings();
  const set: Partial<Record<keyof Config, unknown>> = {};
  for (const key of ['worktreeDir', 'link', 'copy', 'method'] as const) {
    const found = config.inspect(key);
    set[key] = found?.workspaceFolderValue ?? found?.workspaceValue ?? found?.globalValue;
  }
  return set as Partial<Config>;
}

/** The repository of the active file, or the first open folder that is in one. */
async function repository(): Promise<{ cwd: string; current: string }> {
  const active = vscode.window.activeTextEditor && vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri);
  for (const folder of [active, ...(vscode.workspace.workspaceFolders ?? [])]) {
    if (!folder || folder.uri.scheme !== 'file') continue;
    const current = (await git(folder.uri.fsPath, 'rev-parse', '--show-toplevel').catch(() => '')).trim();
    if (current) return { cwd: current, current: await realpath(current) };
  }
  throw new Error('Open a folder that is in a git repository.');
}

const message = (error: unknown) => {
  const e = error as { stderr?: string; message?: string };
  return e.stderr?.trim() || e.message || String(error);
};

const progress = <T>(title: string, task: () => Promise<T>) =>
  vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);

const open = (path: string, forceNewWindow: boolean) =>
  vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(path), { forceNewWindow });

const label = (w: Worktree) => w.branch ?? `detached ${w.head.slice(0, 7)}`;

async function pickWorktree(cwd: string, title: string, filter: (w: Worktree) => boolean): Promise<Worktree | undefined> {
  const items = (await worktrees(cwd)).filter(filter).map((w) => ({ label: label(w), description: w.path, tree: w }));
  if (!items.length) {
    vscode.window.showInformationMessage('No other worktrees in this repository.');
    return undefined;
  }
  return (await vscode.window.showQuickPick(items, { title, matchOnDescription: true }))?.tree;
}

async function createFlow(from?: string): Promise<void> {
  const { cwd } = await repository();
  const [main] = await worktrees(cwd);
  const config = await loadConfig(main.path, overrides());
  const branches = (await git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n').filter(Boolean);
  const used = new Set((await worktrees(cwd)).map((w) => w.branch));

  const NEW = '$(add) New branch…';
  // Starting at a commit always means a new branch, so there is nothing to choose.
  const choice = from ? NEW : await vscode.window.showQuickPick([NEW, ...branches.filter((b) => !used.has(b))], { title: 'Branch for the new worktree' });
  if (!choice) return;
  let branch = choice;
  let base = from;
  if (choice === NEW) {
    const name = await vscode.window.showInputBox({
      title: 'New branch name',
      validateInput: (v) => git(cwd, 'check-ref-format', '--branch', v.trim()).then(() => undefined, () => 'Not a valid branch name'),
    });
    if (!name) return;
    branch = name.trim();
    const head = (await git(cwd, 'branch', '--show-current')).trim();
    const ordered = [...new Set([head, ...branches].filter(Boolean))];
    base ??= await vscode.window.showQuickPick(ordered, { title: `Start '${branch}' from` });
    if (!base) return;
  }

  const suggested = resolve(worktreeParent(main.path, config), branch.replaceAll('/', '-'));
  const path = await vscode.window.showInputBox({ title: 'Worktree folder', value: suggested, ignoreFocusOut: true });
  if (!path) return;

  const made = await progress(`Creating worktree for ${branch}…`, () => create(cwd, branch, { base, path }, overrides()));
  const next = await vscode.window.showInformationMessage(`Worktree ready: ${made.path}`, 'Open in New Window', 'Open Here');
  if (next) await open(made.path, next === 'Open in New Window');
}

async function linkFlow(cwd: string, path: string): Promise<void> {
  const choices: { label: string; description: string; method: Method }[] = [
    { label: 'Use settings', description: 'Recommended', method: overrides().method ?? 'auto' },
    { label: 'Symlink to root', description: 'Shared: installs here can change the root', method: 'symlink' },
    { label: 'Own copy', description: 'Private: safe to install here', method: 'clone' },
  ];
  const choice = await vscode.window.showQuickPick(choices, { title: 'Link dependencies' });
  if (!choice) return;
  const items = await progress('Linking dependencies…', async () => {
    // Switching method means replacing what was linked before.
    if (choice.label !== 'Use settings') await unlinkWorktree(cwd, path);
    return linkWorktree(cwd, path, { ...overrides(), method: choice.method });
  });
  const folders = items.filter((i) => i.kind !== 'file');
  vscode.window.showInformationMessage(folders.length
    ? folders.map((i) => `${i.path}: ${i.kind === 'shared' ? 'shared with root' : 'own copy'}`).join(', ')
    : 'Nothing to link. Are dependencies installed in the root checkout?');
}

async function removeFlow(cwd: string, tree: Worktree): Promise<void> {
  const DROP = 'Remove and Delete Branch';
  const ok = await vscode.window.showWarningMessage(
    `Remove the worktree '${label(tree)}'?`, { modal: true, detail: `${tree.path}\n\nThe branch is kept unless you delete it.` },
    'Remove', ...(tree.branch ? [DROP] : []));
  if (!ok) return;
  try {
    await progress('Removing worktree…', () => remove(cwd, tree.path));
  } catch (error) {
    const forced = await vscode.window.showWarningMessage(
      'Removing would lose work.', { modal: true, detail: `${message(error)}\n\nThis cannot be undone.` }, 'Discard and Remove');
    if (!forced) return;
    await progress('Removing worktree…', () => remove(cwd, tree.path, true));
  }
  // -d only: git keeps a branch whose commits are nowhere else, and says why.
  if (ok === DROP && tree.branch) await git(cwd, 'branch', '-d', tree.branch);
}

function restack(path: string) {
  // In a terminal, so conflicts can be resolved where they are reported.
  const terminal = vscode.window.createTerminal({ name: 'Restack', cwd: path });
  terminal.show();
  terminal.sendText('gh stack rebase');
}

interface Message {
  command: string;
  path?: string;
  tab?: string;
  file?: string;
  key?: string;
  sha?: string;
  paths?: string[];
  number?: number;
  url?: string;
  text?: string;
}

class Panel implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private readonly root: vscode.Uri;

  constructor(root: vscode.Uri) {
    this.root = root;
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.root, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const uri = (file: string) => view.webview.asWebviewUri(vscode.Uri.joinPath(media, file));
    const nonce = randomBytes(16).toString('base64');
    view.webview.html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${uri('panel.css')}"></head>
<body><div id="app" class="message">Loading…</div><script nonce="${nonce}" src="${uri('panel.js')}"></script></body></html>`;
    view.webview.onDidReceiveMessage((m) => run(() => this.receive(m)));
    view.onDidChangeVisibility(() => view.visible && this.refresh());
  }

  private post(data: unknown) {
    return this.view?.webview.postMessage(data);
  }

  /** Reads what a tab shows; a failure is written in the tab. */
  private async read(task: () => Promise<unknown>) {
    try {
      await this.post(await task());
    } catch (error) {
      await this.post({ problem: message(error) });
    }
  }

  private async receive(m: Message) {
    const { command, path } = m;
    if (command === 'ready') return this.refresh();
    const { cwd } = await repository();
    if (command === 'tab') {
      if (m.tab === 'launchpad') return this.read(async () => ({ prs: await pullRequests(cwd) }));
      if (m.tab === 'graph') return this.read(async () => ({ graph: { rows: await graph(cwd) } }));
      return m.tab === 'worktrees' ? void (await this.refresh()) : undefined;
    }
    if (command === 'history') return this.read(async () => ({ tab: 'history', open: undefined, history: await fileHistory(cwd, m.file ?? '') }));
    if (command === 'detail') {
      const text = await diff(cwd, m.sha ?? '', m.paths).catch(message);
      return void (await this.post({ detail: { key: m.key, text } }));
    }
    if (command === 'copy') return void (await vscode.env.clipboard.writeText(m.text ?? ''));
    if (command === 'openUrl') {
      if (m.url?.startsWith('https://')) await vscode.env.openExternal(vscode.Uri.parse(m.url));
      return;
    }
    if (command === 'branchAt') {
      await createFlow(m.sha);
      return void (await this.refresh());
    }
    if (command === 'openPr') {
      const made = await progress(`Opening #${m.number} in a worktree…`, () => checkoutPullRequest(cwd, m.number ?? 0));
      return void (await open(made.path, true));
    }
    const tree = (await worktrees(cwd)).find((w) => w.path === path);
    if (!tree) return this.refresh();
    if (command === 'openNew' || command === 'openHere') return void (await open(tree.path, command === 'openNew'));
    if (command === 'link') await linkFlow(cwd, tree.path);
    if (command === 'unlink') await unlinkWorktree(cwd, tree.path);
    if (command === 'remove') await removeFlow(cwd, tree);
    if (command === 'restack') return restack(tree.path);
    if (command === 'lock' || command === 'unlock') await lock(cwd, tree.path, command === 'lock');
    if (command === 'changes') return void (await this.post({ detail: { key: tree.path, text: await changes(cwd, tree.path) } }));
    if (command === 'commits') {
      return this.read(async () => ({ tab: 'graph', open: undefined, graph: { ref: tree.branch, rows: await graph(cwd, tree.branch) } }));
    }
    await this.refresh();
  }

  async refresh(): Promise<WorktreeInfo[] | undefined> {
    if (!this.view) return;
    try {
      const { cwd, current } = await repository();
      const trees = await list(cwd, overrides());
      await this.view.webview.postMessage({ trees, current });
      return trees;
    } catch (error) {
      await this.view.webview.postMessage({ error: message(error) });
    }
  }
}

const run = async (task: () => Promise<unknown>) => {
  try {
    await task();
  } catch (error) {
    vscode.window.showErrorMessage(`Tree Orchestrate: ${message(error)}`);
  }
};

/** Covers worktrees made elsewhere: link them the first time they are opened. */
async function autoLink(): Promise<void> {
  if (!settings().get<boolean>('autoLink')) return;
  const found = await repository().catch(() => undefined);
  if (!found) return;
  const trees = await list(found.cwd, overrides()).catch(() => []);
  const here = trees.find((w) => w.path === found.current);
  if (!here || here.isMain || here.deps !== 'missing') return;
  await progress('Linking dependencies from the root checkout…', () => linkWorktree(found.cwd, here.path, overrides()));
}

export function activate(context: vscode.ExtensionContext) {
  const panel = new Panel(context.extensionUri);
  const command = (name: string, task: () => Promise<unknown>) =>
    vscode.commands.registerCommand(`treeOrchestrate.${name}`, () => run(async () => {
      await task();
      await panel.refresh();
    }));

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('treeOrchestrate.panel', panel),
    command('create', () => createFlow()),
    command('refresh', async () => {}),
    command('open', async () => {
      const { cwd, current } = await repository();
      const tree = await pickWorktree(cwd, 'Open worktree', (w) => w.path !== current && !w.prunable);
      if (!tree) return;
      const where = await vscode.window.showQuickPick(['New window', 'This window'], { title: `Open ${label(tree)} in` });
      if (where) await open(tree.path, where === 'New window');
    }),
    command('link', async () => {
      const { cwd } = await repository();
      const tree = await pickWorktree(cwd, 'Link dependencies into', (w) => !w.isMain && !w.prunable);
      if (tree) await linkFlow(cwd, tree.path);
    }),
    vscode.window.onDidChangeWindowState((s) => s.focused && panel.refresh()),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('treeOrchestrate') && panel.refresh()),
  );

  const ready = run(autoLink).then(() => panel.refresh());
  return { ready };
}
