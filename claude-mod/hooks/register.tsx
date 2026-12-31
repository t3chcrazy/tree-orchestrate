import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Tree, View } from '../types'

const PANE = 'worktrees'
const view = atom({ plugin: 'tree-orchestrate', key: 'view' } as const, { trees: [] } as View, {
  shape: 'view-1',
})

const DEPS: Record<string, string> = {
  shared: 'shared with root',
  'shared-outdated': 'shared, lockfile differs',
  copy: 'own copy',
  'needs-install': 'own copy, run install',
  own: 'own folder',
  missing: 'not linked',
}

const name = (t: Tree) => t.branch ?? `detached ${t.head.slice(0, 7)}`

/** One line per branch, indented under the branch it forked from. */
export function graph(trees: readonly Tree[]): string[] {
  const parents = new Map<string, string | undefined>()
  const restack = new Set<string>()
  for (const t of trees) {
    const id = name(t)
    const parent = t.branch && t.branch !== t.base ? (t.stack?.parent ?? t.base) : undefined
    parents.set(id, parent)
    if (parent && !parents.has(parent)) parents.set(parent, undefined)
    if (t.stack?.needsRestack) restack.add(id)
  }
  const lines: string[] = []
  const seen = new Set<string>()
  const visit = (id: string, depth: number) => {
    if (seen.has(id)) return
    seen.add(id)
    lines.push(`${depth ? `${'  '.repeat(depth - 1)}└ ` : ''}${restack.has(id) ? '⚠ ' : ''}${id}`)
    for (const [child, parent] of parents) if (parent === id) visit(child, depth + 1)
  }
  for (const [id, parent] of parents) if (!parent) visit(id, 0)
  for (const id of parents.keys()) visit(id, 0)
  return lines
}

async function wtm($: EngineInterface, cli: string, args: string[]) {
  const argv = cli.endsWith('.js') ? ['node', cli, ...args] : [cli, ...args]
  const ran = await $.process.run(argv, { timeoutMs: 600_000 })
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `${cli} exited ${ran.exitCode}`)
  return ran.stdout
}

async function load($: EngineInterface, cli: string): Promise<Tree[]> {
  try {
    const trees = JSON.parse(await wtm($, cli, ['list', '--json'])) as Tree[]
    await update($, view, () => ({ trees }))
    return trees
  } catch (error) {
    await update($, view, () => ({ trees: [], error: String((error as Error).message ?? error) }))
    return []
  }
}

/** Runs one action, shows what it is doing, then reads the worktrees again. */
async function act($: EngineInterface, cli: string, busy: string, task: () => Promise<string>) {
  await update($, view, v => ({ ...v, busy }))
  try {
    $.ui.toast(await task())
  } catch (error) {
    $.ui.toast(String((error as Error).message ?? error))
  }
  await load($, cli)
}

async function autoLink($: EngineInterface, cli: string, cwd: string) {
  const trees = await load($, cli)
  // Worktrees can sit inside the root checkout, so the deepest match is the current one.
  const here = trees
    .filter(t => cwd === t.path || cwd.startsWith(`${t.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]
  if (!here || here.isMain || here.deps !== 'missing') return
  await act($, cli, `Linking ${name(here)}…`, async () => {
    await wtm($, cli, ['link', here.path])
    return `Linked dependencies into ${name(here)}`
  })
}

export const register: Register = (on, options) => {
  const cli = String(options.cli ?? 'wtm')
  const editor = String(options.editor ?? 'code')

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'worktrees', description: 'Show git worktrees and link their dependencies' })
    // Not awaited: linking a large folder must not hold up the session.
    if (options.autoLink !== false) void autoLink($, cli, e.cwd)

    return next(e)
  })

  on('command.run', { command: 'worktrees' }, async $ => {
    const { isPlaced } = await $.ui.open({ id: PANE, title: 'Worktrees' })
    const trees = await load($, cli)
    if (isPlaced) return { text: 'Worktrees pane opened.' }
    const error = (await read($, view)).error
    return { text: error ?? trees.map(t => `${name(t)} [${t.isMain ? 'root' : (DEPS[t.deps] ?? 'no dependencies')}] ${t.path}`).join('\n') }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const { trees, error, busy } = await read($, view)

    return (
      <Box flexDirection="column" gap={1}>
        <Box gap={1}>
          <Button key="refresh" label="Refresh" onPress={() => load($, cli).then(() => undefined)} />
          {busy !== undefined && <Text dimColor>{busy}</Text>}
        </Box>
        {error !== undefined && <Text color="error">{error}</Text>}
        {error === undefined && trees.length === 0 && <Text dimColor>No worktrees to show.</Text>}
        {trees.length > 0 && (
          <Box flexDirection="column">
            {graph(trees).map(line => (
              <Text wrap="truncate-end">{line}</Text>
            ))}
          </Box>
        )}
        {trees.map(t => (
          <Box flexDirection="column" borderStyle="round" paddingX={1}>
            <Text bold>{name(t)}</Text>
            <Text dimColor wrap="truncate-start">{t.path}</Text>
            <Text dimColor>
              {[
                t.isMain ? 'root' : DEPS[t.deps],
                t.changes ? `${t.changes} changed` : '',
                t.ahead || t.behind ? `↑${t.ahead} ↓${t.behind}` : '',
                t.stack ? `on ${t.stack.parent}${t.stack.needsRestack ? ', needs restack' : ''}` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            {!t.prunable && (
              <Box gap={1}>
                <Button
                  key={`open:${t.path}`}
                  label="Open in editor"
                  onPress={() =>
                    act($, cli, `Opening ${name(t)}…`, async () => {
                      const ran = await $.process.run([editor, '-n', t.path])
                      if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `${editor} failed`)
                      return `Opened ${name(t)}`
                    })
                  }
                />
                {!t.isMain && (
                  <Button
                    key={`link:${t.path}`}
                    label="Link"
                    onPress={() =>
                      act($, cli, `Linking ${name(t)}…`, async () => (await wtm($, cli, ['link', t.path])).trim())
                    }
                  />
                )}
              </Box>
            )}
          </Box>
        ))}
      </Box>
    )
  })
}
