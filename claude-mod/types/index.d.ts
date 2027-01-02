export type Tree = {
  path: string
  head: string
  branch?: string
  isMain: boolean
  prunable: boolean
  changes: number
  locked?: boolean
  base?: string
  ahead: number
  behind: number
  deps: string
  stack?: { parent: string; needsRestack: boolean }
  port?: number
  live?: boolean
}

/** A worktree whose work is merged, as `wtm clean --json` describes it. */
export type Candidate = {
  path: string
  branch?: string
  head: string
  reason: string
  blockers: string[]
  alsoDeletes: string[]
  ready: boolean
}

export type Removed = { path: string; branch?: string; head: string; branchDeleted: boolean; error?: string }

export type GraphRow = {
  sha: string
  subject: string
  author: string
  when: string
  refs: string[]
  lane: number
  through: number[]
  from: number[]
  to: number[]
}

export type FileCommit = {
  sha: string
  subject: string
  author: string
  when: string
  added: number
  removed: number
  paths: string[]
}

export type FileHistory = { file?: string; matches: string[]; commits: FileCommit[] }

export type PullRequest = {
  number: number
  title: string
  branch: string
  url: string
  author: string
  draft: boolean
  checks: 'pass' | 'fail' | 'pending' | 'none'
  conflicts: boolean
  review: string
  added: number
  removed: number
}

export type Tab = 'worktrees' | 'launchpad' | 'graph' | 'history'

export type View = {
  tab?: Tab
  prs?: { title: string; prs: PullRequest[] }[]
  graph?: { ref?: string; rows: GraphRow[] }
  history?: FileHistory
  /** The open pull request or commit on the current tab. */
  picked?: string
  /** Text shown under an open row: a diff, or a list of files. */
  detail?: { key: string; text: string }
  /** Why the current tab could not be read. */
  problem?: string
  trees: Tree[]
  found?: Candidate[]
  /** The clean-up list is open. */
  reviewing?: boolean
  /** Ticks the person changed, by path. */
  ticks?: Record<string, boolean>
  cleaned?: Removed[]
  error?: string
  busy?: string
  /** Which press holds `busy`. */
  owner?: string
  /** Ignored files the pending removal would delete; absent if they could not be listed. */
  doomed?: string[]
  confirm?: string
  selected?: string
  /** The open create form: `at` is `top` or the branch whose card holds it. */
  form?: { at: string; base: string; seed: string }
  /** What is typed in the form. */
  draft?: string
  names?: { local: string[]; remote: string[] }
  failure?: string
  creating?: string
}

declare module 'claude-code' {
  interface PluginState {
    'tree-orchestrate': { view: Shaped<View> }
  }
}
