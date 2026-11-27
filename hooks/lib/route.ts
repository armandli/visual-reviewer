// Orthogonal edge routing on the character grid: A* with turn, crossing and overlap costs.
// Edges that share a source (fan-out) or a target (fan-in) may share cells, which draws
// as a tree of junctions; unrelated edges avoid running on top of each other.

import type { Edge, EdgeStyle } from './mermaid.ts'
import type { Layout, NodeBox } from './layout.ts'

export type Side = 'N' | 'E' | 'S' | 'W'
export const BIT: Record<Side, number> = { N: 1, E: 2, S: 4, W: 8 }
const STEP: Record<Side, [number, number]> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] }
const OPP: Record<Side, Side> = { N: 'S', S: 'N', E: 'W', W: 'E' }
const SIDES: Side[] = ['N', 'E', 'S', 'W']

export type Route = {
  edge: Edge
  index: number
  cells: [number, number][] // from the cell outside the source port to the cell outside the target port
  srcPort: [number, number, Side] // border cell on the source box and the side it is on
  inward: Side // direction of travel into the target
  ok: boolean
}

export type LineGrid = {
  w: number
  h: number
  mask: number[] // N/E/S/W connection bits
  style: (EdgeStyle | undefined)[] // strongest style through the cell
  arrow: (Side | undefined)[] // arrowhead pointing this way
  owners: { src: string; dst: string; axis: 'h' | 'v' }[][]
  blocked: boolean[] // node boxes
  edgeInk: number[] // index into routes of the edge that coloured the cell last
}

const rankOrder: EdgeStyle[] = ['invisible', 'dotted', 'solid', 'thick']

function sidesFor(dir: 'TB' | 'LR', a: NodeBox, b: NodeBox): [Side, Side] {
  if (dir === 'TB') {
    if (b.rank > a.rank) return ['S', 'N']
    if (b.rank < a.rank) return ['N', 'S']
    return b.x >= a.x ? ['E', 'W'] : ['W', 'E']
  }
  if (b.rank > a.rank) return ['E', 'W']
  if (b.rank < a.rank) return ['W', 'E']
  return b.y >= a.y ? ['S', 'N'] : ['N', 'S']
}

// The border cell for the k-th of n ports on a side.
function portCell(b: NodeBox, side: Side, k: number, n: number): [number, number] {
  if (side === 'N' || side === 'S') {
    const inner = b.w - 2
    const off = 1 + Math.floor(((k + 1) * inner) / (n + 1))
    return [b.x + Math.min(b.w - 2, Math.max(1, off)), side === 'N' ? b.y : b.y + b.h - 1]
  }
  const inner = b.h - 2
  const off = 1 + Math.floor(((k + 1) * inner) / (n + 1)) - (inner >= 1 ? 0 : 0)
  return [side === 'W' ? b.x : b.x + b.w - 1, b.y + Math.min(b.h - 2, Math.max(1, off))]
}

class Heap {
  private a: [number, number][] = []
  get size() { return this.a.length }
  push(p: number, v: number) {
    const a = this.a
    a.push([p, v])
    let i = a.length - 1
    while (i > 0) { const j = (i - 1) >> 1; if (a[j]![0] <= a[i]![0]) break; [a[i], a[j]] = [a[j]!, a[i]!]; i = j }
  }
  pop(): number {
    const a = this.a
    const top = a[0]!
    const last = a.pop()!
    if (a.length) {
      a[0] = last
      let i = 0
      for (;;) {
        const l = 2 * i + 1, r = l + 1
        let m = i
        if (l < a.length && a[l]![0] < a[m]![0]) m = l
        if (r < a.length && a[r]![0] < a[m]![0]) m = r
        if (m === i) break;
        [a[i], a[m]] = [a[m]!, a[i]!]
        i = m
      }
    }
    return top[1]
  }
}

