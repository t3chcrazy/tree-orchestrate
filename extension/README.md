# Tree Orchestrate: Git Worktree Manager

Work on several branches at once, without reinstalling dependencies for each one.

A new git worktree has no `node_modules`. Tree Orchestrate fills it in from your main checkout, so
you can open the worktree and run your project straight away.

- **Open** any worktree in a new window or the current one.
- **Create** a worktree from a new or existing branch.
- **Shares dependencies safely:** a symlink when that cannot harm your main checkout, otherwise a
  private copy. It checks your lockfile, package manager and monorepo layout to decide.
- **Works with worktrees made anywhere:** plain `git`, Claude Code, Codex, Cursor.
- **Shows stacked branches** and which ones need a restack.
- **Removes safely:** asks before discarding uncommitted work.

Click the Tree Orchestrate icon in the left bar to start. Settings are under `treeOrchestrate.*`,
and a setting you change there wins over `.tree-orchestrate.json` in your repository.

Tested on macOS only.
