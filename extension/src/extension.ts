import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as vscode from 'vscode';
import {
  changes, create, linkWorktree, list, loadConfig, lock, remove, unlinkWorktree, worktreeParent, worktrees,
  type Config, type Method, type Worktree, type WorktreeInfo,
} from '../../src/core.ts';
import { candidates, clean, dropBranch, restore, type Candidate, type Removed } from '../../src/clean.ts';
import { portFor } from '../../src/ports.ts';
import { COLOURS, drawing, identity } from '../../claude-mod/hooks/art.ts';
import { git } from '../../src/git.ts';
import { checkoutPullRequest, diff, fileHistory, graph, pullRequests } from '../../src/insight.ts';

const settings = () => vscode.workspace.getConfiguration('treeOrchestrate', vscode.workspace.workspaceFolders?.[0]?.uri);

/** Only what the user actually set, so a repository's config file still applies otherwise. */
function overrides(): Partial<Config> {
  const config = settings();
  const set: Partial<Record<keyof Config, unknown>> = {};
  for (const key of ['worktreeDir', 'link', 'copy', 'method', 'disposable'] as const) {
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
  const attempt = (force: boolean, discardIgnored = false) =>
    progress('Removing worktree…', () => remove(cwd, tree.path, force, { discardIgnored }, overrides()));
  try {
    await attempt(false);
  } catch (error) {
    // Ignored files are agreed to on their own, so that uncommitted work stays protected.
    const ignored = message(error).startsWith('Ignored files');
    const yes = ignored ? 'Delete Them and Remove' : 'Discard and Remove';
    const forced = await vscode.window.showWarningMessage(
      'Removing would lose work.', { modal: true, detail: `${message(error).replace(/ \([^)]*--[^)]*\)/, '')}\n\nThis cannot be undone.` }, yes);
    if (!forced) return;
    await attempt(!ignored, ignored);
  }
  if (ok === DROP && tree.branch) await dropBranch(cwd, tree.branch, tree.head);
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
  /** What the person was shown, and so what they can agree to remove or bring back. */
  private found: Candidate[] = [];
  private removed: Removed[] = [];
  /** Keeps the status bar in step with what the panel reads. */
  onRefresh?: () => unknown;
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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${uri('panel.css')}"></head>
<body><div id="app" class="message">Loading…</div><script nonce="${nonce}" src="${uri('panel.js')}"></script></body></html>`;
    view.webview.onDidReceiveMessage((m) => run(() => this.receive(m)));
    view.onDidChangeVisibility(() => view.visible && this.refresh());
  }

  get visible() {
    return !!this.view?.visible;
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
      const made = await progress(`Opening #${m.number} in a worktree…`, () => checkoutPullRequest(cwd, m.number ?? 0, overrides()));
      return void (await open(made.path, true));
    }
    if (command === 'clean') {
      const picks = this.found.filter((c) => m.paths?.includes(c.path)).map((c) => ({ path: c.path, head: c.head, seen: c.alsoDeletes }));
      this.removed = await progress('Cleaning up…', () => clean(cwd, picks, {}, overrides()));
      await this.post({ cleaned: this.removed });
      return void (await this.refresh());
    }
    if (command === 'undo') {
      const gone = this.removed.find((r) => r.path === path && !r.error);
      if (!gone) return;
      await progress(`Bringing back ${gone.branch ?? gone.path}…`, () => restore(cwd, gone, overrides()));
      this.removed = this.removed.filter((r) => r !== gone);
      await this.post({ cleaned: this.removed });
      return void (await this.refresh());
    }
    const all = await worktrees(cwd);
    const tree = all.find((w) => w.path === path);
    if (!tree) return this.refresh();
    if (command === 'terminal') {
      const port = await portFor(tree.path, all.map((w) => w.path));
      vscode.window.createTerminal({ name: `${label(tree)} :${port}`, cwd: tree.path, env: { PORT: String(port) } }).show();
      return void (await this.refresh());
    }
    if (command === 'openPort') {
      const port = await portFor(tree.path, all.map((w) => w.path));
      return void (await vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${port}`)));
    }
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
    await this.onRefresh?.();
    if (!this.view) return;
    try {
      const { cwd, current } = await repository();
      const trees = await list(cwd, overrides());
      this.found = await candidates(cwd, {}, overrides()).catch(() => []);
      const ready = new Set(this.found.filter((c) => !c.blockers.length).map((c) => c.path));
      const looks = Object.fromEntries(trees.map((w) =>
        [w.path, { art: drawing(w, ready.has(w.path), w.path === current).source, colour: COLOURS[identity(w)] }]));
      await this.view.webview.postMessage({ trees, current, looks, found: this.found, cleaned: this.removed });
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

/** Says which worktree this window is, in its own colour. Pressing it switches. */
async function showWindow(item: vscode.StatusBarItem): Promise<void> {
  const found = await repository().catch(() => undefined);
  const all = found ? await worktrees(found.cwd).catch(() => []) : [];
  const here = all.find((w) => w.path === found?.current);
  if (!here || all.length < 2) return item.hide();
  item.text = `$(git-branch) ${label(here)}`;
  item.color = COLOURS[identity(here)];
  item.tooltip = `Worktree ${here.path}\nPress to switch`;
  item.command = 'treeOrchestrate.open';
  item.show();
}

export function activate(context: vscode.ExtensionContext) {
  const panel = new Panel(context.extensionUri);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  context.subscriptions.push(status);
  panel.onRefresh = () => showWindow(status);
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
      // One pick: VS Code brings forward the window that already has the folder, or opens one.
      const tree = await pickWorktree(cwd, 'Switch to worktree', (w) => w.path !== current && !w.prunable);
      if (tree) await open(tree.path, true);
    }),
    command('link', async () => {
      const { cwd } = await repository();
      const tree = await pickWorktree(cwd, 'Link dependencies into', (w) => !w.isMain && !w.prunable);
      if (tree) await linkFlow(cwd, tree.path);
    }),
    vscode.window.onDidChangeWindowState((s) => s.focused && (panel.visible ? panel.refresh() : showWindow(status))),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('treeOrchestrate') && panel.refresh()),
  );

  const ready = run(autoLink).then(() => panel.refresh());
  return { ready };
}