export function routeEdges(layout: Layout, edges: Edge[]): { grid: LineGrid; routes: Route[] } {
  const W = layout.width, H = layout.height
  const grid: LineGrid = {
    w: W, h: H,
    mask: new Array(W * H).fill(0),
    style: new Array(W * H).fill(undefined),
    arrow: new Array(W * H).fill(undefined),
    owners: Array.from({ length: W * H }, () => []),
    blocked: new Array(W * H).fill(false),
    edgeInk: new Array(W * H).fill(-1),
  }
  const halo = new Array<number>(W * H).fill(0)
  for (const b of layout.boxes) {
    for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) if (x >= 0 && y >= 0 && x < W && y < H) grid.blocked[y * W + x] = true
    for (let y = b.y - 1; y <= b.y + b.h; y++) for (let x = b.x - 1; x <= b.x + b.w; x++) if (x >= 0 && y >= 0 && x < W && y < H) halo[y * W + x] = 1
  }

  // ---- assign ports
  type Plan = { e: Edge; i: number; a: NodeBox; b: NodeBox; sa: Side; sb: Side }
  const plans: Plan[] = []
  edges.forEach((e, i) => {
    const a = layout.byId.get(e.from), b = layout.byId.get(e.to)
    if (!a || !b || a === b) return
    const [sa, sb] = sidesFor(layout.dir, a, b)
    plans.push({ e, i, a, b, sa, sb })
  })
  // a labelled edge keeps its own source port, so its label never sits on a shared trunk
  const outKey = (p: Plan) => `${p.a.id}|${p.sa}|out${p.e.label ? '#' + p.i : ''}`
  const inKey = (p: Plan) => `${p.b.id}|${p.sb}|in`
  const portUsers = new Map<string, { p: Plan; end: 'a' | 'b' }[]>()
  for (const p of plans) {
    // fan-out edges share one source port; fan-in edges share one target port
    const ka = outKey(p), kb = inKey(p)
    ;(portUsers.get(ka) ?? portUsers.set(ka, []).get(ka)!).push({ p, end: 'a' })
    ;(portUsers.get(kb) ?? portUsers.set(kb, []).get(kb)!).push({ p, end: 'b' })
  }
  // group by box side: outgoing share a slot, incoming share a slot, both spread across the side
  const sideSlots = new Map<string, string[]>()
  for (const k of portUsers.keys()) {
    const [id, side] = k.split('|')
    const sk = `${id}|${side}`
    ;(sideSlots.get(sk) ?? sideSlots.set(sk, []).get(sk)!).push(k)
  }
  const portAt = new Map<string, [number, number]>()
  for (const [sk, keys] of sideSlots) {
    const [id, side] = sk.split('|') as [string, Side]
    const box = layout.byId.get(id)!
    // order slots by where their far ends are, along the side
    const far = (k: string) => {
      const users = portUsers.get(k)!
      const xs = users.map(u => (u.end === 'a' ? u.p.b : u.p.a)).map(o => (side === 'N' || side === 'S' ? o.x + o.w / 2 : o.y + o.h / 2))
      return xs.reduce((s, v) => s + v, 0) / xs.length
    }
    keys.sort((p, q) => far(p) - far(q))
    keys.forEach((k, idx) => portAt.set(k, portCell(box, side, idx, keys.length)))
  }

  // straighten: where one end is the only slot on its side (and has one user), move it in
  // line with the other end, so a lone edge is one straight segment instead of a kink
  const slotsOnSide = (id: string, side: Side) => sideSlots.get(`${id}|${side}`)?.length ?? 0
  const vertical = (s: Side) => s === 'N' || s === 'S'
  for (let pass = 0; pass < 2; pass++) for (const p of plans) {
    if (vertical(p.sa) !== vertical(p.sb)) continue
    const ka = outKey(p), kb = inKey(p)
    const A = portAt.get(ka)!, B = portAt.get(kb)!
    const axis = vertical(p.sa) ? 0 : 1
    const range = (b: NodeBox): [number, number] => (axis === 0 ? [b.x + 1, b.x + b.w - 2] : [b.y + 1, b.y + b.h - 2])
    const fits = (v: number, [lo, hi]: [number, number]) => v >= lo && v <= hi
    const canMove = (k: string, id: string, side: Side) => slotsOnSide(id, side) === 1 && portUsers.get(k)!.length === 1
    if (A[axis] === B[axis]) continue
    if (canMove(kb, p.b.id, p.sb) && fits(A[axis]!, range(p.b))) B[axis] = A[axis]!
    else if (canMove(ka, p.a.id, p.sa) && fits(B[axis]!, range(p.a))) A[axis] = B[axis]!
    else if (pass === 1 && canMove(ka, p.a.id, p.sa) && canMove(kb, p.b.id, p.sb)) {
      const [alo, ahi] = range(p.a), [blo, bhi] = range(p.b)
      const lo = Math.max(alo, blo), hi = Math.min(ahi, bhi)
      if (lo <= hi) A[axis] = B[axis] = Math.floor((lo + hi) / 2)
    }
  }

  const routes: Route[] = []
  // shorter edges first: they have the fewest good options
  const dist = (p: Plan) => Math.abs(p.a.x - p.b.x) + Math.abs(p.a.y - p.b.y)
  for (const p of [...plans].sort((x, y) => dist(x) - dist(y))) {
    const sp = portAt.get(outKey(p))!
    const tp = portAt.get(inKey(p))!
    const [dx, dy] = STEP[p.sa]
    const start: [number, number] = [sp[0] + dx, sp[1] + dy]
    const [ex, ey] = STEP[p.sb]
    const end: [number, number] = [tp[0] + ex, tp[1] + ey]
    const inward = OPP[p.sb]
    const cells = astar(grid, halo, start, p.sa, end, inward, p.a.id, p.b.id, Boolean(p.e.label))
    const ok = cells !== null
    const path = cells ?? straightFallback(start, end)
    const r: Route = { edge: p.e, index: p.i, cells: path, srcPort: [sp[0], sp[1], p.sa], inward, ok }
    mark(grid, r, p.a.id, p.b.id, OPP[p.sa])
    routes.push(r)
  }
  routes.sort((a, b) => a.index - b.index)
  return { grid, routes }
}

