// Architecture layers + a changeset -> the layers the workspace shows.
//
// Architecture layers (cached per commit, reused across reviews) say what the project is
// made of: nodes, edges, child layers, and `@covers` globs naming each node's files. They
// carry no change status. Status is computed here: a node is changed when a file it
// covers changed. The annotator's notes (very brief descriptions, summaries) and the
// tests relations are the only per-changeset model output.

import { parseLayer, serializeLayer, type Layer, type Node, type Status } from './mermaid.ts'
import { isTestPath } from './tests.ts'

export type FileChange = { path: string; kind: 'A' | 'M' | 'D'; added: number; removed: number }
export type Notes = {
  summary?: string // the changeset in one line (shown on the root layer)
  layers?: Record<string, string> // layer id -> summary
  nodes?: Record<string, string> // "<layer id>/<node id>" -> very brief description
}

// ---- globs -------------------------------------------------------------------------------

const globCache = new Map<string, RegExp>()
export function globRe(glob: string): RegExp {
  let re = globCache.get(glob)
  if (re) return re
  let g = glob.replace(/^\.\//, '')
  if (g.endsWith('/')) g += '**'
  let src = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!
    if (c === '*' && g[i + 1] === '*') {
      i++
      if (g[i + 1] === '/') { i++; src += '(?:.*/)?' } else src += '.*'
    } else if (c === '*') src += '[^/]*'
    else if (c === '?') src += '[^/]'
    else if (c === '{') {
      const end = g.indexOf('}', i)
      if (end > i) { src += '(?:' + g.slice(i + 1, end).split(',').map(esc).join('|') + ')'; i = end } else src += esc(c)
    } else src += esc(c)
  }
  // a bare directory name covers what is under it
  re = new RegExp('^' + src + (/[*?]/.test(g) ? '' : '(?:/.*)?') + '$')
  globCache.set(glob, re)
  return re
}
const esc = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
export const matches = (globs: string[], path: string) => globs.some(g => globRe(g).test(path))

// ---- the architecture as a tree ----------------------------------------------------------

export type Arch = { root: string; layers: Map<string, Layer> }

export function loadArch(texts: Record<string, string>, root = 'overview'): Arch {
  const layers = new Map<string, Layer>()
  for (const [id, text] of Object.entries(texts)) {
    const l = parseLayer(text)
    l.id ??= id
    layers.set(id, l)
  }
  return { root, layers }
}

const childOf = (n: Node) => (n.target?.startsWith('layer:') ? n.target.slice(6) : undefined)

// Files each node stands for: its own @covers, else everything its child layer covers.
export function nodeFiles(arch: Arch, universe: string[]): (layerId: string, n: Node) => string[] {
  const memo = new Map<string, string[]>()
  const forLayer = (id: string, seen: Set<string>): string[] => {
    const l = arch.layers.get(id)
    if (!l || seen.has(id)) return []
    seen.add(id)
    const out = new Set<string>()
    for (const n of l.nodes) for (const f of forNode(id, n, seen)) out.add(f)
    return [...out]
  }
  const forNode = (layerId: string, n: Node, seen = new Set<string>()): string[] => {
    const key = `${layerId}/${n.id}`
    const hit = memo.get(key)
    if (hit) return hit
    let files: string[]
    if (n.status === 'external') files = []
    else if (n.covers?.length) files = universe.filter(f => matches(n.covers!, f))
    else if (childOf(n)) files = forLayer(childOf(n)!, new Set(seen))
    else files = []
    memo.set(key, files)
    return files
  }
  return (layerId, n) => forNode(layerId, n)
}

export function statusOf(files: string[], changed: Map<string, FileChange>): Status {
  const ch = files.filter(f => changed.has(f))
  if (!ch.length) return 'unchanged'
  if (ch.length === files.length && ch.every(f => changed.get(f)!.kind === 'A')) return 'added'
  if (ch.length === files.length && ch.every(f => changed.get(f)!.kind === 'D')) return 'removed'
  return 'modified'
}

// ---- checks the architect runs -----------------------------------------------------------

export type ArchReport = {
  layers: number
  nodes: number
  missingLayers: { from: string; node: string; target: string }[]
  unreachable: string[]
  uncovered: string[] // source files no leaf covers
  emptyNodes: string[] // "<layer>/<node>" covering nothing
  ok: boolean
}

