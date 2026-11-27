// Parser for the strict mermaid `flowchart` subset visual-reviewer uses for layer files.
//
// Supported:
//   flowchart TB|TD|BT|LR|RL   (also `graph`)
//   id, id["label"], id[label], id("label"), id(["label"]), id[["label"]], id{label}, ...   + optional :::class
//   A --> B, A --- B, A -.-> B, A -.- B, A ==> B, A === B, A ~~~ B (layout only), A -->|label| B, A -- label --> B, A & B --> C, chains
//   class a,b status        classDef name ...       click id "target" ["tooltip"]
//   style / linkStyle / direction (ignored)          subgraph / end (flattened, with a warning)
//   %% @layer <id>   %% @parent <id>   %% @title <text>   %% @summary <text>   %% @desc <nodeId> <text>
//   %% @covers <nodeId> <path-or-glob> ...   (architecture layers: the files a node stands for)
// Anything else is reported as an error with its line number.

export type Dir = 'TB' | 'LR'
export type Status = 'unchanged' | 'added' | 'modified' | 'removed' | 'external'
export type EdgeStyle = 'solid' | 'dotted' | 'thick' | 'invisible' // invisible (~~~) only shapes the layout

export type Node = {
  id: string
  label: string // may contain '\n'
  classes: string[]
  status: Status
  desc?: string
  target?: string // from `click`: "layer:<id>", "diff:<path>", ...
  tooltip?: string
  covers?: string[] // from `@covers`
}

export type Edge = { from: string; to: string; label?: string; style: EdgeStyle; arrow: boolean }

export type Diagnostic = { line: number; message: string }

export type Layer = {
  id?: string
  parent?: string
  title?: string
  summary?: string
  dir: Dir
  nodes: Node[]
  edges: Edge[]
  errors: Diagnostic[]
  warnings: Diagnostic[]
}

const STATUS_ALIASES: Record<string, Status> = {
  added: 'added', add: 'added', new: 'added',
  modified: 'modified', mod: 'modified', changed: 'modified', change: 'modified',
  removed: 'removed', deleted: 'removed', del: 'removed',
  external: 'external', ext: 'external',
  unchanged: 'unchanged', same: 'unchanged',
}

const SHAPES: [string, string][] = [
  ['([', '])'], ['[[', ']]'], ['[(', ')]'], ['((', '))'], ['{{', '}}'], ['[/', '/]'], ['[\\', '\\]'],
  ['>', ']'], ['[', ']'], ['(', ')'], ['{', '}'],
]

const ID_RE = /^[A-Za-z0-9_]+(?:[.\-/][A-Za-z0-9_]+)*/

