import type { Node } from './tree'
import { facts, status } from './tree'

// Narrow enough that a side pane scales the text down only a little.
export const WIDTH = 520
export const HEIGHT = 64
export const SLIM = 36

const INK: Record<string, string> = {
  success: '#8fe0a8',
  suggestion: '#7cc4f4',
  warning: '#f4b860',
  error: '#f2726f',
}
const ROOT = '#f4d35e'
const MUTED = '#9dbba8'
const SHORT: Record<string, string> = {
  'Shares root dependencies': 'Shared',
  'Dependencies not linked': 'Not linked',
  'Lockfile differs from root': 'Lockfile differs',
}

export const escape = (s: string) =>
  s.replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`).replace(/[\u0000-\u001f]/g, '')
/** Rough drawn width of one character, in average characters: the app's font cannot be measured here. */
const span = (c: string) => (/[WMm@%]/.test(c) ? 1.6 : /[ilIj.,:;|!'()\/ ·-]/.test(c) ? 0.6 : /[A-Z]/.test(c) ? 1.25 : 1)
const spans = (s: string) => [...s].reduce((sum, c) => sum + span(c), 0)

/** `s` cut to fit `max` average characters. */
export function clip(s: string, max: number): string {
  if (spans(s) <= max) return s
  let out = ''
  for (const c of s) {
    if (spans(out + c) > max - 1) break
    out += c
  }

  return `${out}…`
}

/** Whole facts only, as many as fit: a value cut in half reads as a different value. */
function fit(parts: string[], max: number): string {
  let out = ''
  for (const part of parts) {
    const next = out ? `${out} · ${part}` : part
    if (spans(next) > max) break
    out = next
  }

  return out
}

export const svg = (height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}" font-family="-apple-system, system-ui, sans-serif">${body}</svg>`

/**
 * One branch as a card. Each card stands alone: its fork hook starts and ends
 * inside it, so the space the app puts between cards cuts nothing.
 */
export function card(n: Node, selected: boolean): { source: string; alt: string; height: number } {
  const t = n.tree
  const depth = Math.min(n.depth, 5)
  const left = 2 + depth * 30
  const under = n.parent === undefined ? '' : ` on ${n.parent}`
  const height = t ? HEIGHT : SLIM
  const mid = height / 2
  const hook = depth
    ? `<path d="M${left - 17} 6 V${mid - 10} Q${left - 17} ${mid} ${left - 7} ${mid}" fill="none" stroke="#5fae7c" stroke-width="2.5" stroke-linecap="round"/><circle cx="${left - 17}" cy="6" r="3" fill="#5fae7c"/>`
    : ''

  // A branch with no worktree has nothing to press, so it takes little room.
  if (!t) {
    const source = svg(
      height,
      `${hook}<rect x="${left}" y="2" width="${WIDTH - left - 2}" height="${height - 4}" rx="10" fill="#133a26" fill-opacity="0.45" stroke="#5fae7c" stroke-opacity="0.35" stroke-dasharray="5 4"/><circle cx="${left + 24}" cy="${mid}" r="5" fill="none" stroke="${MUTED}" stroke-width="2"/><text x="${left + 46}" y="${mid + 4}" fill="${MUTED}" font-size="13">${escape(clip(n.id, 36))}  ·  not checked out</text>`,
    )

    return { source, height, alt: `${n.id}${under}: not checked out` }
  }

  const state = status(t)
  const label = SHORT[state.label] ?? state.label
  const ink = t.isMain ? ROOT : (INK[state.color ?? ''] ?? MUTED)
  // Only trouble gets a chip, so it stands out from the healthy rows.
  const alarm = state.color === 'warning' || state.color === 'error'
  const chip = label.length * 6.9 + (alarm ? 22 : 0)
  const text = left + 46
  const room = WIDTH - 46 - chip - text
  const restack = t.stack?.needsRestack === true
  const detail = t.prunable ? 'folder deleted' : facts(t, n.parent && clip(n.parent, 18))
  const shown = fit(detail.split(' · '), room / 6.8 - (restack ? 17 : 0))
  const soft = selected ? '#cfe6d6' : MUTED

  // Cards can share one document: an id must mean one gradient.
  const fill = selected ? 'on' : 'off'
  const source = svg(
    height,
    [
      `<defs><linearGradient id="${fill}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${selected ? '#24643e' : '#1d5233'}"/><stop offset="1" stop-color="${selected ? '#1a4a30' : '#133a26'}"/></linearGradient></defs>`,
      hook,
      `<rect x="${left}" y="2" width="${WIDTH - left - 2}" height="${height - 4}" rx="14" fill="url(#${fill})" stroke="${selected ? '#8fe0a8' : '#5fae7c'}" stroke-opacity="${selected ? 1 : 0.35}" stroke-width="${selected ? 2 : 1}"/>`,
      `<circle cx="${left + 24}" cy="${mid}" r="12" fill="${ink}" fill-opacity="0.2"/>`,
      `<circle cx="${left + 24}" cy="${mid}" r="6" fill="${ink}"/>`,
      `<text x="${text}" y="${mid - 4}" fill="#f1fbf4" font-size="15" font-weight="600">${escape(clip(n.id, Math.max(8, room / 8.6)))}</text>`,
      `<text x="${text}" y="${mid + 16}" fill="${soft}" font-size="13">${escape(shown)}${restack ? `<tspan fill="#f4b860">${shown ? '  ·  ' : ''}needs restack</tspan>` : ''}</text>`,
      alarm
        ? `<rect x="${WIDTH - 34 - chip}" y="${mid - 12}" width="${chip}" height="24" rx="12" fill="${ink}" fill-opacity="0.18"/><text x="${WIDTH - 34 - chip / 2}" y="${mid + 4}" fill="${ink}" font-size="12" font-weight="600" text-anchor="middle">${label}</text>`
        : `<text x="${WIDTH - 34}" y="${mid + 4}" fill="${soft}" font-size="12" text-anchor="end">${label}</text>`,
      `<text x="${WIDTH - 18}" y="${mid + 5}" fill="${soft}" font-size="14" text-anchor="middle">${selected ? '▾' : '▸'}</text>`,
    ].join(''),
  )

  return { source, height, alt: `${n.id}${under}: ${state.label}, ${detail}${restack ? ', needs restack' : ''}` }
}

/** The dashed card that starts a new worktree, or stands for one being made. */
export function plusCard(text: string): { source: string; alt: string } {
  const source = svg(
    SLIM + 8,
    `<rect x="2" y="2" width="${WIDTH - 4}" height="${SLIM + 4}" rx="12" fill="#1d5233" stroke="#8fe0a8" stroke-width="1.5" stroke-dasharray="6 4"/><text x="26" y="29" fill="#8fe0a8" font-size="20" text-anchor="middle">+</text><text x="48" y="27" fill="#f1fbf4" font-size="14" font-weight="600">${escape(clip(text, 58))}</text>`,
  )

  return { source, alt: text }
}
