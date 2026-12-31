// Runs inside a real VS Code whose open folder is a worktree made by plain git.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

exports.run = async () => {
  const extension = vscode.extensions.getExtension('t3chcrazy.tree-orchestrate');
  assert.ok(extension, 'extension not found');
  const api = await extension.activate();
  await api.ready;
  const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
  assert.ok(fs.lstatSync(path.join(folder, 'node_modules')).isSymbolicLink(), 'not auto-linked');
  const commands = await vscode.commands.getCommands(true);
  for (const name of ['create', 'open', 'link', 'refresh']) assert.ok(commands.includes(`treeOrchestrate.${name}`), name);
  await vscode.commands.executeCommand('treeOrchestrate.panel.focus');
  await vscode.commands.executeCommand('treeOrchestrate.refresh');
  fs.writeFileSync(process.env.WTM_RESULT, 'passed');
};