export function cleanLabel(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\n/g, '\n')
    .replace(/#quot;/g, '"')
    .replace(/#amp;/g, '&')
    .replace(/#lt;/g, '<')
    .replace(/#gt;/g, '>')
    .replace(/<\/?(b|i|em|strong|code|small|u)>/gi, '')
    .replace(/[`*]/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .split('\n').map(s => s.trim()).filter((s, i, a) => s !== '' || a.length === 1).join('\n')
}

type Cursor = { s: string; i: number }

const skipWs = (c: Cursor) => { while (c.i < c.s.length && /\s/.test(c.s[c.i]!)) c.i++ }

// Parses `id`, `id[...]`, `id:::cls` at the cursor. Returns null when no id is there.
function parseNodeRef(c: Cursor): { id: string; label?: string; cls?: string[] } | { error: string } | null {
  skipWs(c)
  const m = ID_RE.exec(c.s.slice(c.i))
  if (!m) return null
  const id = m[0]
  c.i += id.length
  let label: string | undefined
  const rest = c.s.slice(c.i)
  const shape = SHAPES.find(([open]) => rest.startsWith(open))
  if (shape) {
    const [open, close] = shape
    c.i += open.length
    let body: string
    if (c.s[c.i] === '"') {
      const end = c.s.indexOf('"', c.i + 1)
      if (end < 0) return { error: `unterminated quote in label of "${id}"` }
      body = c.s.slice(c.i + 1, end)
      c.i = end + 1
      if (!c.s.startsWith(close, c.i)) return { error: `expected "${close}" after label of "${id}"` }
      c.i += close.length
    } else {
      const end = c.s.indexOf(close, c.i)
      if (end < 0) return { error: `expected "${close}" to close label of "${id}"` }
      body = c.s.slice(c.i, end)
      c.i = end + close.length
    }
    label = cleanLabel(body)
  }
  let cls: string[] | undefined
  if (c.s.startsWith(':::', c.i)) {
    c.i += 3
    const cm = /^[A-Za-z0-9_\-]+/.exec(c.s.slice(c.i))
    if (!cm) return { error: `expected a class name after ":::" on "${id}"` }
    cls = [cm[0]]
    c.i += cm[0].length
  }
  return { id, label, cls }
}

// Parses an edge operator (and its label) at the cursor.
function parseEdgeOp(c: Cursor): { style: EdgeStyle; arrow: boolean; label?: string } | null {
  skipWs(c)
  const rest = c.s.slice(c.i)
  // `-- text -->`, `-. text .->`, `== text ==>`
  const lab = /^(--|==|-\.)\s+(.+?)\s+(-->|---|==>|===|\.->|\.-)(?![->.=])/.exec(rest)
  let op: string
  let label: string | undefined
  if (lab) {
    op = lab[1] + lab[3]
    label = lab[2]
    c.i += lab[0].length
  } else {
    const m = /^(<?)(-\.+-|-{2,}|={2,}|~{3,})(>|o|x)?/.exec(rest)
    if (!m) return null
    op = m[0]
    c.i += m[0].length
  }
  skipWs(c)
  if (c.s[c.i] === '|') {
    const end = c.s.indexOf('|', c.i + 1)
    if (end > c.i) {
      label = c.s.slice(c.i + 1, end)
      c.i = end + 1
    }
  }
  const style: EdgeStyle = op.includes('~') ? 'invisible' : op.includes('.') ? 'dotted' : op.includes('=') ? 'thick' : 'solid'
  const arrow = /[>ox]$/.test(op)
  const out: { style: EdgeStyle; arrow: boolean; label?: string } = { style, arrow }
  if (label !== undefined) {
    const l = cleanLabel(label.replace(/^"(.*)"$/, '$1')).replace(/\n/g, ' ')
    if (l) out.label = l
  }
  return out
}

// Splits on `;` that are outside quotes and brackets.
function splitStatements(line: string): string[] {
  const out: string[] = []
  let depth = 0, quote = false, start = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '"') quote = !quote
    else if (!quote && '[({'.includes(ch)) depth++
    else if (!quote && '])}'.includes(ch)) depth = Math.max(0, depth - 1)
    else if (!quote && depth === 0 && ch === ';') { out.push(line.slice(start, i)); start = i + 1 }
  }
  out.push(line.slice(start))
  return out.map(s => s.trim()).filter(Boolean)
}

export function parseLayer(text: string): Layer {
  const layer: Layer = { dir: 'TB', nodes: [], edges: [], errors: [], warnings: [] }
  const byId = new Map<string, Node>()
  const descs = new Map<string, string>()
  const covers = new Map<string, string[]>()
  const err = (line: number, message: string) => layer.errors.push({ line, message })
  const warn = (line: number, message: string) => layer.warnings.push({ line, message })

  const touch = (id: string, label?: string, cls?: string[]): Node => {
    let n = byId.get(id)
    if (!n) {
      n = { id, label: label ?? id, classes: [], status: 'unchanged' }
      byId.set(id, n)
      layer.nodes.push(n)
    } else if (label !== undefined) n.label = label
    if (cls) n.classes.push(...cls)
    return n
  }

  let sawHeader = false
  const lines = text.split(/\r?\n/)
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1
    const line = raw.trim()
    if (!line) return
    if (line.startsWith('%%')) {
      const meta = /^%%\s*@(\w+)\s*(.*)$/.exec(line)
      if (!meta) return
      const [, key, value] = meta as unknown as [string, string, string]
      const v = value.trim()
      if (key === 'layer') layer.id = v
      else if (key === 'parent') layer.parent = v
      else if (key === 'title') layer.title = v
      else if (key === 'summary') layer.summary = v
      else if (key === 'covers') {
        const parts = v.split(/\s+/).filter(Boolean)
        if (parts.length < 2) err(lineNo, '@covers needs a node id and at least one path or glob')
        else covers.set(parts[0]!, [...(covers.get(parts[0]!) ?? []), ...parts.slice(1)])
      } else if (key === 'desc') {
        const dm = /^(\S+)\s+(.+)$/.exec(v)
        if (dm) descs.set(dm[1]!, dm[2]!.trim())
        else err(lineNo, '@desc needs a node id and text')
      } else warn(lineNo, `unknown metadata "@${key}"`)
      return
    }
    if (!sawHeader) {
      const h = /^(flowchart|graph)(?:\s+(TB|TD|BT|LR|RL))?\s*;?$/i.exec(line)
      if (!h) { err(lineNo, 'expected "flowchart TB" or "flowchart LR" as the first statement'); sawHeader = true; return }
      const d = (h[2] ?? 'TB').toUpperCase()
      layer.dir = d === 'LR' || d === 'RL' ? 'LR' : 'TB'
      sawHeader = true
      return
    }
    for (const stmt of splitStatements(line)) parseStatement(stmt, lineNo)
  })

  function parseStatement(stmt: string, lineNo: number) {
    let m: RegExpExecArray | null
    if ((m = /^classDef\s+/.exec(stmt))) return
    if ((m = /^(style|linkStyle|direction)\b/.exec(stmt))) return
    if ((m = /^subgraph\b/.exec(stmt))) { warn(lineNo, 'subgraph is flattened'); return }
    if (stmt === 'end') return
    if ((m = /^class\s+([\w\-.,/\s]+?)\s+([\w\-]+)$/.exec(stmt))) {
      for (const id of m[1]!.split(',').map(s => s.trim()).filter(Boolean)) touch(id, undefined, [m[2]!])
      return
    }
    if ((m = /^click\s+(\S+)\s+(?:href\s+|call\s+)?"([^"]*)"(?:\s+"([^"]*)")?/.exec(stmt))) {
      const n = touch(m[1]!)
      n.target = m[2]
      if (m[3]) n.tooltip = m[3]
      return
    }
    if (/^click\b/.test(stmt)) { err(lineNo, 'click needs a quoted target: click id "layer:<id>"'); return }

    // node statement or edge chain: group (op group)*
    const c: Cursor = { s: stmt, i: 0 }
    const parseGroup = (): string[] | null => {
      const ids: string[] = []
      for (;;) {
        const ref = parseNodeRef(c)
        if (ref === null) return ids.length ? ids : null
        if ('error' in ref) { err(lineNo, ref.error); return null }
        touch(ref.id, ref.label, ref.cls)
        ids.push(ref.id)
        skipWs(c)
        if (c.s[c.i] === '&') { c.i++; continue }
        return ids
      }
    }
    const first = parseGroup()
    if (!first) { err(lineNo, `cannot parse "${stmt}"`); return }
    let prev = first
    for (;;) {
      skipWs(c)
      if (c.i >= c.s.length) return
      const op = parseEdgeOp(c)
      if (!op) { err(lineNo, `unexpected "${c.s.slice(c.i, c.i + 20)}"`); return }
      const next = parseGroup()
      if (!next) { err(lineNo, 'edge has no target node'); return }
      for (const a of prev) for (const b of next) {
        const e: Edge = { from: a, to: b, style: op.style, arrow: op.arrow }
        if (op.label) e.label = op.label
        layer.edges.push(e)
      }
      prev = next
    }
  }

  if (!sawHeader) err(1, 'empty layer file')
  for (const n of layer.nodes) {
    for (const cls of n.classes) {
      const s = STATUS_ALIASES[cls.toLowerCase()]
      if (s) n.status = s
    }
    const d = descs.get(n.id)
    if (d) n.desc = d
    const cv = covers.get(n.id)
    if (cv) n.covers = cv
  }
  for (const id of covers.keys()) if (!byId.has(id)) layer.warnings.push({ line: 0, message: `@covers for unknown node "${id}"` })
  for (const id of descs.keys()) if (!byId.has(id)) layer.warnings.push({ line: 0, message: `@desc for unknown node "${id}"` })
  return layer
}

// ---- writing ----------------------------------------------------------------------------

const quoteLabel = (s: string) => '"' + s.replace(/"/g, '#quot;').replace(/\n/g, '<br/>') + '"'
const EDGE_OP: Record<EdgeStyle, [string, string]> = {
  solid: ['-->', '---'], dotted: ['-.->', '-.-'], thick: ['==>', '==='], invisible: ['~~~', '~~~'],
}

// The layer as mermaid text that parseLayer reads back to the same layer.
export function serializeLayer(l: Layer, opts: { covers?: boolean } = {}): string {
  const out: string[] = []
  if (l.id) out.push(`%% @layer ${l.id}`)
  if (l.parent) out.push(`%% @parent ${l.parent}`)
  if (l.title) out.push(`%% @title ${l.title.replace(/\n/g, ' ')}`)
  if (l.summary) out.push(`%% @summary ${l.summary.replace(/\n/g, ' ')}`)
  out.push(`flowchart ${l.dir}`)
  for (const n of l.nodes) out.push(`  ${n.id}[${quoteLabel(n.label)}]${n.status !== 'unchanged' ? ':::' + n.status : ''}`)
  for (const e of l.edges) {
    const op = EDGE_OP[e.style][e.arrow ? 0 : 1]
    const lab = e.label && e.style !== 'invisible' ? `|${quoteLabel(e.label)}|` : ''
    out.push(`  ${e.from} ${op}${lab} ${e.to}`)
  }
  for (const n of l.nodes) if (n.desc) out.push(`  %% @desc ${n.id} ${n.desc.replace(/\n/g, ' ')}`)
  if (opts.covers) for (const n of l.nodes) if (n.covers?.length) out.push(`  %% @covers ${n.id} ${n.covers.join(' ')}`)
  for (const n of l.nodes) if (n.target) out.push(`  click ${n.id} "${n.target}"${n.tooltip ? ` "${n.tooltip.replace(/"/g, "'")}"` : ''}`)
  return out.join('\n') + '\n'
}