export function checkArch(arch: Arch, sourceFiles: string[]): ArchReport {
  const missingLayers: ArchReport['missingLayers'] = []
  const reach = new Set<string>()
  const walk = (id: string) => {
    if (reach.has(id)) return
    reach.add(id)
    const l = arch.layers.get(id)
    if (!l) return
    for (const n of l.nodes) {
      const c = childOf(n)
      if (!c) continue
      if (!arch.layers.has(c)) missingLayers.push({ from: id, node: n.id, target: c })
      else walk(c)
    }
  }
  walk(arch.root)
  const files = nodeFiles(arch, sourceFiles)
  const covered = new Set<string>()
  const emptyNodes: string[] = []
  let nodes = 0
  for (const [id, l] of arch.layers) {
    for (const n of l.nodes) {
      nodes++
      const fs = files(id, n)
      fs.forEach(f => covered.add(f))
      if (!fs.length && n.status !== 'external') emptyNodes.push(`${id}/${n.id}`)
    }
  }
  const uncovered = sourceFiles.filter(f => !covered.has(f))
  const unreachable = [...arch.layers.keys()].filter(id => !reach.has(id))
  return {
    layers: arch.layers.size, nodes, missingLayers, unreachable, uncovered, emptyNodes,
    ok: arch.layers.has(arch.root) && !missingLayers.length && !uncovered.length,
  }
}

// Rules a single layer is checked against as the architect writes it.
export function lintLayer(id: string, l: Layer): { errors: string[]; warnings: string[] } {
  const errors = l.errors.map(e => `line ${e.line}: ${e.message}`)
  const warnings = l.warnings.map(w => `line ${w.line}: ${w.message}`)
  const visible = l.nodes.filter(n => n.status !== 'external')
  if (!l.nodes.length) errors.push('the layer has no nodes')
  if (visible.length > 18) errors.push(`${visible.length} nodes: split the layer (at most ~15 nodes, so it fits one screen)`)
  else if (visible.length > 15) warnings.push(`${visible.length} nodes: consider grouping (aim for ≤ 15)`)
  const out = new Map<string, number>()
  for (const e of l.edges) if (e.style !== 'invisible') out.set(e.from, (out.get(e.from) ?? 0) + 1)
  for (const [n, k] of out) if (k > 5) warnings.push(`"${n}" has ${k} outgoing edges: keep only the ones that carry information (≤ 4)`)
  for (const n of l.nodes) {
    if (n.status !== 'unchanged' && n.status !== 'external') errors.push(`"${n.id}" has class ${n.status}: architecture layers carry no change status`)
    if (n.target && !n.target.startsWith('layer:')) errors.push(`"${n.id}" clicks "${n.target}": architecture layers click only "layer:<id>"; files come from @covers`)
    if (n.status !== 'external' && !n.covers?.length && !childOf(n)) errors.push(`"${n.id}" needs @covers (its files) or a click to a child layer`)
    if (n.desc) warnings.push(`"${n.id}" has @desc: descriptions are written per changeset, not in the architecture`)
  }
  if (l.id && l.id !== id) errors.push(`@layer says "${l.id}" but the layer is written as "${id}"`)
  return { errors, warnings }
}

// ---- materialize ---------------------------------------------------------------------------

export type Materialized = { layers: Record<string, string>; changedNodes: ChangedNode[] }
export type ChangedNode = { layer: string; node: string; label: string; status: Status; files: FileChange[] }

const short = (n: number) => (n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n))

