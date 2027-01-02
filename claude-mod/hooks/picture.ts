// Narrow enough that a side pane scales the text down only a little.
export const WIDTH = 520
export const SLIM = 36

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

export const svg = (height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}" font-family="-apple-system, system-ui, sans-serif">${body}</svg>`

/** The dashed card that starts a new worktree, or stands for one being made. */
export function plusCard(text: string): { source: string; alt: string } {
  const source = svg(
    SLIM + 8,
    `<rect x="2" y="2" width="${WIDTH - 4}" height="${SLIM + 4}" rx="12" fill="#1d5233" stroke="#8fe0a8" stroke-width="1.5" stroke-dasharray="6 4"/><text x="26" y="29" fill="#8fe0a8" font-size="20" text-anchor="middle">+</text><text x="48" y="27" fill="#f1fbf4" font-size="14" font-weight="600">${escape(clip(text, 58))}</text>`,
  )

  return { source, alt: text }
}
