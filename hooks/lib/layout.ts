// Layered (Sugiyama-style) layout on the character grid.
// Pure: Layer in, integer boxes out. Small layers (≤ ~30 nodes) are the target, so the
// algorithms favour clarity over asymptotics.

import type { Dir, Layer, Node } from './mermaid.ts'

export type Box = { x: number; y: number; w: number; h: number }
export type NodeBox = Box & {
  id: string
  rank: number
  lines: string[] // label lines, already wrapped
  descLines: string[]
}
export type Layout = { dir: Dir; width: number; height: number; boxes: NodeBox[]; byId: Map<string, NodeBox> }

export type LayoutOptions = {
  maxLabel?: number // wrap labels at this many cells
  maxCross?: number // wrap a rank that would be wider (TB) / taller (LR) than this
  margin?: number
}

export const strWidth = (s: string) => [...s].length

export function wrap(text: string, width: number, maxLines = Infinity): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      let w = word
      while (strWidth(w) > width) { // break long words (paths, identifiers) after / _ - . when possible
        if (line) { out.push(line); line = '' }
        const cs = [...w]
        let cut = width
        for (let i = width - 1; i >= Math.floor(width / 2); i--) if ('/_-.,'.includes(cs[i]!)) { cut = i + 1; break }
        out.push(cs.slice(0, cut).join(''))
        w = cs.slice(cut).join('')
      }
      if (!line) line = w
      else if (strWidth(line) + 1 + strWidth(w) <= width) line += ' ' + w
      else { out.push(line); line = w }
    }
    out.push(line)
  }
  if (out.length > maxLines) {
    const kept = out.slice(0, maxLines)
    const last = [...kept[maxLines - 1]!]
    kept[maxLines - 1] = (last.length >= width ? last.slice(0, width - 1).join('') : last.join('')) + '…'
    return kept
  }
  return out
}

export function measureNode(n: Node, maxLabel: number): { lines: string[]; descLines: string[]; w: number; h: number } {
  const lines = wrap(n.label, maxLabel, 3)
  const labelW = Math.max(...lines.map(strWidth))
  const descW = Math.max(labelW, Math.min(maxLabel, 22))
  const descLines = n.desc ? wrap(n.desc, descW, 2) : []
  const inner = Math.max(labelW, ...descLines.map(strWidth), 6)
  return { lines, descLines, w: inner + 4, h: lines.length + descLines.length + 2 }
}

