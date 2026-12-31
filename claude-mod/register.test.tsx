import { expect, mock, test } from 'claude-code/testing'

const tree = (path: string, branch: string, extra = {}) => ({
  path, head: 'abc1234', branch, isMain: false, prunable: false, changes: 0, base: 'main', ahead: 0, behind: 0, deps: 'shared', ...extra,
})
const TREES = [
  tree('/r', 'main', { isMain: true, deps: 'none' }),
  tree('/r/.claude/worktrees/a', 'a', { deps: 'missing' }),
  tree('/w/b', 'b', { stack: { parent: 'a', needsRestack: true } }),
]
const PANE = {
  plugin: 'tree-orchestrate',
  component: 'Pane',
  requestId: 'worktrees',
  props: { title: 'Worktrees', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

function engine(on: Parameters<Parameters<typeof test>[1]>[1], ran: string[], failure?: string) {
  on('command.register', () => ({ value: { command: 'worktrees' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    ran.push(e.argv.join(' '))
    return {
      value: { exitCode: failure ? 1 : 0, stdout: e.argv[1] === 'list' ? JSON.stringify(TREES) : 'linked', stderr: failure ?? '' },
    }
  })
}

test('the pane shows the fork graph and runs link and open, on each surface', async ($, on) => {
  const ran: string[] = []
  engine(on, ran)
  await $.command.run({ command: 'worktrees' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /└ ⚠ b/ }))?.text).toBe('  └ ⚠ b')
    await ui.press({ key: 'link:/w/b' })
    await ui.press({ key: 'open:/w/b' })
    await ui.unmount()
  }
  expect(ran.filter(c => c === 'wtm link /w/b').length).toBe(2)
  expect(ran.filter(c => c === 'code -n /w/b').length).toBe(2)
})

test('a session starting in an unlinked worktree inside the root links it', async ($, on) => {
  const ran: string[] = []
  const clock = mock.clock(on)
  engine(on, ran)
  await $.session.start({ cwd: '/r/.claude/worktrees/a/src', surface: 'desktop', isInteractive: true })
  await clock.advance(1)
  expect(ran).toContain('wtm link /r/.claude/worktrees/a')
})

test('a missing command is explained in the pane', async ($, on) => {
  engine(on, [], 'wtm: command not found')
  await $.command.run({ command: 'worktrees' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /not found/ }))?.text).toBe('wtm: command not found')
  await ui.unmount()
})
