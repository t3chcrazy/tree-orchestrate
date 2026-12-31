import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './fixture.mjs';

const app = process.env.VSCODE_PATH ?? '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const flows = spawnSync(process.execPath, ['--test', resolve('test/flows.test.mjs')], { stdio: 'inherit' });
if (flows.status !== 0) process.exit(1);
if (!existsSync(app)) {
  console.log('VS Code not found; set VSCODE_PATH to run the in-editor test.');
  process.exit(0);
}

const { temp, outside } = fixture();
const result = join(temp, 'result');
const env = { ...process.env, WTM_RESULT: result };
delete env.ELECTRON_RUN_AS_NODE;
const run = spawnSync(app, [
  outside,
  `--extensionDevelopmentPath=${resolve('.')}`,
  `--extensionTestsPath=${resolve('test/suite.cjs')}`,
  `--user-data-dir=${join(temp, 'u')}`,
  `--extensions-dir=${join(temp, 'e')}`,
  '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
], { env, encoding: 'utf8', timeout: 90_000 });
const passed = existsSync(result);
if (!passed) console.log(run.stdout, run.stderr, run.error ?? '');
console.log(passed ? 'In-editor test passed.' : 'In-editor test FAILED.');
rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
process.exit(passed ? 0 : 1);
