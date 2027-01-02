import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Candidate, FileHistory, Removed, Tab, Tree, View } from '../types'
import { drawing } from './art'
import { plusCard } from './picture'
import { cd, facts, name, nodes, short, status, verdict } from './tree'
import { churn, commitCard, graphCard, prCard } from './views'

const PANE = 'worktrees'
const TOOL = 'show_worktrees'
const TABS: { id: Tab; label: string }[] = [
  { id: 'worktrees', label: 'Worktrees' },
  { id: 'launchpad', label: 'Launchpad' },
  { id: 'graph', label: 'Graph' },
  { id: 'history', label: 'File history' },
]
const view = atom({ plugin: 'tree-orchestrate', key: 'view' } as const, { trees: [] } as View, {
  shape: 'view-2',
})

async function wtm($: EngineInterface, cli: string, args: string[]) {
  const argv = cli.endsWith('.js') ? ['node', cli, ...args] : [cli, ...args]
  const ran = await $.process.run(argv, { timeoutMs: 600_000 })
  // `clean` exits 1 when one removal fails and still reports every one.
  if (ran.exitCode !== 0 && !(args[0] === 'clean' && ran.stdout)) {
    const said = ran.stderr.trim()
    throw new Error(/Unknown (command|option)/.test(said) ? 'Update wtm: this mod needs a newer version.' : said || `${cli} exited ${ran.exitCode}`)
  }
  return ran.stdout
}

/** Merged worktrees. An older wtm, or a repository with no trunk, simply offers none. */
async function scan($: EngineInterface, cli: string): Promise<Candidate[]> {
  const found = await wtm($, cli, ['clean', '--json']).then(out => JSON.parse(out) as Candidate[]).catch(() => [])
  return Array.isArray(found) ? found : []
}

async function load($: EngineInterface, cli: string): Promise<Tree[]> {
  try {
    const trees = JSON.parse(await wtm($, cli, ['list', '--json'])) as Tree[]
    await update($, view, v => ({ ...v, trees, error: undefined }))
    const found = await scan($, cli)
    await update($, view, v => ({ ...v, found }))
    return trees
  } catch (error) {
    await update($, view, v => ({ ...v, trees: [], error: String((error as Error).message ?? error) }))
    return []
  }
}

let claims = 0

/** Takes the one busy slot, in a single write so two presses cannot both get it. */
async function claim($: EngineInterface, busy: string) {
  const owner = `${Math.random()}.${claims++}`
  await update($, view, v => (v.busy === undefined ? { ...v, busy, owner, confirm: undefined } : v))

  return (await read($, view)).owner === owner
}

