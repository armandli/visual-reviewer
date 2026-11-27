// Unified diff -> row model -> unified or side-by-side Canvas.
// Removed and added lines that replace each other are paired, so both views can light
// the words that changed inside a line.

import { blank, put, setInk, type Canvas } from './canvas.ts'
import { INK } from './palette.ts'

export type RowKind = 'hunk' | 'ctx' | 'del' | 'add' | 'note'
export type DRow = {
  k: RowKind
  text: string // without the leading +/-/space
  old?: number // old-side line number (ctx, del)
  new?: number // new-side line number (ctx, add)
  at?: number // for a del: the new-side line it sits before
  pair?: number // index of the row this one replaces / is replaced by
}
export type DiffModel = { rows: DRow[]; hunks: number[]; added: number; removed: number }
export type Rendered = { canvas: Canvas; rowOf: number[]; hunkRows: number[] }

const clean = (s: string) =>
  s.replace(/\t/g, '    ').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\r$/, '')

const META = /^(diff --git|index |--- |\+\+\+ |old mode|new mode|similarity index|dissimilarity index)/
const NOTE = /^(new file mode|deleted file mode|rename from|rename to|copy from|copy to|Binary files)/

export function parseDiff(text: string): DiffModel {
  const rows: DRow[] = []
  const hunks: number[] = []
  let added = 0, removed = 0, oldNo = 0, newNo = 0, inHunk = false
  for (const raw of text.split('\n')) {
    const line = clean(raw)
    if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
      if (m) { oldNo = Number(m[1]); newNo = Number(m[2]) }
      hunks.push(rows.length)
      rows.push({ k: 'hunk', text: line })
      inHunk = true
      continue
    }
    if (!inHunk || line.startsWith('diff --git')) {
      if (line.startsWith('diff --git')) inHunk = false
      if (NOTE.test(line)) rows.push({ k: 'note', text: line })
      continue
    }
    if (META.test(line)) continue
    const c = line[0], body = line.slice(1)
    if (c === '+') { added++; rows.push({ k: 'add', text: body, new: newNo++ }) }
    else if (c === '-') { removed++; rows.push({ k: 'del', text: body, old: oldNo++, at: newNo }) }
    else if (c === '\\') rows.push({ k: 'note', text: line })
    else if (c === ' ' || line === '') rows.push({ k: 'ctx', text: body, old: oldNo++, new: newNo++ })
  }
  // pair runs of removed lines with the added lines right after them
  for (let i = 0; i < rows.length; ) {
    if (rows[i]!.k !== 'del') { i++; continue }
    const d0 = i
    while (i < rows.length && rows[i]!.k === 'del') i++
    const a0 = i
    while (i < rows.length && rows[i]!.k === 'add') i++
    const n = Math.min(a0 - d0, i - a0)
    for (let j = 0; j < n; j++) { rows[d0 + j]!.pair = a0 + j; rows[a0 + j]!.pair = d0 + j }
  }
  return { rows, hunks, added, removed }
}

// The changed middle of two paired lines, as code-point offsets, or null when the
// lines differ so much that lighting words would light nearly everything.
export function wordSpan(a: string, b: string): { start: number; endA: number; endB: number } | null {
  const A = [...a], B = [...b]
  let p = 0
  while (p < A.length && p < B.length && A[p] === B[p]) p++
  let s = 0
  while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++
  const midA = A.length - p - s, midB = B.length - p - s
  if (midA + midB === 0) return null
  if (midA + midB > 0.7 * (A.length + B.length)) return null
  return { start: p, endA: p + midA, endB: p + midB }
}

const num = (n: number | undefined, w = 5) => (n === undefined ? ' '.repeat(w) : String(n).padStart(w))
const clipTo = (s: string, w: number) => {
  const cs = [...s]
  return cs.length <= w ? s : cs.slice(0, Math.max(0, w - 1)).join('') + '…'
}

function lightWords(c: Canvas, x: number, y: number, row: DRow, model: DiffModel, width: number) {
  if (row.pair === undefined) return
  const other = model.rows[row.pair]!
  const del = row.k === 'del'
  const span = del ? wordSpan(row.text, other.text) : wordSpan(other.text, row.text)
  if (!span) return
  const end = del ? span.endA : span.endB
  for (let i = span.start; i < end && i < width; i++) setInk(c, x + i, y, del ? INK.DEL_WORD : INK.ADD_WORD)
}