function straightFallback(a: [number, number], b: [number, number]): [number, number][] {
  const out: [number, number][] = []
  let [x, y] = a
  out.push([x, y])
  while (y !== b[1]) { y += Math.sign(b[1] - y); out.push([x, y]) }
  while (x !== b[0]) { x += Math.sign(b[0] - x); out.push([x, y]) }
  return out
}

function astar(
  g: LineGrid, halo: number[], start: [number, number], startDir: Side, end: [number, number], inward: Side,
  src: string, dst: string, labelled = false,
): [number, number][] | null {
  const W = g.w, H = g.h
  const ok = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && !g.blocked[y * W + x]
  if (!ok(start[0], start[1]) || !ok(end[0], end[1])) return null
  const D = 4
  const key = (x: number, y: number, d: number) => (y * W + x) * D + d
  const cost = new Float64Array(W * H * D).fill(Infinity)
  const prev = new Int32Array(W * H * D).fill(-1)
  const heap = new Heap()
  const h = (x: number, y: number) => Math.abs(x - end[0]) + Math.abs(y - end[1])
  const sd = SIDES.indexOf(startDir)
  const k0 = key(start[0], start[1], sd)
  cost[k0] = 0
  heap.push(h(start[0], start[1]), k0)
  const endD = SIDES.indexOf(inward)
  let found = -1
  let guard = 0
  while (heap.size && guard++ < 400000) {
    const k = heap.pop()
    const d = k % D, cell = (k - d) / D, x = cell % W, y = (cell - x) / W
    const c = cost[k]!
    if (x === end[0] && y === end[1] && d === endD) { found = k; break }
    for (let nd = 0; nd < 4; nd++) {
      if (nd === (d + 2) % 4) continue // no U-turns
      const side = SIDES[nd]!
      const [sx, sy] = STEP[side]
      const nx = x + sx, ny = y + sy
      if (!ok(nx, ny)) continue
      const ni = ny * W + nx
      let step = 1 + (nd !== d ? 4 : 0) + halo[ni]! * 0.6
      const axis = side === 'E' || side === 'W' ? 'h' : 'v'
      for (const o of g.owners[ni]!) {
        const shared = (o.src === src && !labelled) || o.dst === dst
        if (o.axis === axis) step += shared ? -0.4 : 25
        else step += shared ? 0.5 : 2
      }
      if (g.arrow[ni]) step += 40
      const nk = key(nx, ny, nd)
      const ncost = c + Math.max(0.1, step)
      if (ncost < cost[nk]!) {
        cost[nk] = ncost
        prev[nk] = k
        heap.push(ncost + h(nx, ny), nk)
      }
    }
  }
  if (found < 0) return null
  const path: [number, number][] = []
  for (let k = found; k >= 0; k = prev[k]!) {
    const cell = Math.floor(k / D)
    const x = cell % W, y = (cell - x) / W
    if (!path.length || path[path.length - 1]![0] !== x || path[path.length - 1]![1] !== y) path.push([x, y])
  }
  return path.reverse()
}