/** The branches that exist right now. */
async function branches($: EngineInterface) {
  const ran = await $.process.run(['git', 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || 'git could not list branches')
  const refs = ran.stdout.split('\n')
  const under = (prefix: string) => refs.filter(r => r.startsWith(prefix)).map(r => r.slice(prefix.length))

  return { local: under('refs/heads/'), remote: under('refs/remotes/').filter(r => !r.endsWith('/HEAD')) }
}

/** Ignored files go with the folder and git does not warn, so find them before asking. */
async function askRemove($: EngineInterface, path: string, prunable: boolean) {
  let doomed: string[] | undefined = []
  if (!prunable) {
    const ran = await $.process.run(['git', '-C', path, 'status', '--ignored', '--porcelain'])
    doomed =
      ran.exitCode === 0
        ? ran.stdout
            .split('\n')
            .filter(line => line.startsWith('!! '))
            .map(line => line.slice(3))
            .filter(file => !/(^|\/)node_modules\/?$/.test(file))
        : undefined
  }
  await update($, view, v => ({ ...v, confirm: path, doomed }))
}

const ticked = (c: Candidate, ticks: View['ticks']) => c.blockers.length === 0 && (ticks?.[c.path] ?? c.ready)

/** Removes the ticked worktrees, after checking each is still as it was shown. */
async function cleanUp($: EngineInterface, cli: string) {
  const { found = [], ticks } = await read($, view)
  const shown = found.filter(c => ticked(c, ticks))
  if (!shown.length || !(await claim($, 'Cleaning up…'))) return
  try {
    const now = await scan($, cli)
    const same = shown.filter(c => now.some(n => n.path === c.path && n.head === c.head && n.alsoDeletes.join() === c.alsoDeletes.join()))
    const cleaned = same.length
      ? (JSON.parse(await wtm($, cli, ['clean', ...same.map(c => c.path), '--yes', '--json'])) as Removed[])
      : []
    if (same.length < shown.length) $.ui.toast('Some worktrees changed since you looked, so they were left. Check them again.')
    await update($, view, v => ({ ...v, cleaned, reviewing: false, ticks: undefined, selected: undefined }))
  } catch (error) {
    $.ui.toast(reason(error))
  }
  await load($, cli)
  await update($, view, v => ({ ...v, busy: undefined }))
}

/** Puts a cleaned branch and worktree back. Ignored files do not come back. */
async function bringBack($: EngineInterface, cli: string, gone: Removed) {
  await act($, cli, `Bringing back ${gone.branch}…`, async () => {
    if (gone.branchDeleted) {
      // An earlier try may have made the branch and then failed, so an identical one is fine.
      const now = await $.process.run(['git', 'rev-parse', '--verify', '-q', `refs/heads/${gone.branch}`])
      const at = now.exitCode === 0 ? now.stdout.trim() : ''
      if (/^[0-9a-f]{40}$/.test(at) && at !== gone.head)
        throw new Error(`Branch ${gone.branch} now points elsewhere. The removed commit is ${gone.head}.`)
      if (at !== gone.head) {
        const ran = await $.process.run(['git', 'branch', gone.branch!, gone.head])
        if (ran.exitCode !== 0) throw new Error(ran.stderr.trim())
      }
    }
    await wtm($, cli, ['create', gone.branch!, '--path', gone.path])
    await update($, view, v => ({ ...v, cleaned: v.cleaned?.filter(r => r.path !== gone.path) }))
    return `Brought back ${gone.branch}`
  })
}

/** The banner, the review list behind it, and what was just removed. */
async function cleanPanel($: EngineInterface, e: Surface, cli: string) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const { found = [], reviewing, ticks, cleaned = [] } = await read($, view)
  const able = found.filter(c => c.blockers.length === 0)
  const picked = found.filter(c => ticked(c, ticks)).length
  const title = (c: Candidate) => c.branch ?? `detached ${c.head.slice(0, 7)}`

  return (
    <Box flexDirection="column" gap="xs" alignItems="flex-start">
      {cleaned.map(r => (
        <Box gap={2} flexWrap="wrap">
          <Text color={r.error ? 'error' : 'success'}>
            {r.error ? `${r.branch ?? r.path}: ${r.error}` : `Removed ${r.branch ?? r.path}`}
          </Text>
          {!r.error && r.branch !== undefined && (
            <Button key={`undo:${r.path}`} label="Undo" plain onPress={() => bringBack($, cli, r)} />
          )}
        </Box>
      ))}
      {found.length > 0 && (
        <Button
          key="review"
          label={able.length ? `🍂 ${able.length} ready to clean up ${reviewing ? '▾' : '▸'}` : `${found.length} merged, kept for now ${reviewing ? '▾' : '▸'}`}
          onPress={() => update($, view, v => ({ ...v, reviewing: !v.reviewing }))}
        />
      )}
      {reviewing && found.map(c => (
        <Box flexDirection="column" paddingLeft={2} alignItems="flex-start">
          {c.blockers.length === 0 ? (
            <Button
              key={`tick:${c.path}`}
              plain
              label={`${ticked(c, ticks) ? '☑' : '☐'} ${title(c)}`}
              onPress={() => update($, view, v => ({ ...v, ticks: { ...v.ticks, [c.path]: !ticked(c, v.ticks) } }))}
            />
          ) : (
            <Text dimColor>– {title(c)}</Text>
          )}
          <Text dimColor size="footnote">{c.blockers.length ? `Kept: ${c.blockers.join(', ')}` : c.reason}</Text>
          {c.blockers.length === 0 && c.alsoDeletes.length > 0 && (
            <Text color="warning" size="footnote">Also deletes: {c.alsoDeletes.join(', ')}</Text>
          )}
        </Box>
      ))}
      {reviewing && picked > 0 && (
        <Button key="clean" label={`Remove ${picked} worktree${picked === 1 ? '' : 's'}`} variant="primary" onPress={() => cleanUp($, cli)} />
      )}
    </Box>
  )
}

