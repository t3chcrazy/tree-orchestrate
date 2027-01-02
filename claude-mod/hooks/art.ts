// One little tree per worktree. The shape carries the state, and the words under it say the same.
// Used by the Claude mod and, through the extension host, by the VS Code panel.

export const TILE = { width: 112, height: 132 }

/** The colour a worktree wears on every surface, picked by `identity` in the core. */
export const COLOURS = ['#4ec07a', '#4aa8e8', '#e8a33d', '#b180e8', '#e86a66', '#d9bd3a', '#42c2b8', '#e77fb3']

export type Plant = {
  name: string
  note: string
  colour: number
  ahead: number
  changes: number
  ready: boolean
  warn: boolean
  locked: boolean
  missing: boolean
  live: boolean
  here: boolean
}

const xml = (text: string) => text.replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!)
const short = (text: string, most: number) => {
  const chars = [...text]
  return chars.length > most ? `${chars.slice(0, most - 1).join('')}…` : text
}
const dot = (x: number, y: number, r: number, fill: string) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`

function plant(p: Plant): string {
  const trunk = '#a9784f'
  if (p.missing) {
    return `<path d="M44 82V66q12-6 24 0v16z" fill="${trunk}"/><ellipse cx="56" cy="66" rx="12" ry="4" fill="#d3a77c"/>`
  }
  const [dark, light] = p.ready ? ['#c8702c', '#e8a33d'] : p.warn ? ['#67805f', '#8aa37f'] : ['#2f9a5c', '#4ec07a']
  const size = Math.min(p.ahead, 5)
  if (!size && !p.changes && !p.ready) {
    return `<path d="M56 82V58" stroke="${trunk}" stroke-width="3" fill="none"/>`
      + `<path d="M56 64q-16 2-18-12 15-2 18 12z" fill="${light}"/><path d="M56 60q15 0 19-14-16-1-19 14z" fill="${dark}"/>`
  }
  const r = 14 + size * 1.8
  const y = 54 - size * 1.5
  const droop = p.warn ? 5 : 0
  let out = `<path d="M52 82l2-${78 - y}h4l2 ${78 - y}z" fill="${trunk}"/>`
    + dot(56 - r * 0.6, y + 4 + droop, r * 0.72, dark) + dot(56 + r * 0.6, y + 4 + droop, r * 0.72, dark)
    + dot(56, y - r * 0.35, r * 0.85, light) + dot(56, y + 6, r * 0.7, light)
  // Uncommitted work shows as amber buds, one for each file up to six.
  const buds = [[-8, -10], [9, -4], [-2, 5], [12, 9], [-13, 6], [2, -17]]
  for (const [dx, dy] of buds.slice(0, p.changes)) out += dot(56 + dx!, y + dy!, 3.2, '#ffd166')
  if (p.ready) out += `<path d="M30 70q6-2 7 4-6 2-7-4zM80 62q5 0 4 6-5 0-4-6zM72 78q6-2 6 3-5 2-6-3z" fill="${light}"/>`
  return out
}

export function tree(p: Plant): string {
  const colour = COLOURS[p.colour % COLOURS.length]
  const { width, height } = TILE
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif" text-anchor="middle">`
    + `<rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="12" fill="#1c2621" stroke="${p.here ? colour : '#314038'}" stroke-width="${p.here ? 2.5 : 1}"/>`
    + plant(p)
    + `<rect x="22" y="82" width="68" height="5" rx="2.5" fill="${colour}"/>`
    + (p.locked ? '<path d="M24 82V70m8 12V70m48 12V70m8 12V70M22 75h14m40 0h14" stroke="#cbb89a" stroke-width="2.5" fill="none"/>' : '')
    + (p.warn ? `${dot(94, 18, 9, '#e8a33d')}<text x="94" y="22.5" font-size="12" font-weight="700" fill="#1c2621">!</text>` : '')
    + (p.live ? `${dot(17, 18, 8, '#1f5f3c')}${dot(17, 18, 4, '#7dffb0')}` : '')
    + `<text x="56" y="106" font-size="12" font-weight="600" fill="#f1f5f2">${xml(short(p.name, 15))}</text>`
    + `<text x="56" y="121" font-size="10" fill="${p.warn || p.ready ? '#f0b95a' : '#9db0a4'}">${xml(short(p.note, 19))}</text>`
    + '</svg>'
}

const DEPS_NOTE: Record<string, string> = { missing: 'not linked', 'needs-install': 'run install', 'shared-outdated': 'lockfile differs' }

/** Which colour a worktree wears. Stable across tools and restarts. */
export function identity(w: { branch?: string; path: string }): number {
  let hash = 0
  for (const char of w.branch ?? w.path) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash % COLOURS.length
}

type Listed = {
  path: string
  head: string
  branch?: string
  isMain: boolean
  prunable: boolean
  locked?: boolean
  changes: number
  ahead: number
  deps: string
  stack?: { needsRestack: boolean }
  port?: number
  live?: boolean
}

/** The tree for one worktree as `wtm list` describes it. `ready`: its work is merged. */
export function drawing(w: Listed, ready: boolean, here: boolean): { source: string; alt: string } {
  const name = w.branch ?? `detached ${w.head.slice(0, 7)}`
  // Work that is already merged needs no linking, only a decision.
  const trouble = ready ? undefined : (DEPS_NOTE[w.deps] ?? (w.stack?.needsRestack ? 'needs restack' : undefined))
  const note = w.prunable ? 'folder missing'
    : trouble ?? (ready ? 'ready to clean' : w.changes ? `${w.changes} changed` : w.live ? `:${w.port} is up`
      : w.isMain ? 'root' : w.ahead ? `${w.ahead} commit${w.ahead === 1 ? '' : 's'}` : 'no commits yet')
  const source = tree({
    name, note, colour: identity(w), ahead: w.isMain ? 5 : w.ahead, changes: w.changes,
    ready, warn: !!trouble, locked: !!w.locked, missing: w.prunable, live: !!w.live, here,
  })
  return { source, alt: `${name}: ${note}` }
}
