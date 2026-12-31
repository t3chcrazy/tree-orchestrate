# Codex and agy add-ons

Each add-on does two things: when a session starts in a worktree without dependencies it links
them, and it teaches the agent to use `wtm` for worktrees.

Both need `wtm` on your PATH:

```bash
npm install && npm link
```

## agy (Antigravity CLI)

```bash
agy plugin install ./addons/agy
```

## Codex

This repository is a local plugin marketplace (`.agents/plugins/marketplace.json`). Add it, install
`tree-orchestrate` from the plugin list in the ChatGPT desktop app, restart, and then review and
trust its hook. Codex skips untrusted hooks.

```bash
codex plugin marketplace add /path/to/tree-orchestrate
```

For worktrees the Codex app creates itself, you can instead add this line to the setup script of a
local environment (app settings):

```bash
wtm link
```