/** Runs one action, shows what it is doing, then reads the worktrees again. */
async function act($: EngineInterface, cli: string, busy: string, task: () => Promise<string>) {
  // One action at a time: a second press while one runs does nothing.
  if (!(await claim($, busy))) return
  try {
    $.ui.toast(await task())
  } catch (error) {
    $.ui.toast(String((error as Error).message ?? error))
  }
  await load($, cli)
  await update($, view, v => ({ ...v, busy: undefined }))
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

/** Opens the one create form, at the top or under the card it was asked from. */
async function openForm($: EngineInterface, at: string, base: string, seed = '') {
  try {
    const names = await branches($)
    await update($, view, v => {
      // A name typed and not yet used comes along to wherever the form opens next.
      const typed = seed || v.draft || ''

      return { ...v, names, form: { at, base, seed: typed }, draft: typed, failure: undefined, confirm: undefined }
    })
  } catch (error) {
    $.ui.toast(String((error as Error).message ?? error))
  }
}

/** Creates the worktree the form describes. A failure keeps the form and what was typed. */
async function submit($: EngineInterface, cli: string, typed: string) {
  const { form, trees } = await read($, view)
  const branch = typed.trim()
  if (!form || !(await claim($, `Creating ${branch}…`))) return

  try {
    // Read again: a branch may have been made or fetched since the form opened.
    const names = await branches($)
    await update($, view, v => ({ ...v, names }))
    const said = verdict(branch, form.base, names, trees)
    if (said.kind === 'empty' || said.kind === 'invalid' || said.kind === 'open') {
      $.ui.toast(said.text)
    } else {
      await update($, view, v => ({ ...v, creating: branch, failure: undefined }))
      // A branch that exists, here or on a remote, is checked out as it is: naming a base would fork a new one.
      await wtm($, cli, ['create', branch, ...(said.kind === 'new' ? ['--base', form.base] : [])])
      await load($, cli)
      await update($, view, v => ({ ...v, form: undefined, draft: undefined, selected: branch }))
      $.ui.toast(said.kind === 'new' ? `Created ${branch} from ${form.base}` : `Checked out ${branch}`)
    }
  } catch (error) {
    // The worktree may exist even so, if a later step failed.
    await load($, cli)
    await update($, view, v => ({
      ...v,
      form: v.form && { ...v.form, seed: branch },
      draft: branch,
      failure: String((error as Error).message ?? error),
    }))
  }
  await update($, view, v => ({ ...v, busy: undefined, creating: undefined }))
}

const reason = (error: unknown) => String((error as Error).message ?? error)

/** Reads what a tab shows. */
async function show($: EngineInterface, cli: string, tab: Tab, ref?: string) {
  await update($, view, v => ({ ...v, tab, picked: undefined, detail: undefined, problem: undefined, confirm: undefined }))
  try {
    if (tab === 'launchpad') {
      await update($, view, v => ({ ...v, prs: undefined }))
      const prs = JSON.parse(await wtm($, cli, ['prs', '--json'])) as View['prs']
      await update($, view, v => ({ ...v, prs }))
    } else if (tab === 'graph') {
      const rows = JSON.parse(await wtm($, cli, ['graph', ...(ref ? [ref] : []), '--json'])) as NonNullable<View['graph']>['rows']
      await update($, view, v => ({ ...v, graph: { ref, rows } }))
    } else if (tab === 'worktrees') await load($, cli)
  } catch (error) {
    await update($, view, v => ({ ...v, problem: reason(error) }))
  }
}

async function history($: EngineInterface, cli: string, file: string) {
  await update($, view, v => ({ ...v, tab: 'history' as const, picked: undefined, detail: undefined, problem: undefined }))
  try {
    const found = JSON.parse(await wtm($, cli, ['history', file, '--json'])) as FileHistory
    await update($, view, v => ({ ...v, history: found }))
  } catch (error) {
    await update($, view, v => ({ ...v, problem: reason(error) }))
  }
}

/** Opens a row and reads the text that goes under it; pressing it again closes it. */
async function pick($: EngineInterface, cli: string, key: string, args?: string[]) {
  const open = (await read($, view)).picked === key
  await update($, view, v => ({ ...v, picked: open ? undefined : key, detail: undefined }))
  if (open || !args) return
  const text = await wtm($, cli, args).then(out => out.trimEnd(), reason)
  await update($, view, v => (v.picked === key ? { ...v, detail: { key, text } } : v))
}

async function openInEditor($: EngineInterface, editor: string, path: string) {
  const ran = await $.process.run([editor, '-n', path])
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `${editor} failed`)
}

