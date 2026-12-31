---
name: worktrees
description: Use when creating, listing, removing or running code in a git worktree, or when a worktree is missing node_modules or other dependencies.
---

# Git worktrees with `wtm`

`wtm` gives a worktree the root checkout's dependencies without reinstalling them.

- `wtm list` shows every worktree, its stack parent and dependency state.
- `wtm create <branch> [--base <ref>]` makes a worktree that is ready to run.
- `wtm link` fills in dependencies for a worktree made some other way. Try this before installing.
- `wtm unlink` removes what was linked. Run it before installing into a symlinked folder.
- `wtm remove <branch>` removes a worktree and keeps the branch.

Do not pass `--force` to `remove` or `unlink` unless the user agrees to lose the changes it names.

When `wtm list` says `needs-install`, the lockfile differs from the root: run the project's install
command inside the worktree.
