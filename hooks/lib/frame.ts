// Tiles sub-panes into one full-width frame and records clickable regions.
// Pure: workspace view model in, Canvas + regions out.

import { blank, blit, put, setInk, type Canvas } from './canvas.ts'
import { strWidth } from './layout.ts'
import { INK } from './palette.ts'

export const Hit = { Body: 0, Node: 1, Close: 2, Tab: 3, Button: 4, Link: 5 } as const
export type HitKind = (typeof Hit)[keyof typeof Hit]
// [x, y, w, h, kind, pane, id]: compact so the Client props stay small
export type Region = [number, number, number, number, HitKind, number, string]

export type PaneView = {
  key: string
  title: string
  summary?: string
  footer?: string
  content?: Canvas
  nodes?: { id: string; x: number; y: number; w: number; h: number }[]
  links?: { id: string; x: number; y: number; w: number; h: number }[] // clicked once, open `id`
  // content that depends on the room the pane gets (wrapped links, side-by-side diffs)
  build?: (w: number, h: number) => { content: Canvas; links?: PaneView['links']; nodes?: PaneView['nodes'] }
  selected?: string
  scrollX: number
  scrollY: number
  prefWidth?: number // preferred outer width
}

export type FrameInput = {
  width: number
  height: number
  header: string
  hint: string
  panes: PaneView[]
  focus: number
  zoom: boolean
  minPane?: number
}

export type FrameOutput = {
  canvas: Canvas
  regions: Region[]
  visible: number[] // pane indexes drawn, left to right
  viewports: Record<number, { w: number; h: number; maxX: number; maxY: number }>
  columns: { pane: number; key: string; x: number; w: number }[] // where each visible pane sits
}

// The frame cut into the header row and one slice per pane, regions moved into each
// slice's own coordinates: one Client each keeps every drawing far under the tree cap.
export type Slice = { key: string; rows: string[]; inks: string[]; regions: Region[]; width: number; height: number }

export function sliceFrame(f: FrameOutput, rows: string[], inks: string[]): { header: Slice; panes: Slice[] } {
  const cells = rows.map(r => Array.from(r))
  const cut = (x: number, w: number, y0: number, y1: number) => ({
    rows: cells.slice(y0, y1).map(r => r.slice(x, x + w).join('')),
    inks: inks.slice(y0, y1).map(r => r.slice(x, x + w)),
  })
  const W = cells[0]?.length ?? 0
  const header: Slice = {
    key: 'ws-hdr', ...cut(0, W, 0, 1), width: W, height: 1,
    regions: f.regions.filter(r => r[1] === 0),
  }
  const panes = f.columns.map(col => ({
    key: `ws-p-${col.key}`,
    ...cut(col.x, col.w, 1, rows.length),
    width: col.w,
    height: rows.length - 1,
    regions: f.regions
      .filter(r => r[1] >= 1 && r[0] >= col.x && r[0] < col.x + col.w)
      .map(r => [r[0] - col.x, r[1] - 1, r[2], r[3], r[4], r[5], r[6]] as Region),
  }))
  return { header, panes }
}

const clip = (s: string, w: number) => {
  if (w <= 0) return ''
  const cs = [...s]
  return cs.length <= w ? s : cs.slice(0, Math.max(0, w - 1)).join('') + '…'
}

// Which panes fit: a contiguous window that holds the focus and as many panes as the
// minimum width allows, leaning right (towards the deepest layer).
export function chooseVisible(widths: number[], focus: number, total: number, zoom: boolean): number[] {
  if (!widths.length) return []
  if (zoom) return [focus]
  let lo = focus, hi = focus, used = widths[focus]!
  for (;;) {
    const canR = hi + 1 < widths.length && used + widths[hi + 1]! <= total
    const canL = lo > 0 && used + widths[lo - 1]! <= total
    if (canR) { hi++; used += widths[hi]!; continue }
    if (canL) { lo--; used += widths[lo]!; continue }
    break
  }
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
}

