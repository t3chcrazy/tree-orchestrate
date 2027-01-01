import type { Tree } from '../types'

export const name = (t: Tree) => t.branch ?? `detached ${t.head.slice(0, 7)}`

export type Node = { id: string; depth: number; parent?: string; tree?: Tree }

/**
 * Branches in drawing order, each after the branch it forked from. `depth`
 * counts only ancestors that have a worktree, so a parent branch that is not
 * checked out anywhere does not indent what forked from it.
 */
export function nodes(trees: readonly Tree[]): Node[] {
  const parents = new Map<string, string | undefined>()
  const byName = new Map<string, Tree>()
  for (const t of trees) {
    // Two detached worktrees can sit at one commit: the folder tells them apart.
    const id = byName.has(name(t)) ? `${name(t)} in ${t.path.split('/').pop()}` : name(t)
    const parent = t.branch && t.branch !== t.base ? (t.stack?.parent ?? t.base) : undefined
    byName.set(id, t)
    parents.set(id, parent)
    if (parent && !parents.has(parent)) parents.set(parent, undefined)
  }
  const out: Node[] = []
  const seen = new Set<string>()
  const visit = (id: string, depth: number, parent?: string) => {
    if (seen.has(id)) return
    seen.add(id)
    const tree = byName.get(id)
    out.push({ id, depth, parent, tree })
    for (const [child, of] of parents) if (of === id) visit(child, depth + (tree ? 1 : 0), id)
  }
  for (const [id, parent] of parents) if (!parent) visit(id, 0)
  for (const id of parents.keys()) visit(id, 0)
  return out
}

/** A worktree's dependency state in words, and the theme colour that goes with it. */
export function status(t: Tree): { label: string; color?: string } {
  if (t.isMain) return { label: 'Root checkout' }
  if (t.prunable) return { label: 'Folder missing', color: 'error' }
  const known: Record<string, { label: string; color: string }> = {
    shared: { label: 'Shares root dependencies', color: 'success' },
    copy: { label: 'Own copy', color: 'suggestion' },
    own: { label: 'Own folder', color: 'suggestion' },
    'needs-install': { label: 'Run install', color: 'warning' },
    'shared-outdated': { label: 'Lockfile differs from root', color: 'warning' },
    missing: { label: 'Dependencies not linked', color: 'error' },
  }
  return known[t.deps] ?? { label: 'No dependencies' }
}

export function facts(t: Tree, parent?: string): string {
  return [
    t.changes ? `${t.changes} changed` : 'clean',
    t.ahead ? `↑${t.ahead}` : '',
    t.behind ? `↓${t.behind}` : '',
    t.stack && parent ? `on ${parent}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

/** The path as typed in a shell at home, for reading. */
export const short = (path: string) => path.replace(/^\/(Users|home)\/[^/]+/, '~')

/** `cd` into a worktree, safe to paste whatever the folder is called. */
export const cd = (path: string) => `cd '${path.replaceAll("'", "'\\''")}'`

export type Names = { local: string[]; remote: string[] }

export type Verdict = {
  /** What pressing Create would do; `empty`, `invalid` and `open` do nothing. */
  kind: 'empty' | 'invalid' | 'open' | 'existing' | 'remote' | 'new'
  text: string
}

/** Says, as the person types, what creating `typed` from `base` will do. */
export function verdict(typed: string, base: string, names: Names, trees: readonly Tree[]): Verdict {
  const branch = typed.trim()
  if (!branch) return { kind: 'empty', text: 'Type a branch name. Dependencies are linked automatically.' }
  if (/\s/.test(branch))
    return { kind: 'invalid', text: `Spaces are not allowed. Try ${branch.replace(/\s+/g, '-')}` }
  if (/^[-./]|[~^:?*[\\]|\.\.|@\{|\/\/|\/\.|[./]$|\.lock(\/|$)|^@$/.test(branch))
    return { kind: 'invalid', text: 'Git does not accept that branch name.' }
  if (trees.some(t => t.branch === branch)) return { kind: 'open', text: `${branch} already has a worktree.` }
  if (names.local.includes(branch))
    return { kind: 'existing', text: `${branch} exists. It is checked out as is; the base is ignored.` }
  const [remote, other] = names.remote.filter(r => r.slice(r.indexOf('/') + 1) === branch)
  if (other)
    return { kind: 'invalid', text: `On both ${remote} and ${other}. Run: git branch ${branch} ${remote}` }
  if (remote) return { kind: 'remote', text: `Checks out ${remote}; the base is ignored.` }
  const left = trees.find(t => t.branch === base)?.changes ?? 0

  return {
    kind: 'new',
    text: `Creates ${branch} from ${base}.${left ? ` ${left} uncommitted changes stay in ${base}.` : ''}`,
  }
}