// Final layers: the architecture with each node's status, the notes, and a file-list layer
// under every leaf that covers more than one file. Files in the changeset that no node
// covers are gathered on the root layer, so nothing changed is ever hidden.
export function materialize(arch: Arch, args: {
  headFiles: string[] // every file at the head side
  changes: FileChange[]
  notes?: Notes
  maxFiles?: number // unchanged files listed in an auto file layer
}): Materialized {
  const changed = new Map(args.changes.map(c => [c.path, c]))
  const universe = [...new Set([...args.headFiles, ...args.changes.filter(c => c.kind === 'D').map(c => c.path)])].filter(f => !isTestPath(f))
  const files = nodeFiles(arch, universe)
  const notes = args.notes ?? {}
  const out: Record<string, string> = {}
  const changedNodes: ChangedNode[] = []
  const covered = new Set<string>()
  const maxFiles = args.maxFiles ?? 24

  const fileLayer = (id: string, parent: string, title: string, list: string[]) => {
    const ch = list.filter(f => changed.has(f)).sort()
    const same = list.filter(f => !changed.has(f)).sort()
    const shown = [...ch, ...same.slice(0, maxFiles)]
    const common = commonDir(list)
    const l: Layer = { id, parent, title, dir: 'TB', nodes: [], edges: [], errors: [], warnings: [] }
    l.summary = notes.layers?.[id] ?? `${list.length} file${list.length === 1 ? '' : 's'}${common ? ' in ' + common : ''} · ${ch.length} changed`
    shown.forEach((f, i) => {
      const c = changed.get(f)
      const status: Status = !c ? 'unchanged' : c.kind === 'A' ? 'added' : c.kind === 'D' ? 'removed' : 'modified'
      const rel = common ? f.slice(common.length + 1) : f
      const n: Node = { id: `f${i}`, label: rel, classes: [], status, target: c ? `diff:${f}` : `src:${f}` }
      const note = notes.nodes?.[`${id}/${n.id}`] ?? notes.nodes?.[`${id}/${f}`]
      n.desc = note ?? (c ? `+${short(c.added)} −${short(c.removed)}` : undefined)
      if (!n.desc) delete n.desc
      if (status === 'removed') delete n.target
      if (c && c.kind === 'D') n.target = `diff:${f}`
      l.nodes.push(n)
    })
    if (same.length > maxFiles) l.nodes.push({ id: 'more', label: `+${same.length - maxFiles} more unchanged`, classes: [], status: 'external' })
    // a grid: invisible links stack the files in rows of four
    for (let i = 4; i < l.nodes.length; i++) l.edges.push({ from: l.nodes[i - 4]!.id, to: l.nodes[i]!.id, style: 'invisible', arrow: false })
    out[id] = serializeLayer(l)
  }

  for (const [id, src] of arch.layers) {
    const l: Layer = { ...src, nodes: src.nodes.map(n => ({ ...n })), edges: [...src.edges] }
    l.id = id
    if (notes.layers?.[id]) l.summary = notes.layers[id]
    if (id === arch.root && notes.summary) l.summary = notes.summary
    for (const n of l.nodes) {
      if (n.status === 'external') continue
      const fs = files(id, n)
      fs.forEach(f => covered.add(f))
      n.status = statusOf(fs, changed)
      delete n.covers
      const note = notes.nodes?.[`${id}/${n.id}`]
      if (note) n.desc = note
      else delete n.desc
      if (n.status !== 'unchanged') {
        changedNodes.push({ layer: id, node: n.id, label: n.label.replace(/\n/g, ' '), status: n.status, files: fs.filter(f => changed.has(f)).map(f => changed.get(f)!) })
      }
      if (childOf(n)) continue
      if (fs.length === 1) n.target = changed.has(fs[0]!) ? `diff:${fs[0]}` : `src:${fs[0]}`
      else if (fs.length > 1) {
        const sub = `${id}/${n.id}~files`
        n.target = `layer:${sub}`
        fileLayer(sub, id, `${l.title ?? id} · ${n.label.split('\n')[0]}`, fs)
      }
    }
    out[id] = serializeLayer(l)
  }

  // changed source files no node covers: one extra node on the root layer
  const stray = args.changes.map(c => c.path).filter(p => !isTestPath(p) && !covered.has(p))
  if (stray.length && out[arch.root]) {
    const root = parseLayer(out[arch.root]!)
    root.id = arch.root
    const sub = `${arch.root}/unmapped~files`
    root.nodes.push({ id: 'unmapped', label: 'not in the architecture', classes: [], status: 'modified', target: `layer:${sub}`, desc: `${stray.length} changed file${stray.length === 1 ? '' : 's'}` })
    fileLayer(sub, arch.root, 'Changed files outside the architecture', stray)
    out[arch.root] = serializeLayer(root)
    changedNodes.push({ layer: arch.root, node: 'unmapped', label: 'not in the architecture', status: 'modified', files: stray.map(p => changed.get(p)!) })
  }
  return { layers: out, changedNodes }
}

function commonDir(paths: string[]): string {
  if (!paths.length) return ''
  const parts = paths.map(p => p.split('/').slice(0, -1))
  const first = parts[0]!
  let n = 0
  while (n < first.length && parts.every(p => p[n] === first[n])) n++
  return first.slice(0, n).join('/')
}

// ---- a compact outline of the project for the architect's prompt ------------------------

export function outline(files: string[], maxLines = 120): string {
  type Dir = { n: number; kids: Map<string, Dir> }
  const root: Dir = { n: 0, kids: new Map() }
  for (const f of files) {
    const parts = f.split('/')
    let d = root
    d.n++
    for (const p of parts.slice(0, -1)) {
      if (!d.kids.has(p)) d.kids.set(p, { n: 0, kids: new Map() })
      d = d.kids.get(p)!
      d.n++
    }
  }
  const lines: string[] = []
  const walk = (d: Dir, prefix: string, depth: number) => {
    const kids = [...d.kids.entries()].sort((a, b) => b[1].n - a[1].n)
    for (const [name, k] of kids) {
      if (lines.length >= maxLines) return
      lines.push(`${'  '.repeat(depth)}${prefix}${name}/  (${k.n} files)`)
      if (depth < 3 && k.kids.size && k.kids.size <= 30) walk(k, '', depth + 1)
    }
  }
  walk(root, '', 0)
  const top = files.filter(f => !f.includes('/'))
  if (top.length) lines.push(`(top level: ${top.slice(0, 20).join(', ')}${top.length > 20 ? ', …' : ''})`)
  return lines.join('\n')
}