export function composeFrame(f: FrameInput): FrameOutput {
  const W = Math.max(20, f.width), H = Math.max(8, f.height)
  const c = blank(W, H, INK.TEXT)
  const regions: Region[] = []
  const minPane = f.minPane ?? 34
  const body = H - 1 // row 0 is the header strip

  const mins = f.panes.map(p => Math.min(Math.max(minPane, p.prefWidth ?? minPane), W))
  const visible = chooseVisible(mins.map(m => Math.min(m, minPane)), Math.min(f.focus, f.panes.length - 1), W, f.zoom)

  // ---- header: title, collapsed tabs, hints
  put(c, 0, 0, ' '.repeat(W), INK.MUTED)
  let hx = 1
  put(c, hx, 0, clip(f.header, Math.floor(W / 3)), INK.TITLE)
  hx += strWidth(clip(f.header, Math.floor(W / 3))) + 2
  const hidden = f.panes.map((_, i) => i).filter(i => !visible.includes(i))
  for (const i of hidden) {
    const label = `◂ ${clip(f.panes[i]!.title, 18)} `
    if (hx + strWidth(label) > W - 2) break
    put(c, hx, 0, label, INK.LINK)
    regions.push([hx, 0, strWidth(label) - 1, 1, Hit.Tab, i, f.panes[i]!.key])
    hx += strWidth(label) + 1
  }
  const hint = clip(f.hint, Math.max(0, W - hx - 2))
  put(c, W - 1 - strWidth(hint), 0, hint, INK.MUTED)

  // ---- widths for visible panes: the focused pane gets what it wants first (leaving the
  // others their minimum), then the others share the rest by preference
  const prefs = visible.map(i => Math.max(minPane, Math.min(f.panes[i]!.prefWidth ?? minPane, W)))
  const fv = Math.max(0, visible.indexOf(f.focus))
  const others = visible.length - 1
  const focusW = Math.min(prefs[fv]!, W - others * minPane)
  const restPref = prefs.reduce((a, b, i) => (i === fv ? a : a + b), 0)
  const room = W - focusW
  let widths = prefs.map((p, i) => (i === fv ? focusW : Math.max(minPane, Math.floor((p / Math.max(1, restPref)) * room))))
  // a pane never takes more than it wants; give the surplus back to the focused pane
  widths = widths.map((w, i) => (i === fv ? w : Math.min(w, prefs[i]!)))
  widths[fv] = W - widths.reduce((a, b, i) => (i === fv ? a : a + b), 0)
  if (widths.reduce((a, b) => a + b, 0) > W) widths = visible.map(() => Math.floor(W / visible.length))
  widths[widths.length - 1] = W - widths.slice(0, -1).reduce((a, b) => a + b, 0)

  const viewports: FrameOutput['viewports'] = {}
  const columns: FrameOutput['columns'] = []
  let x0 = 0
  visible.forEach((pi, vi) => {
    const p = f.panes[pi]!
    const pw = widths[vi]!, ph = body
    columns.push({ pane: pi, key: p.key, x: x0, w: pw })
    // content that depends on the pane's room is built first: it may set scroll and footer
    if (p.build) Object.assign(p, p.build(pw - 2, ph - 4))
    const focused = pi === f.focus
    const frameInk = focused ? INK.SEL : INK.FRAME
    const y0 = 1
    regions.push([x0, y0, pw, ph, Hit.Body, pi, p.key])

    // frame
    put(c, x0, y0, '╭' + '─'.repeat(pw - 2) + '╮', frameInk)
    put(c, x0, y0 + ph - 1, '╰' + '─'.repeat(pw - 2) + '╯', frameInk)
    for (let y = y0 + 1; y < y0 + ph - 1; y++) { put(c, x0, y, '│', frameInk); put(c, x0 + pw - 1, y, '│', frameInk) }
    const title = ` ${clip(p.title, pw - 10)} `
    put(c, x0 + 2, y0, title, focused ? INK.TITLE : INK.TEXT)
    put(c, x0 + pw - 5, y0, ' ✕ ', INK.MUTED)
    regions.push([x0 + pw - 5, y0, 3, 1, Hit.Close, pi, p.key])

    // summary row and footer row
    const iw = pw - 4
    if (p.summary) put(c, x0 + 2, y0 + 1, clip(p.summary, iw), INK.DESC)
    if (p.footer) put(c, x0 + 2, y0 + ph - 2, clip(p.footer, iw), INK.MUTED)

    // content viewport
    const vx = x0 + 1, vy = y0 + 2, vw = pw - 2, vh = ph - 4
    const content = p.content ?? blank(1, 1)
    const cw = content.w, ch = content.h
    const maxX = Math.max(0, cw - vw), maxY = Math.max(0, ch - vh)
    viewports[pi] = { w: vw, h: vh, maxX, maxY }
    const sx = Math.min(Math.max(0, p.scrollX), maxX), sy = Math.min(Math.max(0, p.scrollY), maxY)
    const ox = cw < vw ? Math.floor((vw - cw) / 2) : 0 // centre small diagrams
    blit(c, content, vx + ox, vy, sx, sy, Math.min(vw, cw), Math.min(vh, ch))

    // scroll cues on the frame
    if (sx > 0) put(c, x0, vy + Math.floor(vh / 2), '◂', INK.SEL)
    if (sx < maxX) put(c, x0 + pw - 1, vy + Math.floor(vh / 2), '▸', INK.SEL)
    if (sy > 0) put(c, x0 + Math.floor(pw / 2), y0 + 1, '▴', INK.SEL)
    if (sy < maxY) put(c, x0 + Math.floor(pw / 2), y0 + ph - 2, '▾', INK.SEL)

    for (const l of p.links ?? []) {
      const lx = vx + ox + l.x - sx, ly = vy + l.y - sy
      const L = Math.max(lx, vx), T = Math.max(ly, vy)
      const R = Math.min(lx + l.w, vx + vw), B = Math.min(ly + l.h, vy + vh)
      if (R > L && B > T) regions.push([L, T, R - L, B - T, Hit.Link, pi, l.id])
    }

    // nodes: clip to the viewport, register hits, paint the selection
    for (const n of p.nodes ?? []) {
      const nx = vx + ox + n.x - sx, ny = vy + n.y - sy
      const L = Math.max(nx, vx), T = Math.max(ny, vy)
      const R = Math.min(nx + n.w, vx + vw), B = Math.min(ny + n.h, vy + vh)
      if (R <= L || B <= T) continue
      regions.push([L, T, R - L, B - T, Hit.Node, pi, n.id])
      if (n.id === p.selected) {
        for (let x = nx; x < nx + n.w; x++) for (const y of [ny, ny + n.h - 1]) if (x >= L && x < R && y >= T && y < B) setInk(c, x, y, INK.SEL)
        for (let y = ny; y < ny + n.h; y++) for (const x of [nx, nx + n.w - 1]) if (x >= L && x < R && y >= T && y < B) setInk(c, x, y, INK.SEL)
      }
    }
    x0 += pw
  })

  return { canvas: c, regions, visible, viewports, columns }
}

// A drawing over the engine's 100,000-character tree cap is refused, so a slice that
// would come close sheds detail: first the changed-word highlights, then colour runs
// that carry no background. `cost` approximates the serialized tree.
export function fitBudget(sl: Slice, hasBg: boolean[], wordInks: [number, number][], budget = 85000): Slice {
  const cost = (s: Slice) => {
    let n = 0
    s.rows.forEach((row, y) => {
      const inks = s.inks[y]!
      n += row.length + 40
      for (let x = 1; x < inks.length; x++) if (inks[x] !== inks[x - 1] && row[x] !== ' ') n += 48
    })
    return n
  }
  if (cost(sl) <= budget) return sl
  const swap = new Map(wordInks.map(([from, to]) => [String.fromCharCode(48 + from), String.fromCharCode(48 + to)]))
  let out: Slice = { ...sl, inks: sl.inks.map(r => [...r].map(ch => swap.get(ch) ?? ch).join('')) }
  if (cost(out) <= budget) return out
  const plain = String.fromCharCode(48)
  out = { ...out, inks: out.inks.map(r => [...r].map(ch => (hasBg[ch.charCodeAt(0) - 48] ? ch : plain)).join('')) }
  return out
}
