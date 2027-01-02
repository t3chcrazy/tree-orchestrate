# Tree Orchestrate

**A git worktree manager** that makes every worktree ready to run.

Work on several branches at once, without reinstalling your project's dependencies for each one.

A [git worktree](https://git-scm.com/docs/git-worktree) is a second folder of the same repository,
checked out on a different branch. A new worktree has no `node_modules`, so normally you have to
install everything again before it runs. Tree Orchestrate fills that in from your main checkout
(the "root").

![The Tree Orchestrate panel in VS Code](docs/screenshots/vscode-panel.png)

## Which one do I want?

| You want | Install |
|---|---|
| Buttons inside VS Code | [VS Code extension](#install-the-vs-code-extension) |
| Commands in a terminal | [Command line tool](#install-the-command-line-tool) (`wtm`) |
| Help inside an AI coding agent | [Add-ons](#ai-agent-add-ons) for Claude Code, Codex and agy |

The extension works on its own. The agent add-ons need the command line tool.

Tested on macOS only. Linux should work; Windows is untried.

## Install the VS Code extension

You need [Git](https://git-scm.com/downloads) and [VS Code](https://code.visualstudio.com/) 1.90
or newer.

It is not in the VS Code Marketplace, so searching for it in the Extensions tab will not find it.
You install it from a file:

1. Download `tree-orchestrate.vsix` from the
   [latest release](https://github.com/t3chcrazy/tree-orchestrate/releases/latest).
2. In VS Code, open the **Extensions** tab (`Cmd+Shift+X` on Mac, `Ctrl+Shift+X` elsewhere).
3. Click the **⋯** menu at the top of that tab and choose **Install from VSIX…**
4. Select the file you downloaded.
5. Click the new branch-shaped icon in the left bar. Reload VS Code if you do not see it.

### Using it

Open your project folder, then open the Tree Orchestrate panel.

- **+** creates a worktree: pick a branch (or a new one), check the folder, and open it.
- **Open in new window** or **Open here** switches to a worktree.
- **Link** fills in dependencies for a worktree that has none.
- **Unlink** removes what was linked, so you can install separately.
- **Remove** deletes the worktree folder. The branch is kept, and you are asked before any
  uncommitted work is discarded.

## Install the command line tool

You need [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/) 20 or newer.

```bash
npm install -g https://github.com/t3chcrazy/tree-orchestrate/releases/latest/download/tree-orchestrate.tgz
```

Check that it worked:

```bash
wtm --help
```

To uninstall:

```bash
npm uninstall -g tree-orchestrate
```

### Using it

Run these inside your project:

```bash
wtm create my-feature      # new worktree, ready to run
wtm list                   # all worktrees and their state
wtm link                   # inside a worktree made some other way
wtm remove my-feature      # delete the folder, keep the branch
```

`wtm create` prints the new folder. `cd` into it and run your project as usual.

## Build from source

Use this if there is no release yet, or you want to change the code.

```bash
git clone https://github.com/t3chcrazy/tree-orchestrate.git
cd tree-orchestrate
npm install && npm link            # command line tool
cd extension
npm install && npm run package     # creates tree-orchestrate.vsix
```

Then install `extension/tree-orchestrate.vsix` with **Install from VSIX…** as above.

## What happens to your dependencies

| Your project | What the worktree gets |
|---|---|
| npm, same lockfile as root | A shortcut (symlink) to the root's `node_modules` |
| Lockfile differs from root | Its own copy. Run your install command in the worktree |
| yarn, pnpm or bun | Its own copy, because installing through a shortcut changes the root |
| Monorepo with workspaces | Its own copy, so local packages use this branch's code |

"Its own copy" is quick and takes little disk on macOS (and on Linux filesystems with reflink).
Elsewhere it is a full copy. Files such as `.env` are copied too. Folders that already exist in a
worktree are never overwritten.

Yarn Plug'n'Play has no `node_modules` to reuse: run `yarn install` in the worktree.

## Settings

In VS Code, search Settings for `treeOrchestrate`. For the command line, or to share settings with
a team, add `.tree-orchestrate.json` to the root of your project. These are the defaults:

```json
{
  "worktreeDir": "../{repo}.worktrees",
  "link": ["node_modules"],
  "copy": [".env*"],
  "method": "auto",
  "disposable": ["dist", ".next", "coverage", ".turbo", "__pycache__", ".DS_Store"]
}
```

- `worktreeDir`: where new worktrees go. `{repo}` is your project folder's name.
- `link`: folders to reuse from the root.
- `copy`: files to copy from the root.
- `method`: `auto` (recommended), `symlink` or `clone`.
- `disposable`: ignored files that can be deleted with a worktree without asking.

## AI agent add-ons

Install the command line tool first.

- **Claude Code:** adds a `/worktrees` panel. From a clone of this repository, run
  `claude --plugin-dir claude-mod`.
- **Codex and agy:** see [addons/README.md](addons/README.md). These two are new and have not yet
  been run inside their agents.

## Stacked pull requests

`wtm list` and the panel show which branch each one builds on. `wtm restack` runs
`gh stack rebase`. Stacks spread across worktrees need gh-stack 0.3.0 or newer
(`gh extension upgrade stack`).

## Problems

- `wtm: command not found`: open a new terminal. If it persists, reinstall.
- A worktree shows "Not linked": install dependencies in the root first, then click **Link**.

Found a bug or have an idea? [Open an issue](https://github.com/t3chcrazy/tree-orchestrate/issues).

## Development

`npm test` runs the core tests, `npm test` in `extension/` runs the extension tests, and
`claude plugin test claude-mod` runs the mod tests.

## Everyday flow

| You want to | VS Code | Command line |
|---|---|---|
| Start a task | **+** | `wtm go -c fix-login` |
| Switch | `Cmd+Alt+Shift+W` (`Ctrl+Alt+Shift+W` elsewhere) or the branch name in the status bar | `wtm go log` |
| Run a second dev server | **Terminal with own port** | `wtm run -- npm run dev` |
| See what needs you | The grove: one tree per worktree | `wtm list` |
| Clear out merged work | **Ready to clean up**, then **Undo** if needed | `wtm clean`, then `wtm clean --yes` |

**The grove.** A sapling has no commits yet, a fuller tree has more, amber buds are uncommitted
files, autumn leaves mean the work is merged, a drooping tree needs linking or an install, a fence
means locked and a stump means the folder is gone.

**Clean up** offers only worktrees whose changes are already in the trunk, including squash merges.
It keeps anything with uncommitted changes, a lock, or a running process, and lists ignored files
(such as a local database) before they can be deleted. On the command line,
`wtm clean` prints the `git branch` command that brings a branch back.

**Own ports.** Each worktree gets a port between 10000 and 19999 and keeps it. It is passed as
`PORT`; for tools that ignore it, write `{port}`: `wtm run -- vite --port {port}`.

**`wtm go` changing folder** needs one line in your shell profile:

```bash
eval "$(wtm shell-init zsh)"
```

Use `bash` in place of `zsh` if that is your shell. For fish: `wtm shell-init fish | source`.

## Beyond worktrees

The VS Code panel and the Claude mod have four tabs. The same data is available on the command line,
which is how the agy and Codex add-ons use it.

| Tab | Shows | Command |
|---|---|---|
| Worktrees | Every worktree with its dependency state; create, open, link, lock, remove | `wtm list` |
| Launchpad | Open pull requests of this repository, grouped by what you need to do; open one in a worktree | `wtm prs`, `wtm pr <number>` |
| Graph | Commit graph; changed files, new worktree at a commit | `wtm graph` |
| File history | Commits that changed a file, following renames, with diffs | `wtm history <file>`, `wtm diff` |

Launchpad needs the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`).

## License

[MIT](LICENSE)
