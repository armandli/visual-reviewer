// Layer -> Canvas: boxes, routed edges, labels, change highlighting.

import { blank, get, put, setInk, type Canvas } from './canvas.ts'
import { layoutLayer, strWidth, type Layout, type NodeBox } from './layout.ts'
import type { Layer, Node, Status } from './mermaid.ts'
import { arrowGlyph, lineGlyph, PORT_GLYPH, routeEdges, type Route } from './route.ts'
import { INK } from './palette.ts'

export type HitNode = { id: string; x: number; y: number; w: number; h: number; status: Status; target?: string }
export type Diagram = { canvas: Canvas; nodes: HitNode[]; layout: Layout; routes: Route[] }

const STATUS_INK: Record<Status, number> = {
  unchanged: INK.DIM, added: INK.ADD, modified: INK.MOD, removed: INK.DEL, external: INK.EXT,
}
const TAG: Partial<Record<Status, string>> = { added: 'NEW', modified: 'MOD', removed: 'DEL' }

export const isChanged = (s: Status) => s === 'added' || s === 'modified' || s === 'removed'

type BorderSet = { tl: string; tr: string; bl: string; br: string; h: string; v: string }
const ROUND: BorderSet = { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' }
const DASH: BorderSet = { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '┄', v: '┆' }

function drawBox(c: Canvas, b: NodeBox, n: Node) {
  const ink = STATUS_INK[n.status]
  const set = n.status === 'removed' || n.status === 'external' ? DASH : ROUND
  const { x, y, w, h } = b
  put(c, x, y, set.tl + set.h.repeat(w - 2) + set.tr, ink)
  put(c, x, y + h - 1, set.bl + set.h.repeat(w - 2) + set.br, ink)
  for (let yy = y + 1; yy < y + h - 1; yy++) {
    put(c, x, yy, set.v, ink)
    put(c, x + 1, yy, ' '.repeat(w - 2), INK.TEXT)
    put(c, x + w - 1, yy, set.v, ink)
  }
  const tag = TAG[n.status]
  if (tag && w >= tag.length + 4) put(c, x + w - 2 - tag.length, y, tag, ink)
  if (n.target) {
    const mark = n.target.startsWith('diff:') ? '±' : '▸'
    put(c, x + w - 3, y + h - 1, mark, isChanged(n.status) ? ink : INK.DIM)
  }
  const labelInk = isChanged(n.status) ? INK.BOLD : n.status === 'external' ? INK.EXT : INK.TEXT
  const inner = w - 4
  b.lines.forEach((line, i) => {
    const pad = Math.floor((inner - strWidth(line)) / 2)
    put(c, x + 2 + pad, y + 1 + i, line, labelInk)
  })
  b.descLines.forEach((line, i) => {
    put(c, x + 2, y + 1 + b.lines.length + i, line, INK.DESC)
  })
}

export function renderDiagram(layer: Layer, opts: { maxCross?: number } = {}): Diagram {
  const layout = layoutLayer(layer, { maxCross: opts.maxCross })
  const { grid, routes } = routeEdges(layout, layer.edges.filter(e => e.style !== 'invisible'))
  const c = blank(layout.width, layout.height, INK.DIM)
  const byId = new Map(layer.nodes.map(n => [n.id, n]))

  // edges: colour by what they connect
  const edgeInk = (r: Route) => {
    const a = byId.get(r.edge.from)!.status, b = byId.get(r.edge.to)!.status
    if (a === 'removed' || b === 'removed') return INK.DEL
    if (a === 'added' || b === 'added') return INK.ADD
    if (isChanged(a) && isChanged(b)) return INK.MOD
    return INK.DIM
  }
  for (let i = 0; i < grid.mask.length; i++) {
    if (!grid.mask[i] && !grid.arrow[i]) continue
    const x = i % grid.w, y = (i - x) / grid.w
    const glyph = grid.arrow[i] ? arrowGlyph(grid.arrow[i]!) : lineGlyph(grid.mask[i]!, grid.style[i] ?? 'solid')
    const r = routes.find(rt => rt.index === grid.edgeInk[i])
    put(c, x, y, glyph, r ? edgeInk(r) : INK.DIM)
  }

  for (const b of layout.boxes) drawBox(c, b, byId.get(b.id)!)

  // source ports: a junction on the border shows where an edge leaves
  for (const r of routes) {
    const [px, py, side] = r.srcPort
    const cur = get(c, px, py)
    if ('─┄│┆'.includes(cur)) put(c, px, py, PORT_GLYPH[side])
  }

  // edge labels
  const taken = (x: number, y: number) => grid.blocked[y * grid.w + x] || grid.mask[y * grid.w + x] || get(c, x, y) !== ' '
  for (const r of routes) {
    if (!r.edge.label) continue
    placeLabel(c, r, r.edge.label, taken, (x, y) => grid.owners[y * grid.w + x]!.length <= 1)
  }

  const nodes: HitNode[] = layout.boxes.map(b => {
    const n = byId.get(b.id)!
    const h: HitNode = { id: b.id, x: b.x, y: b.y, w: b.w, h: b.h, status: n.status }
    if (n.target) h.target = n.target
    return h
  })
  return { canvas: c, nodes, layout, routes }
}

function placeLabel(
  c: Canvas, r: Route, label: string, taken: (x: number, y: number) => boolean, own: (x: number, y: number) => boolean,
) {
  const text = strWidth(label) > 18 ? [...label].slice(0, 17).join('') + '…' : label
  const L = strWidth(text)
  const cells = r.cells
  const free = (x: number, y: number, len: number) => {
    if (y < 0 || y >= c.h || x < 0 || x + len > c.w) return false
    for (let i = 0; i < len; i++) if (taken(x + i, y)) return false
    return true
  }
  // candidate anchors: middle of the route first, then outwards
  const mid = Math.floor(cells.length / 2)
  // prefer cells only this edge runs through, so a label never sits on a shared trunk
  const byMid = cells.map((_, i) => i).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))
  const order = [...byMid.filter(i => own(cells[i]![0], cells[i]![1])), ...byMid.filter(i => !own(cells[i]![0], cells[i]![1]))]
  for (const i of order) {
    const [x, y] = cells[i]!
    const prev = cells[i - 1], next = cells[i + 1]
    const vertical = (prev && prev[0] === x) || (next && next[0] === x)
    const tries: [number, number][] = vertical
      ? [[x + 2, y], [x - 1 - L, y]]
      : [[x - Math.floor(L / 2), y - 1], [x - Math.floor(L / 2), y + 1]]
    for (const [tx, ty] of tries) {
      if (free(tx - 1, ty, L + 2)) { put(c, tx, ty, text, INK.LABEL); return }
    }
  }
}

export { setInk }