function sideBetween(a: [number, number], b: [number, number]): Side {
  if (b[0] > a[0]) return 'E'
  if (b[0] < a[0]) return 'W'
  return b[1] > a[1] ? 'S' : 'N'
}

function mark(g: LineGrid, r: Route, src: string, dst: string, towardSource: Side) {
  const W = g.w
  const cells = r.cells
  const style = r.edge.style
  const set = (x: number, y: number, bit: number, axis: 'h' | 'v') => {
    if (x < 0 || y < 0 || x >= W || y >= g.h) return
    const i = y * W + x
    g.mask[i] = g.mask[i]! | bit
    const cur = g.style[i]
    if (!cur || rankOrder.indexOf(style) > rankOrder.indexOf(cur)) g.style[i] = style
    if (!g.owners[i]!.some(o => o.src === src && o.dst === dst && o.axis === axis)) g.owners[i]!.push({ src, dst, axis })
    g.edgeInk[i] = r.index
  }
  if (!cells.length) return
  const [x0, y0] = cells[0]!
  set(x0, y0, BIT[towardSource], towardSource === 'N' || towardSource === 'S' ? 'v' : 'h')
  for (let i = 0; i + 1 < cells.length; i++) {
    const a = cells[i]!, b = cells[i + 1]!
    const s = sideBetween(a, b)
    const axis = s === 'E' || s === 'W' ? 'h' : 'v'
    set(a[0], a[1], BIT[s], axis)
    set(b[0], b[1], BIT[OPP[s]], axis)
  }
  const [xe, ye] = cells[cells.length - 1]!
  const inAxis = r.inward === 'N' || r.inward === 'S' ? 'v' : 'h'
  set(xe, ye, BIT[r.inward], inAxis)
  if (r.edge.arrow) g.arrow[ye * W + xe] = r.inward
}

const GLYPHS: Record<EdgeStyle, string[]> = {
  //        0    N    E    NE   S    NS   ES   NES  W    NW   EW   NEW  SW   NSW  ESW  NESW
  solid: [' ', '│', '─', '╰', '│', '│', '╭', '├', '─', '╯', '─', '┴', '╮', '┤', '┬', '┼'],
  dotted: [' ', '┆', '┄', '╰', '┆', '┆', '╭', '├', '┄', '╯', '┄', '┴', '╮', '┤', '┬', '┼'],
  thick: [' ', '┃', '━', '┗', '┃', '┃', '┏', '┣', '━', '┛', '━', '┻', '┓', '┫', '┳', '╋'],
  invisible: new Array(16).fill(' '),
}
const ARROWS: Record<Side, string> = { S: '▼', N: '▲', E: '▶', W: '◀' }

export const lineGlyph = (mask: number, style: EdgeStyle = 'solid') => GLYPHS[style][mask & 15]!
export const arrowGlyph = (s: Side) => ARROWS[s]
// Border glyph that shows an edge leaving the box from this side.
export const PORT_GLYPH: Record<Side, string> = { S: '┬', N: '┴', E: '├', W: '┤' }