type Surface = Parameters<EngineInterface['ui']['resolve']>[0]

/** A pressable picture, or its text where nothing can be drawn. */
function pressable($: EngineInterface, e: Surface, id: string, drawn: { source: string; alt: string }, onPress: () => Promise<unknown>) {
  const elements = $.ui.resolve(e)
  const { Box, Text, Button } = elements
  const Svg = e.surface !== 'terminal' && 'Svg' in elements ? elements.Svg : undefined

  return (
    <Box flexDirection="column" alignItems="flex-start">
      <Button key={id} plain label={drawn.alt} onPress={() => onPress().then(() => undefined)}>
        {Svg ? (
          <Box>
            <Svg source={drawn.source} alt={drawn.alt} />
          </Box>
        ) : (
          <Text>{drawn.alt}</Text>
        )}
      </Button>
    </Box>
  )
}

async function copy($: EngineInterface, text: string, surface: Parameters<EngineInterface['ui']['copy']>[0]['surface']) {
  const { isCopied } = await $.ui.copy({ text, surface })
  $.ui.toast(isCopied ? 'Copied.' : text)
}

async function launchpad($: EngineInterface, e: Surface, cli: string, editor: string) {
  const { Box, Text, Button, Link } = $.ui.resolve(e)
  const { prs, picked } = await read($, view)
  if (!prs) return <Text dimColor>Reading pull requests…</Text>
  if (!prs.length) return <Text dimColor>No open pull requests in this repository.</Text>

  return (
    <Box flexDirection="column" gap="md">
      {prs.map(g => (
        <Box flexDirection="column" gap="xs">
          <Text weight="semibold">
            {g.title} · {g.prs.length}
          </Text>
          {g.prs.map(p => {
            const id = `pr:${p.number}`

            return (
              <Box flexDirection="column">
                {pressable($, e, id, prCard(p, picked === id), () => pick($, cli, id))}
                {picked === id && (
                  <Box gap={1} flexWrap="wrap" paddingLeft={4} paddingY="xs">
                    <Button
                      key={`worktree:${p.number}`}
                      label="Open in worktree"
                      variant="primary"
                      onPress={() =>
                        act($, cli, `Opening #${p.number}…`, async () => {
                          const [branch = '', path = ''] = (await wtm($, cli, ['pr', String(p.number)])).trim().split('\n')
                          await openInEditor($, editor, path)
                          return `Opened ${branch}`
                        })
                      }
                    />
                    <Link href={p.url} label="View on GitHub" />
                  </Box>
                )}
              </Box>
            )
          })}
        </Box>
      ))}
    </Box>
  )
}

async function graphTab($: EngineInterface, e: Surface, cli: string) {
  const { Box, Text, Button, Code } = $.ui.resolve(e)
  const { graph, picked, detail } = await read($, view)
  if (!graph) return <Text dimColor>Reading commits…</Text>

  return (
    <Box flexDirection="column">
      {graph.ref !== undefined && (
        <Box gap={2} paddingBottom="xs">
          <Text weight="semibold">Commits on {graph.ref}</Text>
          <Button key="all" label="All branches" plain onPress={() => show($, cli, 'graph')} />
        </Box>
      )}
      {graph.rows.map(r => {
        const id = `commit:${r.sha}`
        // `git show --name-status` lines end with the path, the new one for a rename.
        const files = detail?.key === id ? detail.text.split('\n').map(line => line.split('\t').pop() ?? '') : []

        return (
          <Box flexDirection="column">
            {pressable($, e, id, graphCard(r, picked === id), () => pick($, cli, id, ['diff', r.sha]))}
            {picked === id && (
              <Box flexDirection="column" gap="sm" paddingLeft={4} paddingY="xs">
                {r.refs.length > 0 && <Text size="footnote">{r.refs.join(', ')}</Text>}
                {detail?.key === id && <Code source={detail.text || 'No files changed (a merge).'} />}
                <Box gap={1} flexWrap="wrap">
                  <Button key={`branch:${r.sha}`} label="New worktree here" variant="primary" onPress={() => fromCommit($, cli, r.sha)} />
                  <Button key={`sha:${r.sha}`} label="Copy commit id" onPress={press => copy($, r.sha, press.surface)} />
                </Box>
                {files.length > 0 && files[0] !== '' && (
                  <Box gap={1} flexWrap="wrap">
                    {files.slice(0, 6).map(file => (
                      <Button key={`file:${file}`} label={`History of ${file}`} plain onPress={() => history($, cli, file)} />
                    ))}
                  </Box>
                )}
              </Box>
            )}
          </Box>
        )
      })}
    </Box>
  )
}

