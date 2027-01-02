import { expect, mock, test } from 'claude-code/testing'

const tree = (path: string, branch: string, extra = {}) => ({
  path, head: 'abc1234', branch, isMain: false, prunable: false, changes: 0, base: 'main', ahead: 0, behind: 0, deps: 'shared', ...extra,
})
const TREES = [
  tree('/r', 'main', { isMain: true, deps: 'none' }),
  tree('/r/.claude/worktrees/a', 'a', { deps: 'missing' }),
  tree('/w/b', 'b', { stack: { parent: 'a', needsRestack: true } }),
  tree('/w/gone', 'gone', { prunable: true, deps: 'none' }),
]
const PANE = {
  plugin: 'tree-orchestrate',
  component: 'Pane',
  requestId: 'worktrees',
  props: { title: 'Worktrees', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const FOUND = [{ path: '/w/b', branch: 'b', head: 'abc1234', reason: 'Changes are already in main', blockers: [], alsoDeletes: [], ready: true }]

function engine(on: Parameters<Parameters<typeof test>[1]>[1], ran: string[], failure?: string) {
  on('command.register', () => ({ value: { command: 'worktrees' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.copy', (_, e) => {
    ran.push(e.text)
    return { value: { isCopied: true } }
  })
  on('tool.register', () => ({ value: { tool: 'mcp__tree-orchestrate__show_worktrees' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    ran.push(e.argv.join(' '))
    if (e.argv.includes('--ignored')) {
      return { value: { exitCode: 0, stdout: '!! .env.local\n!! node_modules/\n', stderr: '' } }
    }
    if (e.argv[0] === 'git') {
      const refs = 'refs/heads/main\nrefs/heads/a\nrefs/heads/b\nrefs/heads/old\nrefs/remotes/origin/HEAD\nrefs/remotes/origin/theirs\nrefs/remotes/origin/twin\nrefs/remotes/fork/twin'
      return { value: { exitCode: 0, stdout: refs, stderr: '' } }
    }
    const out: Record<string, unknown> = {
      prs: [{ title: 'Needs your review', prs: [{ number: 7, title: 'Add thing', branch: 'thing', url: 'https://example.com/7', author: 'sam', draft: false, checks: 'fail', conflicts: false, review: '', added: 3, removed: 1 }] }],
      graph: [{ sha: 'abcdef1234567', subject: 'first', author: 'sam', when: '2 days ago', refs: ['main'], lane: 0, through: [], from: [], to: [] }],
      history: { file: 'src/a.ts', matches: [], commits: [{ sha: 'abcdef1234567', subject: 'first', author: 'sam', when: 'now', added: 4, removed: 0, paths: ['src/a.ts'] }] },
    }
    if (e.argv[1] === 'clean') {
      const done = e.argv.includes('--yes')
      return { value: { exitCode: 0, stdout: JSON.stringify(done ? [{ path: '/w/b', branch: 'b', head: 'abc1234', branchDeleted: true }] : FOUND), stderr: '' } }
    }
    if (e.argv[1] === 'diff') return { value: { exitCode: 0, stdout: e.argv.length > 3 ? '+added line' : 'M\tsrc/a.ts', stderr: '' } }
    if (e.argv[1] === 'pr') return { value: { exitCode: 0, stdout: 'thing\n/w/thing\n', stderr: '' } }
    if (out[e.argv[1]!]) return { value: { exitCode: 0, stdout: JSON.stringify(out[e.argv[1]!]), stderr: '' } }
    const refused = e.argv.includes('nope')
    return {
      value: {
        exitCode: failure || refused ? 1 : 0,
        stdout: e.argv[1] === 'list' ? JSON.stringify(TREES) : 'linked',
        stderr: failure ?? (refused ? 'fatal: folder exists' : ''),
      },
    }
  })
}

test('pressing a row shows its actions, on each surface', async ($, on) => {
  const ran: string[] = []
  engine(on, ran)
  await $.command.run({ command: 'worktrees' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'open:/w/b' })).toBeUndefined()
    await ui.press({ key: 'row:b' })
        await ui.press({ key: 'open:/w/b' })
    await ui.press({ key: 'cd:/w/b' })
    await ui.press({ key: 'row:b' })
    expect(await ui.find({ key: 'open:/w/b' })).toBeUndefined()
    await ui.unmount()
  }
  expect(ran.filter(c => c === 'code -n /w/b').length).toBe(2)
  expect(ran).toContain("cd '/w/b'")
})

test('a session starting in an unlinked worktree inside the root links it', async ($, on) => {
  const ran: string[] = []
  const clock = mock.clock(on)
  engine(on, ran)
  await $.session.start({ cwd: '/r/.claude/worktrees/a/src', surface: 'desktop', isInteractive: true })
  await clock.advance(1)
  expect(ran).toContain('wtm link /r/.claude/worktrees/a')
})

test('a button is never wider than its card, and a deleted folder can be removed', async ($, on) => {
  const ran: string[] = []
  engine(on, ran)
  await $.command.run({ command: 'worktrees' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'tile:b' }))?.props.alignItems).toBe('flex-start')
  await ui.press({ key: 'row:gone' })
  await ui.press({ key: 'remove:/w/gone' })
  await ui.press({ key: 'confirm:/w/gone' })
  expect(ran).toContain('wtm remove /w/gone')
  await ui.unmount()
})

test('the new card previews what will happen and keeps the form when creating fails', async ($, on) => {
  const ran: string[] = []
  engine(on, ran)
  await $.command.run({ command: 'worktrees' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const create = async (text: string) => {
    await ui.press({ key: 'new' }).catch(() => undefined)
    await ui.input({ key: 'name', text })
  }
  const creates = () => ran.filter(c => c.startsWith('wtm create'))

  for (const refused of ['', 'two words', '-x', 'b', 'x.lock/y', '@', 'twin']) await create(refused)
  expect(creates()).toEqual([])
  await create('nope')
  expect((await ui.find({ type: 'Text', text: /folder exists/ }))?.text).toBe('fatal: folder exists')
  expect((await ui.find({ key: 'name' }))?.props.value).toBe('nope')
  await create('old')
  await create('theirs')
  expect(creates()).toEqual(['wtm create nope --base main', 'wtm create old', 'wtm create theirs'])
  expect(await ui.find({ key: 'name' })).toBeUndefined()
  await ui.unmount()
})

test('a missing command is explained in the pane', async ($, on) => {
  engine(on, [], 'wtm: command not found')
  await $.command.run({ command: 'worktrees' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /not found/ }))?.text).toBe('wtm: command not found')
  await ui.unmount()
})

test('the chat widget draws the tree, creates from the selected branch, and confirms removal', async ($, on) => {
  const ran: string[] = []
  engine(on, ran)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>row</Text>
  })
  await $.command.run({ command: 'worktrees' })
  const ui = await $.ui.mount({
    plugin: 'tree-orchestrate',
    component: 'ToolUse',
    requestId: 't1',
    surface: 'desktop',
    props: { tool_use_id: 't1', tool: 'mcp__tree-orchestrate__show_worktrees', input: {}, isRunning: false, isErrored: false, isInterrupted: false },
  } as never)
  expect((await ui.find({ type: 'Svg' }))?.props.alt).toContain('main')
  await ui.press({ key: 'row:b' })
  await ui.press({ key: 'fork:b' })
  await ui.input({ key: 'name', text: 'feat/new' })
  expect(ran).toContain('wtm create feat/new --base b')
  await ui.press({ key: 'row:b' })
  await ui.press({ key: 'remove:/w/b' })
  expect((await ui.find({ type: 'Text', text: /ignored files/ }))?.text).toBe('Also deletes ignored files: .env.local')
  await ui.press({ key: 'cancel' })
  expect(ran).not.toContain('wtm remove /w/b')
  await ui.press({ key: 'remove:/w/b' })
  await ui.press({ key: 'confirm:/w/b' })
  expect(ran).toContain('wtm remove /w/b --discard-ignored')
  // A row without dependencies offers to link them.
  await ui.press({ key: 'row:a' })
  await ui.press({ key: 'link:/r/.claude/worktrees/a' })
  expect(ran).toContain('wtm link /r/.claude/worktrees/a')
  await ui.unmount()
})

