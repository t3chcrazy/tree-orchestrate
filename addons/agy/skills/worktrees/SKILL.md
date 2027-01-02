---
name: worktrees
description: Use when creating, listing, removing or running code in a git worktree, when a worktree is missing node_modules or other dependencies, or when asked about pull requests, the commit graph or a file's history.
---

# Git worktrees with `wtm`

`wtm` gives a worktree the root checkout's dependencies without reinstalling them.

- `wtm list` shows every worktree, its stack parent and dependency state.
- `wtm create <branch> [--base <ref>]` makes a worktree that is ready to run.
- `wtm link` fills in dependencies for a worktree made some other way. Try this before installing.
- `wtm unlink` removes what was linked. Run it before installing into a symlinked folder.
- `wtm remove <branch>` removes a worktree and keeps the branch. `--delete-branch` also deletes a merged branch.
- `wtm changes <branch>` lists uncommitted files. `wtm lock`, `wtm unlock` and `wtm prune` manage worktrees.

## Moving around, running and cleaning up

- `wtm go <name>` prints a worktree's folder, matched loosely. `-c` creates it.
- `wtm run -- <command>` runs it with the worktree's own `PORT`, so two dev servers do not collide.
  `{port}` in the command is replaced too, for tools that ignore `PORT`.
- `wtm clean` previews worktrees whose work is merged. It removes nothing without `--yes`, which you
  pass only after the user has seen the preview and agreed. Never add names the user did not agree to:
  naming a worktree also deletes the ignored files the preview listed for it.

## Pull requests, commits and file history

- `wtm prs` groups open pull requests by what the user has to do. Needs `gh` signed in.
- `wtm pr <number>` puts that pull request's branch in a worktree and prints the branch and folder.
- `wtm graph [ref]` draws the commit graph.
- `wtm history <file>` lists commits that changed a file, following renames. `wtm diff <commit> <file>` shows the change.

Do not pass `--force` or `--discard-ignored` unless the user agrees to lose what the error names.

When `wtm list` says `needs-install`, the lockfile differs from the root: run the project's install
command inside the worktree.

Show command output to the user as a short list or table; do not paste it raw.