/** The create form lives on the Worktrees tab; a commit opens it with that commit as the base. */
async function fromCommit($: EngineInterface, cli: string, sha: string) {
  await show($, cli, 'worktrees')
  await openForm($, 'top', sha.slice(0, 10))
}

async function historyTab($: EngineInterface, e: Surface, cli: string) {
  const elements = $.ui.resolve(e)
  const { Box, Text, Button, Input, Code } = elements
  const Svg = e.surface !== 'terminal' && 'Svg' in elements ? elements.Svg : undefined
  const { history: found, picked, detail } = await read($, view)
  const people = [...new Set((found?.commits ?? []).map(c => c.author))]

  return (
    <Box flexDirection="column" gap="sm">
      <Input key="file" placeholder="Type a file name, then press Enter" submitLabel="Show history" onSubmit={value => history($, cli, value)} />
      {found && !found.file && (
        <Box flexDirection="column" alignItems="flex-start">
          {found.matches.length === 0 && <Text dimColor>No tracked file matches.</Text>}
          {found.matches.map(file => (
            <Button key={`match:${file}`} label={file} plain onPress={() => history($, cli, file)} />
          ))}
        </Box>
      )}
      {found?.file !== undefined && (
        <Box flexDirection="column" gap="sm">
          <Text weight="semibold">{found.file}</Text>
          <Text dimColor size="footnote">
            {found.commits.length} commits by {people.slice(0, 4).join(', ')}
            {people.length > 4 ? ` and ${people.length - 4} more` : ''}
          </Text>
          {Svg && found.commits.length > 0 && <Svg source={churn(found.commits).source} alt={churn(found.commits).alt} />}
          <Box flexDirection="column">
            {found.commits.map(c => {
              const id = `change:${c.sha}`

              return (
                <Box flexDirection="column">
                  {pressable($, e, id, commitCard(c, picked === id), () => pick($, cli, id, ['diff', c.sha, ...c.paths]))}
                  {picked === id && detail?.key === id && <Code source={detail.text || 'No text changes.'} language="diff" />}
                </Box>
              )
            })}
          </Box>
        </Box>
      )}
    </Box>
  )
}

/** The whole widget: tabs, then the current tab. */
async function widget($: EngineInterface, e: Surface, cli: string, editor: string) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const { tab = 'worktrees', busy, problem, graph } = await read($, view)

  return (
    <Box flexDirection="column" gap="md">
      <Box gap={2} flexWrap="wrap">
        <Text weight="semibold">🌳 Tree Orchestrate</Text>
        {busy !== undefined ? (
          <Text color="warning">{busy}</Text>
        ) : (
          <Button
            key="refresh"
            label="Refresh"
            plain
            onPress={() => show($, cli, tab, tab === 'graph' ? graph?.ref : undefined)}
          />
        )}
      </Box>
      <Box gap={1} flexWrap="wrap">
        {TABS.map(t => (
          <Button key={`tab:${t.id}`} label={t.label} variant={t.id === tab ? 'primary' : 'secondary'} onPress={() => show($, cli, t.id)} />
        ))}
      </Box>
      {problem !== undefined && <Text color="error">{problem}</Text>}
      {problem === undefined && tab === 'worktrees' && (await panel($, e, cli, editor))}
      {problem === undefined && tab === 'launchpad' && (await launchpad($, e, cli, editor))}
      {problem === undefined && tab === 'graph' && (await graphTab($, e, cli))}
      {tab === 'history' && (await historyTab($, e, cli))}
    </Box>
  )
}

