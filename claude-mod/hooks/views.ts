/** Cards for the Launchpad, Graph and History tabs. Each is a picture that stands alone. */
import type { FileCommit, GraphRow, PullRequest } from '../types'
import { clip, escape, svg, WIDTH } from './picture'

const LANES = ['#8fe0a8', '#7cc4f4', '#f4b860', '#c59cf6', '#f2726f', '#f4d35e']
const colour = (lane: number) => LANES[lane % LANES.length]!
const MUTED = '#9dbba8'
const BRIGHT = '#f1fbf4'

const panel = (x: number, height: number, selected: boolean, radius = 12) =>
  `<rect x="${x}" y="2" width="${WIDTH - x - 2}" height="${height - 4}" rx="${radius}" fill="${selected ? '#24643e' : '#173f2b'}" stroke="${selected ? '#8fe0a8' : '#5fae7c'}" stroke-opacity="${selected ? 1 : 0.3}"/>`
const text = (x: number, y: number, size: number, fill: string, value: string, extra = '') =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" ${extra}>${escape(value)}</text>`

export function prCard(p: PullRequest, selected: boolean) {
  const trouble = p.conflicts ? 'Conflicts' : p.checks === 'fail' ? 'Checks failing' : p.review === 'CHANGES_REQUESTED' ? 'Changes asked' : ''
  const good = !trouble && p.review === 'APPROVED' && p.checks !== 'pending' ? 'Approved' : ''
  const note = trouble || good || (p.checks === 'pending' ? 'Checks running' : p.draft ? 'Draft' : '')
  const ink = trouble ? '#f2726f' : good ? '#8fe0a8' : p.checks === 'pending' ? '#f4b860' : MUTED
  const chip = note ? note.length * 6.8 + 20 : 0
  const source = svg(
    64,
    panel(2, 64, selected) +
      `<circle cx="26" cy="32" r="6" fill="${ink}"/>` +
      text(48, 28, 15, BRIGHT, clip(p.title, (WIDTH - 90 - chip) / 8.4), 'font-weight="600"') +
      text(48, 48, 13, MUTED, clip(`#${p.number} · ${p.author} · +${p.added} −${p.removed} · ${p.branch}`, (WIDTH - 66) / 7)) +
      (note
        ? `<rect x="${WIDTH - 18 - chip}" y="14" width="${chip}" height="20" rx="10" fill="${ink}" fill-opacity="0.18"/>` +
          text(WIDTH - 18 - chip / 2, 28, 12, ink, note, 'text-anchor="middle" font-weight="600"')
        : ''),
  )

  return { source, alt: `#${p.number} ${p.title}, ${p.author}, ${p.branch}${note ? `, ${note}` : ''}` }
}

const HIGH = 40
const x = (lane: number) => 14 + Math.min(lane, 6) * 16

export function graphCard(r: GraphRow, selected: boolean) {
  const mid = HIGH / 2
  const line = (d: string, lane: number) =>
    `<path d="${d}" fill="none" stroke="${colour(lane)}" stroke-width="2" stroke-linecap="round"/>`
  const lines = [
    ...r.through.map(i => line(`M${x(i)} 0 V${HIGH}`, i)),
    ...r.from.map(i => line(`M${x(i)} 0 C${x(i)} ${mid / 2} ${x(r.lane)} ${mid / 2} ${x(r.lane)} ${mid}`, i)),
    ...r.to.map(i => line(`M${x(r.lane)} ${mid} C${x(r.lane)} ${mid * 1.5} ${x(i)} ${mid * 1.5} ${x(i)} ${HIGH}`, i)),
  ].join('')
  const widest = Math.max(r.lane, ...r.through, ...r.from, ...r.to)
  const left = x(widest) + 14
  let at = left + 8
  // One name leaves room for the subject; all of them are listed when the row is open.
  const chips = r.refs.slice(0, 1).map(ref => {
    const name = `${clip(ref, 18)}${r.refs.length > 1 ? ` +${r.refs.length - 1}` : ''}`
    const width = name.length * 6.6 + 14
    const drawn =
      `<rect x="${at}" y="${mid - 9}" width="${width}" height="18" rx="9" fill="${colour(r.lane)}" fill-opacity="0.2"/>` +
      text(at + width / 2, mid + 4, 11, colour(r.lane), name, 'text-anchor="middle" font-weight="600"')
    at += width + 6

    return drawn
  })
  const who = `${clip(r.author, 12)} · ${r.when.replace(' ago', '')}`
  const source = svg(
    HIGH,
    panel(left, HIGH, selected, 9) +
      lines +
      `<circle cx="${x(r.lane)}" cy="${mid}" r="5" fill="${colour(r.lane)}" stroke="#0f2a1c" stroke-width="2"/>` +
      chips.join('') +
      text(at, mid + 4, 13, BRIGHT, clip(r.subject, (WIDTH - at - 16 - who.length * 6.2) / 7)) +
      text(WIDTH - 12, mid + 4, 11, MUTED, who, 'text-anchor="end"'),
  )

  return { source, alt: `${r.sha.slice(0, 7)} ${r.subject}, ${r.author}, ${r.when}${r.refs.length ? `, on ${r.refs.join(', ')}` : ''}` }
}

export function commitCard(c: FileCommit, selected: boolean) {
  const source = svg(
    48,
    panel(2, 48, selected, 10) +
      text(16, 21, 14, BRIGHT, clip(c.subject, (WIDTH - 120) / 7.8), 'font-weight="600"') +
      text(16, 38, 12, MUTED, `${c.sha.slice(0, 7)} · ${c.author} · ${c.when}`) +
      text(WIDTH - 58, 29, 13, '#8fe0a8', `+${c.added}`, 'text-anchor="end"') +
      text(WIDTH - 16, 29, 13, '#f2726f', `−${c.removed}`, 'text-anchor="end"'),
  )

  return { source, alt: `${c.subject}, ${c.author}, ${c.when}, ${c.added} added, ${c.removed} removed` }
}

/** Lines added above the middle and removed below it, oldest commit on the left. */
export function churn(commits: FileCommit[]) {
  const high = 96
  const most = Math.max(1, ...commits.map(c => Math.max(c.added, c.removed)))
  // A square root keeps one huge commit from flattening every other bar.
  const size = (n: number) => (n ? Math.max(2, Math.sqrt(n / most) * 40) : 0)
  const step = (WIDTH - 24) / Math.max(commits.length, 10)
  const bars = [...commits].reverse().map((c, i) => {
    const at = 12 + i * step
    const wide = Math.max(2, step - 4)

    return `<rect x="${at}" y="${48 - size(c.added)}" width="${wide}" height="${size(c.added)}" rx="2" fill="#8fe0a8"/><rect x="${at}" y="49" width="${wide}" height="${size(c.removed)}" rx="2" fill="#f2726f"/>`
  })
  const source = svg(high, panel(2, high, false) + bars.join(''))

  return { source, alt: `Lines added and removed over ${commits.length} commits` }
}