test('two detached worktrees at one commit both show, and a typed name survives a peek', async ($, on) => {
  TREES.push(tree('/w/d1', '', { branch: undefined }), tree('/w/d2', '', { branch: undefined }))
  engine(on, [])
  await $.command.run({ command: 'worktrees' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'row:detached abc1234' })).toBeDefined()
  expect(await ui.find({ key: 'row:detached abc1234 in d2' })).toBeDefined()
  await ui.press({ key: 'new' })
  await ui.input({ key: 'name', text: 'two words' })
  await ui.press({ key: 'row:b' })
  expect((await ui.find({ key: 'name' }))?.props.value).toBeDefined()
  await ui.unmount()
  TREES.splice(-2)
})

test('the tabs show pull requests, the graph and file history, and lead into worktrees', async ($, on) => {
  const ran: string[] = []
  engine(on, ran)
  await $.command.run({ command: 'worktrees' })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'tab:launchpad' })
    await ui.press({ key: 'pr:7' })
    await ui.press({ key: 'worktree:7' })
    await ui.press({ key: 'tab:graph' })
    await ui.press({ key: 'commit:abcdef1234567' })
    await ui.press({ key: 'file:src/a.ts' })
    await ui.press({ key: 'change:abcdef1234567' })
    expect((await ui.find({ type: 'Code' }))?.props.source).toBe('+added line')
    await ui.press({ key: 'tab:graph' })
    await ui.press({ key: 'commit:abcdef1234567' })
    await ui.press({ key: 'branch:abcdef1234567' })
    expect(await ui.find({ key: 'name' })).toBeDefined()
    await ui.press({ key: 'close' })
    await ui.unmount()
  }
  expect(ran).toContain('wtm pr 7')
  expect(ran).toContain('code -n /w/thing')
  expect(ran).toContain('wtm history src/a.ts --json')
})

test('merged worktrees are reviewed, removed on request, and can be brought back', async ($, on) => {
  const ran: string[] = []
  engine(on, ran)
  await $.command.run({ command: 'worktrees' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(ran.some(c => c.includes('--yes'))).toBe(false)
  await ui.press({ key: 'review' })
  await ui.press({ key: 'clean' })
  expect(ran).toContain('wtm clean /w/b --yes --json')
  await ui.press({ key: 'undo:/w/b' })
  expect(ran).toContain('git branch b abc1234')
  expect(ran).toContain('wtm create b --path /w/b')
  await ui.unmount()
})