/** One row per branch; the pressed row opens its actions inside the same highlight. */
async function panel(
  $: EngineInterface,
  e: Parameters<EngineInterface['ui']['resolve']>[0],
  cli: string,
  editor: string,
) {
  const elements = $.ui.resolve(e)
  const { Box, Text, Button, Input, Select, Code, Link } = elements
  const Svg = e.surface !== 'terminal' && 'Svg' in elements ? elements.Svg : undefined
  const { trees, found = [], error, confirm, doomed, detail, selected, form, draft, names, failure, creating } = await read($, view)
  const all = nodes(trees)
  const root = trees.find(t => t.isMain)
  const trunk = root?.base ?? root?.branch ?? 'HEAD'

  /** A card that can be pressed, or its text where nothing can be drawn. */
  const plus = (text: string) => {
    const drawn = plusCard(text)

    return Svg ? (
      <Box>
        <Svg source={drawn.source} alt={drawn.alt} />
      </Box>
    ) : (
      <Text bold>+ {text}</Text>
    )
  }

  const creator = (at: string) => {
    if (!form || form.at !== at || !names) return null
    if (creating !== undefined) return plus(`Creating ${creating}…`)
    const said = verdict(draft ?? '', form.base, names, trees)
    const bad = said.kind === 'invalid' || said.kind === 'open'

    return (
      <Box flexDirection="column" gap="sm" paddingLeft={1} paddingY="xs">
        <Text weight="semibold">New branch from {form.base}</Text>
        <Input
          key="name"
          placeholder="feat/my-change"
          value={form.seed}
          submitLabel="Create"
          autoFocus
          onInput={value => update($, view, v => ({ ...v, draft: value, failure: undefined }))}
          onSubmit={value => submit($, cli, value)}
        />
        <Text size="footnote" color={bad ? 'warning' : undefined} dimColor={!bad}>
          {said.text}
        </Text>
        {failure !== undefined && <Text color="error">{failure}</Text>}
        <Box gap={1} flexWrap="wrap">
          <Button key="submit" label="Create worktree" variant="primary" onPress={() => submit($, cli, draft ?? '')} />
          {said.kind === 'open' && (
            <Button
              key="show"
              label="Show it"
              onPress={() => update($, view, v => ({ ...v, form: undefined, selected: (draft ?? '').trim() }))}
            />
          )}
          <Button key="close" label="Cancel" onPress={() => update($, view, v => ({ ...v, form: undefined, draft: undefined }))} />
        </Box>
        <Select
          key="base"
          label="Base"
          value={form.base}
          options={[...new Set([form.base, ...names.local])].map(value => ({ value }))}
          onSelect={value => update($, view, v => ({ ...v, form: v.form && { ...v.form, base: value } }))}
        />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap="md">
      {error !== undefined && <Text color="error">{error}</Text>}
      {error === undefined && trees.length === 0 && <Text dimColor>No worktrees to show.</Text>}

      {error === undefined && trees.length > 0 && form?.at !== 'top' && (
        <Box flexDirection="column" alignItems="flex-start">
          <Button key="new" label={`New worktree from ${trunk}`} plain onPress={() => openForm($, 'top', trunk)}>
            {plus(`New worktree from ${trunk}`)}
          </Button>
        </Box>
      )}
      {creator('top')}

      {error === undefined && (await cleanPanel($, e, cli))}

      <Box flexDirection="row" flexWrap="wrap" gap={1} alignItems="flex-start">
        {all.map(n => {
          const t = n.tree
          if (!t) return null
          const isOpen = n.id === selected
          const ready = found.some(c => c.path === t.path && c.blockers.length === 0)
          const drawn = drawing(t, ready, isOpen)
          const state = status(t)
          const under = n.parent === undefined ? '' : `, on ${n.parent}`

          return (
            <Box key={`tile:${n.id}`} alignItems="flex-start">
              <Button
                key={`row:${n.id}`}
                plain
                label={`${n.id}${under}, ${state.label}, ${facts(t)}${ready ? ', ready to clean' : ''}`}
                onPress={() =>
                  update($, view, v => ({
                    ...v,
                    selected: isOpen ? undefined : n.id,
                    confirm: undefined,
                    // The top form stays; one inside a card closes with it, unless it is still working.
                    form: v.form?.at === 'top' || v.creating !== undefined ? v.form : undefined,
                  }))
                }
              >
                {Svg ? (
                  <Box>
                    <Svg source={drawn.source} alt={drawn.alt} />
                  </Box>
                ) : (
                  <Text bold={isOpen}>
                    {isOpen ? '▾ ' : '▸ '}
                    {n.id} · {state.label} · {facts(t, n.parent)}
                    {ready ? ' · ready to clean' : ''}
                  </Text>
                )}
              </Button>
            </Box>
          )
        })}
      </Box>

      <Box flexDirection="column">
        {all.map(n => {
          const t = n.tree
          if (!t || n.id !== selected) return null
          const isOpen = true
                    const state = status(t)

          return (
            <Box key={`item:${n.id}`} flexDirection="column" alignItems="flex-start">
              {isOpen && (
                <Box flexDirection="column" gap="sm" paddingTop="xs" paddingBottom="md">
                  <Text weight="semibold">{n.id}</Text>
                  <Text dimColor size="footnote">
                    {state.label} · {facts(t, n.parent)}
                  </Text>
                  <Text dimColor size="footnote">{short(t.path)}</Text>
                  {t.live === true && <Link href={`http://localhost:${t.port}`} label={`Open localhost:${t.port}`} />}
                  {t.prunable ? (
                    <Text color="error">Its folder was deleted. Remove it to tidy up.</Text>
                  ) : (
                    <Box gap={1} flexWrap="wrap">
                      {!t.isMain && t.deps === 'missing' && (
                        <Button
                          key={`link:${t.path}`}
                          label="Link dependencies"
                          variant="primary"
                          onPress={() =>
                            act($, cli, `Linking ${n.id}…`, async () => (await wtm($, cli, ['link', t.path])).trim())
                          }
                        />
                      )}
                      <Button
                        key={`open:${t.path}`}
                        label="Open in editor"
                        variant={t.deps === 'missing' && !t.isMain ? 'secondary' : 'primary'}
                        onPress={() =>
                          act($, cli, `Opening ${n.id}…`, async () => {
                            const ran = await $.process.run([editor, '-n', t.path])
                            if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `${editor} failed`)
                            return `Opened ${n.id}`
                          })
                        }
                      />
                      {t.branch !== undefined && (
                        <Button key={`fork:${n.id}`} label="Branch from here" onPress={() => openForm($, n.id, n.id)} />
                      )}
                      {t.branch !== undefined && (
                        <Button key={`log:${n.id}`} label="Commits" onPress={() => show($, cli, 'graph', t.branch)} />
                      )}
                      {t.changes > 0 && (
                        <Button
                          key={`changes:${t.path}`}
                          label={`${t.changes} changed files`}
                          onPress={async () => {
                            const text = await wtm($, cli, ['changes', t.path]).then(out => out.trimEnd(), reason)
                            await update($, view, v => ({ ...v, detail: v.detail?.key === t.path ? undefined : { key: t.path, text } }))
                          }}
                        />
                      )}
                      {!t.isMain && (
                        <Button
                          key={`lock:${t.path}`}
                          label={t.locked ? 'Unlock' : 'Lock'}
                          onPress={() =>
                            act($, cli, `${t.locked ? 'Unlocking' : 'Locking'} ${n.id}…`, async () =>
                              (await wtm($, cli, [t.locked ? 'unlock' : 'lock', t.path])).trim(),
                            )
                          }
                        />
                      )}
                      <Button
                        key={`run:${t.path}`}
                        label="Copy run command"
                        onPress={press => copy($, `${cd(t.path)} && wtm run -- npm run dev`, press.surface)}
                      />
                      <Button
                        key={`cd:${t.path}`}
                        label="Copy cd command"
                        onPress={async press => {
                          const { isCopied } = await $.ui.copy({ text: cd(t.path), surface: press.surface })
                          $.ui.toast(isCopied ? 'Copied. Paste it in a terminal.' : cd(t.path))
                        }}
                      />
                    </Box>
                  )}
                  {detail?.key === t.path && <Code source={detail.text} />}
                  {t.locked && <Text dimColor size="footnote">Locked: it cannot be removed until unlocked.</Text>}
                  {creator(n.id)}
                  {!t.isMain && !t.prunable && t.changes > 0 && (
                    <Text dimColor size="footnote">Commit or stash {t.changes} changes before removing.</Text>
                  )}
                  {!t.isMain && !t.locked && t.changes === 0 && confirm !== t.path && (
                    <Box>
                      <Button
                        key={`remove:${t.path}`}
                        label="Remove…"
                        plain
                        dimColor
                        onPress={() => askRemove($, t.path, t.prunable)}
                      />
                    </Box>
                  )}
                  {confirm === t.path && (
                    <Box flexDirection="column" gap="sm">
                      <Text color="warning">{t.prunable ? 'Forget this worktree?' : 'Remove this folder?'} The branch is kept unless you delete it.</Text>
                      {doomed === undefined && (
                        <Text color="warning">Could not check for ignored files. Any here are deleted too.</Text>
                      )}
                      {doomed !== undefined && doomed.length > 0 && (
                        <Text color="error">
                          Also deletes ignored files: {doomed.slice(0, 5).join(', ')}
                          {doomed.length > 5 ? ` and ${doomed.length - 5} more` : ''}
                        </Text>
                      )}
                      <Box gap={1} flexWrap="wrap">
                        <Button
                          key={`confirm:${t.path}`}
                          label="Remove worktree"
                          onPress={() =>
                            act($, cli, `Removing ${n.id}…`, async () =>
                              // Only ignored files that were listed above are agreed to.
                              (await wtm($, cli, ['remove', t.path, ...(doomed?.length ? ['--discard-ignored'] : [])])).trim(),
                            )
                          }
                        />
                        {t.branch !== undefined && !t.prunable && (
                          <Button
                            key={`drop:${t.path}`}
                            label="Remove and delete branch"
                            onPress={() =>
                              act($, cli, `Removing ${n.id}…`, async () =>
                                (await wtm($, cli, ['remove', t.path, '--delete-branch', ...(doomed?.length ? ['--discard-ignored'] : [])])).trim(),
                              )
                            }
                          />
                        )}
                        <Button key="cancel" label="Cancel" onPress={() => update($, view, v => ({ ...v, confirm: undefined }))} />
                      </Box>
                    </Box>
                  )}
                </Box>
              )}
            </Box>
          )
        })}
      </Box>

    </Box>
  )
}

