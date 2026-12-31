export type Tree = {
  path: string
  head: string
  branch?: string
  isMain: boolean
  prunable: boolean
  changes: number
  base?: string
  ahead: number
  behind: number
  deps: string
  stack?: { parent: string; needsRestack: boolean }
}

export type View = { trees: Tree[]; error?: string; busy?: string }

declare module 'claude-code' {
  interface PluginState {
    'tree-orchestrate': { view: Shaped<View> }
  }
}
