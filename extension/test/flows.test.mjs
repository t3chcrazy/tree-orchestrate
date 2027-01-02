// Drives the built extension against a stand-in for the `vscode` module, answering its prompts.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fixture } from './fixture.mjs';

const { temp, root, outside } = fixture();
after(() => rmSync(temp, { recursive: true, force: true }));

const commands = new Map();
const answers = [];
const errors = [];
const posted = [];
const opened = [];
let receive;
let configured = {};
const terminals = [];
const bar = { show() {}, hide() {}, dispose() {} };

const answer = async (...args) => {
  assert.ok(answers.length, `unexpected prompt: ${JSON.stringify(args[0])}`);
  const next = answers.shift();
  return typeof next === 'function' ? next(...args) : next;
};
const disposable = () => ({ dispose() {} });
const vscode = {
  Uri: { file: (fsPath) => ({ fsPath, scheme: 'file' }), joinPath: (base, ...parts) => ({ fsPath: join(base.fsPath, ...parts) }) },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1 },
  env: { openExternal: async (u) => void opened.push(['external', u]), clipboard: { writeText: async () => {} } },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: root, scheme: 'file' } }],
    getWorkspaceFolder: () => undefined,
    onDidChangeConfiguration: disposable,
    getConfiguration: () => ({
      get: (key) => configured[key] ?? (key === 'autoLink' ? true : undefined),
      inspect: (key) => ({ workspaceValue: configured[key] }),
    }),
  },
  window: {
    createStatusBarItem: () => bar,
    createTerminal: (options) => (terminals.push(options), { show() {} }),
    showQuickPick: answer,
    showInputBox: answer,
    showWarningMessage: answer,
    showInformationMessage: async (_text, ...buttons) => (buttons.length ? answer(_text) : undefined),
    showErrorMessage: async (text) => void errors.push(text),
    withProgress: (_options, task) => task(),
    onDidChangeWindowState: disposable,
    registerWebviewViewProvider: (_id, provider) => {
      provider.resolveWebviewView({
        visible: true,
        onDidChangeVisibility: disposable,
        webview: {
          cspSource: 'test',
          asWebviewUri: (u) => u.fsPath,
          onDidReceiveMessage: (handler) => (receive = handler),
          postMessage: async (m) => posted.push(m),
        },
      });
      return disposable();
    },
  },
  commands: {
    registerCommand: (name, handler) => (commands.set(name, handler), disposable()),
    executeCommand: async (...args) => void opened.push(args),
  },
};
const load = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
const extension = createRequire(import.meta.url)('../dist/extension.cjs');

const run = (name) => commands.get(`treeOrchestrate.${name}`)();
const send = async (command, path) => {
  await receive({ command, path });
  assert.deepEqual(errors, []);
};
const isLink = (p) => lstatSync(p).isSymbolicLink();
const made = join(temp, 'app.worktrees', 'feat-ui');

test('create asks for branch, base and folder, then opens the new window', async () => {
  await extension.activate({ extensionUri: { fsPath: temp }, subscriptions: [] }).ready;
  answers.push(
    (items) => items[0], 'feat/ui', 'main',
    (options) => (assert.equal(options.value, made), options.value),
    'Open in New Window',
  );
  await run('create');
  assert.deepEqual(errors, []);
  assert.ok(isLink(join(made, 'node_modules')));
  assert.equal(opened.at(-1)[0], 'vscode.openFolder');
  assert.deepEqual(opened.at(-1)[2], { forceNewWindow: true });
  assert.equal(posted.at(-1).trees.find((t) => t.branch === 'feat/ui').deps, 'shared');
});

test('the link button can switch between a private copy and a symlink', async () => {
  answers.push((items) => items.find((i) => i.method === 'clone'));
  await send('link', made);
  assert.ok(!isLink(join(made, 'node_modules')));
  answers.push((items) => items.find((i) => i.method === 'symlink'));
  await send('link', made);
  assert.ok(isLink(join(made, 'node_modules')));
});

test('a worktree made outside can be linked and opened from the panel', async () => {
  answers.push((items) => items[0]);
  await send('link', outside);
  assert.ok(isLink(join(outside, 'node_modules')));
  await send('openHere', outside);
  assert.deepEqual(opened.at(-1)[2], { forceNewWindow: false });
});

test('remove asks again before discarding work', async () => {
  writeFileSync(join(made, 'new.txt'), 'work');
  answers.push('Remove', undefined);
  await send('remove', made);
  assert.ok(existsSync(made));
  answers.push('Remove', 'Discard and Remove');
  await send('remove', made);
  assert.ok(!existsSync(made));
  assert.ok(existsSync(join(root, 'node_modules/dep/index.js')));
});

test('a changed folder setting is used, and unknown paths are ignored', async () => {
  configured = { worktreeDir: '../custom' };
  answers.push((items) => items[0], 'second', 'main', (options) => options.value, undefined);
  await run('create');
  assert.deepEqual(errors, []);
  assert.ok(existsSync(join(temp, 'custom', 'second')));
  const before = opened.length;
  await send('openNew', '/not/a/worktree');
  assert.equal(opened.length, before);
});

test('the other tabs read commits, file history and diffs, and report a bad request', async () => {
  await send('tab', undefined);
  await receive({ command: 'tab', tab: 'graph' });
  const rows = posted.at(-1).graph.rows;
  assert.equal(rows[0].subject, 'base');
  await receive({ command: 'history', file: 'lock' });
  assert.equal(posted.at(-1).history.file, 'package-lock.json');
  await receive({ command: 'detail', key: 'k', sha: rows[0].sha });
  assert.match(posted.at(-1).detail.text, /package-lock\.json/);
  await receive({ command: 'commits', path: outside });
  assert.equal(posted.at(-1).graph.ref, 'outside');
  await receive({ command: 'detail', key: 'k', sha: '--all' });
  assert.match(posted.at(-1).detail.text, /Invalid revision/);
  await receive({ command: 'lock', path: outside });
  assert.equal(posted.at(-1).trees.find((t) => t.path === outside).locked, true);
  await receive({ command: 'unlock', path: outside });
  assert.deepEqual(errors, []);
});

test('each worktree has a picture, a terminal on its own port, and merged ones can be cleaned and undone', async () => {
  await send('tab', undefined);
  await receive({ command: 'tab', tab: 'worktrees' });
  assert.match(posted.at(-1).looks[outside].art, /<svg/);
  await send('terminal', outside);
  assert.match(terminals.at(-1).env.PORT, /^1\d{4}$/);
  // A worktree with no commits of its own waits a day before it is offered.
  const waiting = posted.at(-1).found.find((c) => c.path === outside);
  assert.deepEqual(waiting.blockers, ['used recently']);
  await receive({ command: 'clean', paths: [outside] });
  assert.ok(existsSync(outside));
  assert.deepEqual(errors, []);
});
