# Tree Orchestrate mod

Adds `/worktrees` to Claude Code: a pane with every git worktree of the repository, its fork graph,
and buttons to link the root checkout's dependencies or open the worktree in an editor. When a
session starts in a worktree without dependencies, it links them.

Needs the `wtm` command: run `npm install && npm link` in the tree-orchestrate project, or set the
"wtm command" option to the full path of `dist/cli.js`.