export function layoutLayer(layer: Layer, opts: LayoutOptions = {}): Layout {
  const maxLabel = opts.maxLabel ?? 24
  const margin = opts.margin ?? 2
  const tb = layer.dir === 'TB'
  const ids = layer.nodes.map(n => n.id)
  const index = new Map(ids.map((id, i) => [id, i]))
  const N = ids.length

  const sizes = layer.nodes.map(n => measureNode(n, maxLabel))
  const cross = (i: number) => (tb ? sizes[i]!.w : sizes[i]!.h)
  const along = (i: number) => (tb ? sizes[i]!.h : sizes[i]!.w)

  // ---- edges as index pairs, self-loops and duplicates dropped
  const pairs: [number, number][] = []
  const seen = new Set<string>()
  for (const e of layer.edges) {
    const a = index.get(e.from), b = index.get(e.to)
    if (a === undefined || b === undefined || a === b) continue
    const k = a + ',' + b
    if (seen.has(k)) continue
    seen.add(k)
    pairs.push([a, b])
  }

  // ---- break cycles: DFS, reverse back edges (only for ranking)
  const out: number[][] = Array.from({ length: N }, () => [])
  for (const [a, b] of pairs) out[a]!.push(b)
  const state = new Array<number>(N).fill(0) // 0 new, 1 on stack, 2 done
  const back = new Set<string>()
  const dfs = (v: number) => {
    state[v] = 1
    for (const w of out[v]!) {
      if (state[w] === 1) back.add(v + ',' + w)
      else if (state[w] === 0) dfs(w)
    }
    state[v] = 2
  }
  for (let v = 0; v < N; v++) if (state[v] === 0) dfs(v)
  const dag = pairs.map(([a, b]) => (back.has(a + ',' + b) ? [b, a] : [a, b]) as [number, number])

  // ---- ranks: longest path from sources
  const preds: number[][] = Array.from({ length: N }, () => [])
  const succs: number[][] = Array.from({ length: N }, () => [])
  for (const [a, b] of dag) { preds[b]!.push(a); succs[a]!.push(b) }
  const rank = new Array<number>(N).fill(-1)
  const rankOf = (v: number, guard = 0): number => {
    if (rank[v]! >= 0) return rank[v]!
    if (guard > N) return 0
    rank[v] = preds[v]!.length ? Math.max(...preds[v]!.map(p => rankOf(p, guard + 1) + 1)) : 0
    return rank[v]!
  }
  for (let v = 0; v < N; v++) rankOf(v)
  // pull sinks-only nodes (no preds) down next to their first successor, so a lone
  // source does not sit far above its only child
  for (let v = 0; v < N; v++) {
    if (preds[v]!.length === 0 && succs[v]!.length) rank[v] = Math.max(0, Math.min(...succs[v]!.map(s => rank[s]!)) - 1)
  }

  // ---- group into ranks, ordered by appearance
  let ranks: number[][] = []
  for (let v = 0; v < N; v++) (ranks[rank[v]!] ??= []).push(v)
  ranks = ranks.filter(r => r && r.length)

  // ---- crossing reduction: barycenter sweeps
  const neighbours = (v: number) => [...preds[v]!, ...succs[v]!]
  const pos = new Array<number>(N).fill(0)
  const setPos = () => ranks.forEach(r => r.forEach((v, i) => (pos[v] = i / Math.max(1, r.length - 1))))
  setPos()
  for (let sweep = 0; sweep < 8; sweep++) {
    const down = sweep % 2 === 0
    const order = down ? ranks.map((_, i) => i) : ranks.map((_, i) => ranks.length - 1 - i)
    for (const ri of order) {
      const r = ranks[ri]!
      const rr = rank
      const bary = (v: number) => {
        const ns = neighbours(v).filter(n => (down ? rr[n]! < rr[v]! : rr[n]! > rr[v]!))
        if (!ns.length) return pos[v]!
        return ns.reduce((s, n) => s + pos[n]!, 0) / ns.length
      }
      const keyed = r.map((v, i) => ({ v, k: bary(v), i }))
      keyed.sort((a, b) => a.k - b.k || a.i - b.i)
      ranks[ri] = keyed.map(o => o.v)
      setPos()
    }
  }

  // ---- wrap over-long ranks into several
  const gapCross = tb ? 3 : 1
  if (opts.maxCross) {
    const wrapped: number[][] = []
    for (const r of ranks) {
      let cur: number[] = [], len = 0
      for (const v of r) {
        const add = cross(v) + (cur.length ? gapCross : 0)
        if (cur.length && len + add > opts.maxCross - 2 * margin) { wrapped.push(cur); cur = []; len = 0 }
        cur.push(v)
        len += cross(v) + (cur.length > 1 ? gapCross : 0)
      }
      if (cur.length) wrapped.push(cur)
    }
    ranks = wrapped
  }
  ranks.forEach((r, ri) => r.forEach(v => (rank[v] = ri)))

  // ---- cross-axis coordinates: pack, then pull towards neighbour centres
  const c = new Array<number>(N).fill(0) // start along the cross axis
  for (const r of ranks) { let at = 0; for (const v of r) { c[v] = at; at += cross(v) + gapCross } }
  const centre = (v: number) => c[v]! + cross(v) / 2
  const place = (r: number[], want: (v: number) => number | undefined) => {
    const desired = r.map(v => { const w = want(v); return w === undefined ? c[v]! : Math.round(w - cross(v) / 2) })
    // forward: no overlaps
    for (let i = 0; i < r.length; i++) {
      const min = i ? c[r[i - 1]!]! + cross(r[i - 1]!) + gapCross : -Infinity
      c[r[i]!] = Math.max(desired[i]!, min)
    }
    // backward: pull left where the forward pass pushed beyond desire
    for (let i = r.length - 2; i >= 0; i--) {
      const max = c[r[i + 1]!]! - gapCross - cross(r[i]!)
      c[r[i]!] = Math.min(c[r[i]!]!, Math.max(desired[i]!, max))
      if (i > 0) c[r[i]!] = Math.max(c[r[i]!]!, c[r[i - 1]!]! + cross(r[i - 1]!) + gapCross)
    }
  }
  for (let it = 0; it < 6; it++) {
    const down = it % 2 === 0
    const seq = down ? ranks : [...ranks].reverse()
    for (const r of seq) {
      place(r, v => {
        const ns = neighbours(v).filter(n => (down ? rank[n]! < rank[v]! : rank[n]! > rank[v]!))
        if (!ns.length) return undefined
        return ns.reduce((s, n) => s + centre(n), 0) / ns.length
      })
    }
  }
  const minC = Math.min(...c)
  for (let v = 0; v < N; v++) c[v] = c[v]! - minC

  // centre each rank's span against the widest rank
  const span = (r: number[]) => (r.length ? c[r[r.length - 1]!]! + cross(r[r.length - 1]!) - c[r[0]!]! : 0)
  const full = Math.max(0, ...ranks.map(r => c[r[r.length - 1]!]! + cross(r[r.length - 1]!)))
  for (const r of ranks) {
    if (!r.length) continue
    const lo = c[r[0]!]!, hi = lo + span(r)
    if (lo > 0 && hi < full) continue // already placed by neighbours
    if (r.every(v => neighbours(v).length === 0)) { const shift = Math.floor((full - span(r)) / 2) - lo; r.forEach(v => (c[v] = c[v]! + shift)) }
  }

  // ---- rank-axis coordinates
  const hasLabels = layer.edges.some(e => e.label)
  const maxEdgeLabel = Math.max(0, ...layer.edges.map(e => (e.label ? strWidth(e.label) : 0)))
  const gapAlong = tb ? (hasLabels ? 4 : 3) : Math.min(18, Math.max(6, maxEdgeLabel + 4))
  const a = new Array<number>(N).fill(0)
  let at = 0
  for (const r of ranks) {
    const thick = Math.max(...r.map(along))
    for (const v of r) a[v] = at + Math.floor((thick - along(v)) / 2)
    at += thick + gapAlong
  }

  const boxes: NodeBox[] = layer.nodes.map((n, v) => {
    const s = sizes[v]!
    const x = (tb ? c[v]! : a[v]!) + margin
    const y = (tb ? a[v]! : c[v]!) + margin
    return { id: n.id, rank: rank[v]!, x, y, w: s.w, h: s.h, lines: s.lines, descLines: s.descLines }
  })
  const width = Math.max(0, ...boxes.map(b => b.x + b.w)) + margin
  const height = Math.max(0, ...boxes.map(b => b.y + b.h)) + margin
  return { dir: layer.dir, width, height, boxes, byId: new Map(boxes.map(b => [b.id, b])) }
}