// One column of text per row: `old new │ ±text`.
export function renderUnified(model: DiffModel, maxLine = 240): Rendered {
  const G = 14
  const bodyW = Math.min(maxLine, Math.max(20, ...model.rows.map(r => [...r.text].length + 1)))
  const c = blank(G + bodyW + 1, Math.max(1, model.rows.length), INK.TEXT)
  const hunkRows: number[] = []
  model.rows.forEach((r, y) => {
    if (r.k === 'hunk') {
      hunkRows.push(y)
      put(c, 0, y, '      ⋯      ', INK.MUTED)
      put(c, G - 1, y, '│', INK.FRAME)
      put(c, G, y, clipTo(r.text, bodyW), INK.HUNK)
      return
    }
    if (r.k === 'note') { put(c, G, y, clipTo(r.text, bodyW), INK.MUTED); put(c, G - 1, y, '│', INK.FRAME); return }
    const ink = r.k === 'add' ? INK.ADD_LINE : r.k === 'del' ? INK.DEL_LINE : INK.TEXT
    const gutterInk = r.k === 'add' ? INK.ADD : r.k === 'del' ? INK.DEL : INK.MUTED
    put(c, 0, y, `${num(r.old)} ${num(r.new)} `, gutterInk)
    put(c, G - 1, y, '│', INK.FRAME)
    const mark = r.k === 'add' ? '+' : r.k === 'del' ? '-' : ' '
    const body = clipTo(mark + r.text, bodyW)
    put(c, G, y, r.k === 'ctx' ? body : body.padEnd(bodyW + 1), ink)
    if (r.k !== 'ctx') lightWords(c, G + 1, y, r, model, bodyW - 1)
  })
  return { canvas: c, rowOf: model.rows.map((_, i) => i), hunkRows }
}

// Old on the left, new on the right, replaced lines side by side; fits `width` exactly.
export function renderSplit(model: DiffModel, width: number): Rendered {
  const W = Math.max(40, width)
  const half = Math.floor((W - 1) / 2)
  const G = 6 // "12345 "
  const textW = half - G - 1
  type Line = { left?: DRow; right?: DRow; full?: DRow; li?: number; ri?: number; fi?: number }
  const lines: Line[] = []
  const rows = model.rows
  for (let i = 0; i < rows.length; ) {
    const r = rows[i]!
    if (r.k === 'hunk' || r.k === 'note') { lines.push({ full: r, fi: i }); i++; continue }
    if (r.k === 'ctx') { lines.push({ left: r, right: r, li: i, ri: i }); i++; continue }
    // a run of dels then adds (either may be empty)
    const d0 = i
    while (i < rows.length && rows[i]!.k === 'del') i++
    const a0 = i
    while (i < rows.length && rows[i]!.k === 'add') i++
    const nd = a0 - d0, na = i - a0
    for (let j = 0; j < Math.max(nd, na); j++) {
      const l: Line = {}
      if (j < nd) { l.left = rows[d0 + j]; l.li = d0 + j }
      if (j < na) { l.right = rows[a0 + j]; l.ri = a0 + j }
      lines.push(l)
    }
  }
  const c = blank(W, Math.max(1, lines.length), INK.TEXT)
  const rowOf = new Array<number>(rows.length).fill(0)
  const hunkRows: number[] = []
  const side = (x: number, y: number, r: DRow | undefined, which: 'old' | 'new') => {
    if (!r) { put(c, x, y, '╱'.repeat(half), INK.FRAME); return }
    const changed = r.k !== 'ctx'
    const ink = r.k === 'add' ? INK.ADD_LINE : r.k === 'del' ? INK.DEL_LINE : INK.TEXT
    const gutterInk = r.k === 'add' ? INK.ADD : r.k === 'del' ? INK.DEL : INK.MUTED
    put(c, x, y, num(which === 'old' ? r.old : r.new) + ' ', gutterInk)
    const body = clipTo(r.text, textW)
    put(c, x + G, y, changed ? body.padEnd(textW + 1) : body, ink)
    if (changed) lightWords(c, x + G, y, r, model, textW)
  }
  lines.forEach((l, y) => {
    if (l.full) {
      rowOf[l.fi!] = y
      if (l.full.k === 'hunk') hunkRows.push(y)
      put(c, 0, y, clipTo(l.full.text, W), l.full.k === 'hunk' ? INK.HUNK : INK.MUTED)
      return
    }
    side(0, y, l.left, 'old')
    put(c, half, y, '│', INK.FRAME)
    side(half + 1, y, l.right, 'new')
    if (l.li !== undefined) rowOf[l.li] = y
    if (l.ri !== undefined) rowOf[l.ri] = y
  })
  return { canvas: c, rowOf, hunkRows }
}

// The model row showing new-side line `line`, or the nearest row after it.
export function rowForNewLine(model: DiffModel, line: number): number | undefined {
  let best: number | undefined
  model.rows.forEach((r, i) => {
    const at = r.k === 'del' ? r.at : r.new
    if (at === undefined) return
    if (at >= line && (best === undefined || at < (model.rows[best]!.k === 'del' ? model.rows[best]!.at! : model.rows[best]!.new!))) best = i
  })
  return best
}