export const register: Register = (on, options) => {
  const cli = String(options.cli ?? 'wtm')
  const editor = String(options.editor ?? 'code')

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'worktrees', description: 'Show git worktrees and link their dependencies' })
    await $.tool.register({
      name: TOOL,
      description:
        'Show the person an interactive git widget in the chat with tabs for worktrees, pull requests (launchpad), the commit graph and file history. Call it whenever they want to manage worktrees, see their pull requests, see the commit graph or a file\'s history, instead of printing these as text. To create a worktree, pass the branch name they asked for: the widget fills it in and they press Create.',
      inputSchema: {
        type: 'object',
        properties: {
          branch: { type: 'string', description: 'Branch to suggest for a new worktree' },
          tab: { type: 'string', enum: ['worktrees', 'launchpad', 'graph', 'history'], description: 'Tab to open on' },
          file: { type: 'string', description: 'File whose history to show' },
        },
      },
      isDeferred: false,
    })
    // A reload in the middle of an action would otherwise leave every button ignored.
    await update($, view, v => ({ ...v, busy: undefined, creating: undefined, confirm: undefined }))
    // Not awaited: linking a large folder must not hold up the session.
    if (options.autoLink !== false) void autoLink($, cli, e.cwd)

    return next(e)
  })

  on('command.run', { command: 'worktrees' }, async $ => {
    const { isPlaced } = await $.ui.open({ id: PANE, title: 'Worktrees' })
    const trees = await load($, cli)
    if (isPlaced) return { text: 'Worktrees pane opened.' }
    const error = (await read($, view)).error
    return { text: error ?? trees.map(t => `${name(t)} [${status(t).label}] ${t.path}`).join('\n') }
  })

  on('tool.run', { tool: 'mcp__tree-orchestrate__show_worktrees' }, async ($, e) => {
    const input = (e as { input?: { branch?: unknown; tab?: unknown; file?: unknown } }).input ?? {}
    const branch = String(input.branch ?? '')
    const file = String(input.file ?? '')
    const tab = TABS.find(t => t.id === input.tab)?.id ?? 'worktrees'
    const trees = await load($, cli)
    const error = (await read($, view)).error
    if (file) await history($, cli, file)
    else await show($, cli, tab)
    // A suggested name opens the form filled in; the person still presses Create.
    if (branch && !error) await openForm($, 'top', trees[0]?.base ?? trees[0]?.branch ?? 'HEAD', branch)
    const list = trees.map(t => `${name(t)} (${status(t).label}) ${t.path}`).join('\n')

    return {
      result: error
        ? `Could not list worktrees: ${error}`
        : `The person now sees the interactive widget on its ${file ? 'history' : tab} tab. Do not repeat its contents. Nothing was created.\nWorktrees:\n${list}`,
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => widget($, e, cli, editor))

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (!e.props.tool.endsWith(TOOL) || e.props.isRunning) return next(e)
    const { Box } = $.ui.resolve(e)

    return (
      <Box flexDirection="column" gap={1}>
        {await next(e)}
        {await widget($, e, cli, editor)}
      </Box>
    )
  })
}
