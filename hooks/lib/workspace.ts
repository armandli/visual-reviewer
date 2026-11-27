// Workspace model: which sub-panes are open, focus, selection, scroll. Pure reducers;
// register.ts does the IO (layer files, git) and drawing.

import { blank, put, type Canvas } from './canvas.ts'
import { renderDiagram, isChanged, type Diagram } from './diagram.ts'
import { parseDiff, rowForNewLine, type DiffModel } from './diffmodel.ts'
import { buildDiffPane, renderSource, type DiffMode, type DiffPaneContent, type TestsBlock } from './diffpane.ts'
import { composeFrame, Hit, type FrameOutput, type PaneView } from './frame.ts'
import type { Layer } from './mermaid.ts'
import { INK } from './palette.ts'
import { caseMatches, changedCases, isTestPath, parseCases, type RelatedTests, type TestCase } from './tests.ts'
import { progressLines, type Job } from './gen.ts'
import { draftLine, editDraft, newAsk, renderAsk, resolverFor, shortAbout, type AskState, type Focus } from './ask.ts'

export type PaneKind = 'layer' | 'diff' | 'src' | 'help' | 'gen' | 'ask'
export type PaneState = {
  key: string
  kind: PaneKind
  ref: string
  selected?: string
  scrollX: number
  scrollY: number
  mode?: DiffMode // diff panes
  anchor?: number // a new-side line to bring into view once drawn
  mark?: [number, number] // src panes: lines to mark
  hunkRows?: number[] // diff panes, as last drawn
}

export type LayerEntry = { layer?: Layer; error?: string; diagrams: Map<number, Diagram> }
export type DiffEntry = { model?: DiffModel; error?: string; built?: Map<string, DiffPaneContent> }
export type SourceEntry = { text?: string; error?: string; cases?: TestCase[] }
// What diff panes compare: `git diff <base> [<head>] -- <path>` in `repo`; no head = working tree.
export type Changeset = { repo: string; base: string; head?: string }
export type FileStat = { added: number; removed: number }

export type WS = {
  label: string
  root: string // cache dir holding layers/
  rootLayer: string
  panes: PaneState[]
  focus: number
  zoom: boolean
  width: number
  height: number
  message?: string
  layers: Map<string, LayerEntry>
  diffs: Map<string, DiffEntry>
  sources: Map<string, SourceEntry>
  changeset?: Changeset
  files: Map<string, FileStat> // every file the changeset touches
  related?: RelatedTests // from tests.json
  diffMode: DiffMode
  untracked: Set<string> // working-tree changesets: new files git does not track yet
  job?: Job // a generation in progress
  now: number
  ask: AskState
  askSubmit?: string // a question waiting for register.ts to send it
  lookAt: number // the last pane focused that is not the Ask pane: what questions are about
}

export const HINT = 'click select · click again open · x close · [ ] focus · hjkl scroll · f/b page · n/p next · u view · z zoom · a ask · q close · ? help'

export function newWorkspace(label: string, root: string, rootLayer: string, width: number, height: number): WS {
  return {
    label, root, rootLayer, focus: 0, zoom: false, width, height,
    panes: [{ key: 'layer:' + rootLayer, kind: 'layer', ref: rootLayer, scrollX: 0, scrollY: 0 }],
    layers: new Map(), diffs: new Map(), sources: new Map(), files: new Map(), diffMode: 'unified',
    untracked: new Set(), now: 0, ask: newAsk(), lookAt: 0,
  }
}

// A workspace showing a generation's progress until its layers exist.
export function progressWorkspace(job: Job, width: number, height: number): WS {
  const ws = newWorkspace(job.label, job.root, 'overview', width, height)
  ws.panes = [{ key: 'gen', kind: 'gen', ref: job.key, scrollX: 0, scrollY: 0 }]
  ws.job = job
  return ws
}

export const layerPath = (root: string, id: string) => `${root}/layers/${id}.mmd`

export function setDiffText(ws: WS, path: string, text: string) {
  ws.diffs.set(path, { model: parseDiff(text), built: new Map() })
}

export function setSourceText(ws: WS, path: string, text: string) {
  ws.sources.set(path, { text, cases: isTestPath(path) ? parseCases(path, text) : undefined })
}

// ---- tests linked from a diff pane -----------------------------------------------------

type TestRef = { file: string; cases?: string[] }

// Which test files a diff pane for `path` links to, and why.
export function testRefsFor(ws: WS, path: string): { heading: string; refs: TestRef[]; empty: string; onlyChanged: boolean } {
  if (isTestPath(path)) {
    return { heading: 'Test cases changed in this file', refs: [{ file: path }], empty: 'none', onlyChanged: true }
  }
  const rel = ws.related?.[path]
  if (rel) return { heading: 'Tests related to this change', refs: rel, empty: 'none listed', onlyChanged: false }
  const changed = [...ws.files.keys()].filter(isTestPath).sort()
  return {
    heading: ws.related ? 'Tests changed in this changeset (tests.json lists none for this file)' : 'Tests changed in this changeset',
    refs: changed.map(file => ({ file })),
    empty: 'no test files change in this changeset',
    onlyChanged: true,
  }
}

function testsBlock(ws: WS, path: string): TestsBlock {
  const { heading, refs, empty, onlyChanged } = testRefsFor(ws, path)
  return {
    heading,
    empty,
    files: refs.map(r => {
      const stat = ws.files.get(r.file)
      const src = ws.sources.get(r.file)
      const diff = ws.diffs.get(r.file)
      const all = src?.cases ?? []
      const changed = changedCases(all, diff?.model)
      let cases = all
      if (r.cases?.length) cases = all.filter(c => r.cases!.some(w => caseMatches(c, w)))
      else if (onlyChanged) cases = all.filter(c => changed.has(c.name))
      cases = [...cases].sort((a, b) => Number(changed.has(b.name)) - Number(changed.has(a.name)) || a.line - b.line)
      return {
        file: r.file,
        changed: Boolean(stat),
        added: stat?.added,
        removed: stat?.removed,
        loading: !src || (Boolean(stat) && !diff),
        cases: cases.map(c => ({ name: c.name, short: c.short, line: c.line, changed: changed.has(c.name) })),
      }
    }),
  }
}

// ---- what to load ------------------------------------------------------------------------

export const missingLayers = (ws: WS) => ws.panes.filter(p => p.kind === 'layer' && !ws.layers.has(p.ref)).map(p => p.ref)

const testFilesWanted = (ws: WS) => {
  const out = new Set<string>()
  for (const p of ws.panes) if (p.kind === 'diff') for (const r of testRefsFor(ws, p.ref).refs) out.add(r.file)
  return out
}

export function missingDiffs(ws: WS): string[] {
  const want = new Set(ws.panes.filter(p => p.kind === 'diff').map(p => p.ref))
  for (const f of testFilesWanted(ws)) if (ws.files.has(f)) want.add(f)
  return [...want].filter(p => !ws.diffs.has(p))
}

export function missingSources(ws: WS): string[] {
  const want = new Set(ws.panes.filter(p => p.kind === 'src').map(p => p.ref))
  for (const f of testFilesWanted(ws)) want.add(f)
  return [...want].filter(p => !ws.sources.has(p))
}

// ---- drawing -----------------------------------------------------------------------------

export function diagramFor(ws: WS, id: string): Diagram | undefined {
  const e = ws.layers.get(id)
  if (!e?.layer) return undefined
  const maxCross = Math.max(60, Math.floor(ws.width * 0.6))
  let d = e.diagrams.get(maxCross)
  if (!d) { d = renderDiagram(e.layer, { maxCross }); e.diagrams.set(maxCross, d) }
  return d
}

function textCanvas(lines: [string, number][], w = 0): Canvas {
  const width = Math.max(w, ...lines.map(([s]) => [...s].length + 2))
  const c = blank(width, lines.length + 2, INK.TEXT)
  lines.forEach(([s, ink], i) => put(c, 1, i + 1, s, ink))
  return c
}

const HELP: [string, number][] = [
  ['Mouse', INK.TITLE],
  ['  click a node          select it (details in the pane footer)', INK.TEXT],
  ['  click it again        open its layer (▸) or its diff (±) as a new pane', INK.TEXT],
  ['  click a test link     open that test case (● changed, ○ unchanged)', INK.TEXT],
  ['  click a pane          focus it        click ✕   close it', INK.TEXT],
  ['  click ◂ tab (header)  bring a hidden pane back', INK.TEXT],
  ['', INK.TEXT],
  ['Keys (after clicking into the workspace; Esc returns to the prompt)', INK.TITLE],
  ['  h j k l / arrows      scroll the focused pane', INK.TEXT],
  ['  f / b    g / G        page down / up      top / bottom', INK.TEXT],
  ['  n / p                 next / previous changed node, or hunk in a diff', INK.TEXT],
  ['  u                     diff view: unified / side by side', INK.TEXT],
  ['  enter / o             open the selected node', INK.TEXT],
  ['  [ ]                   focus previous / next pane', INK.TEXT],
  ['  x                     close the focused pane', INK.TEXT],
  ['  z                     zoom the focused pane to full width', INK.TEXT],
  ['  + / -                 taller / shorter workspace', INK.TEXT],
  ['  ?                     this help', INK.TEXT],
  ['  q                     close the workspace (or /vr close)', INK.TEXT],
  ['  a                     ask a question about what you are looking at (Tab or a click returns)', INK.TEXT],
  ['', INK.TEXT],
  ['Colours', INK.TITLE],
  ['  NEW added   MOD modified   DEL removed   plain = unchanged   dashed dim = outside this layer', INK.TEXT],
  ['  diff: green added, red removed, brighter band = the words that changed', INK.TEXT],
]

const loadingView = (p: PaneState, title: string, what: string, err?: string): PaneView => ({
  key: p.key, title, scrollX: 0, scrollY: 0, prefWidth: 80,
  content: textCanvas([[what, INK.TITLE], [err ?? 'loading…', err ? INK.DEL : INK.MUTED]]),
})

function diffView(ws: WS, p: PaneState): PaneView {
  const d = ws.diffs.get(p.ref)
  if (!d?.model) return loadingView(p, '± ' + p.ref, `diff of ${p.ref}`, d?.error)
  const model = d.model
  const mode = p.mode ?? ws.diffMode
  const longest = Math.max(20, ...model.rows.map(r => [...r.text].length))
  const block = testsBlock(ws, p.ref)
  const view: PaneView = {
    key: p.key,
    title: `± ${p.ref}`,
    summary: `+${model.added} −${model.removed} · ${model.hunks.length} hunk${model.hunks.length === 1 ? '' : 's'} · ${mode === 'split' ? 'side by side' : 'unified'}`,
    scrollX: p.scrollX,
    scrollY: p.scrollY,
    prefWidth: mode === 'split' ? Math.min(2 * longest + 20, 220) : Math.min(longest + 18, 160),
  }
  view.build = (w) => {
    const sig = `${mode}|${w}|${JSON.stringify(block)}`
    let built = d.built!.get(sig)
    if (!built) {
      built = buildDiffPane({ path: p.ref, model, mode, width: w, tests: block })
      if (d.built!.size > 8) d.built!.clear()
      d.built!.set(sig, built)
    }
    p.hunkRows = built.rendered.hunkRows.map(r => r + built!.blockRows)
    if (p.anchor !== undefined) {
      const row = rowForNewLine(model, p.anchor)
      if (row !== undefined) { p.scrollY = Math.max(0, built.blockRows + built.rendered.rowOf[row]! - 2); view.scrollY = p.scrollY }
      p.anchor = undefined
    }
    view.footer = `row ${p.scrollY + 1} of ${built.canvas.h} · n/p hunk · u view · f/b page · g/G ends`
    return { content: built.canvas, links: built.links }
  }
  return view
}

function srcView(ws: WS, p: PaneState): PaneView {
  const s = ws.sources.get(p.ref)
  if (s?.text === undefined) return loadingView(p, '▤ ' + p.ref, p.ref, s?.error)
  if (p.anchor !== undefined) {
    const at = p.anchor
    const c = s.cases?.find(k => at >= k.line && at <= k.end)
    p.mark = c ? [c.line, c.end] : [at, at]
    p.scrollY = Math.max(0, at - 3)
    p.anchor = undefined
  }
  const content = renderSource(s.text, p.mark?.[0], p.mark?.[1])
  const c = p.mark ? s.cases?.find(k => k.line === p.mark![0]) : undefined
  const head = ws.changeset?.head ?? 'working tree'
  return {
    key: p.key, title: `▤ ${p.ref}`, content, scrollX: p.scrollX, scrollY: p.scrollY,
    summary: `${ws.files.has(p.ref) ? 'changed' : 'unchanged'} in this changeset · at ${head}`,
    footer: c ? `▌ ${c.name} · lines ${c.line}–${c.end}` : `line ${p.scrollY + 1} of ${content.h}`,
    prefWidth: Math.min(content.w + 2, 140),
  }
}

function layerView(ws: WS, p: PaneState): PaneView {
  const entry = ws.layers.get(p.ref)
  if (!entry?.layer) return loadingView(p, p.ref, `layer "${p.ref}"`, entry?.error)
  const layer = entry.layer
  const d = diagramFor(ws, p.ref)!
  const changed = layer.nodes.filter(n => isChanged(n.status)).length
  const sel = layer.nodes.find(n => n.id === p.selected)
  let footer: string
  if (layer.errors.length) footer = `⚠ ${layer.errors.length} parse error(s): line ${layer.errors[0]!.line}: ${layer.errors[0]!.message}`
  else if (sel) {
    const open = sel.target ? (sel.target.startsWith('diff:') ? '  · click again: diff' : '  · click again: open layer') : '  · no deeper layer'
    footer = `▸ ${sel.label.replace(/\n/g, ' ')}${sel.desc ? ' — ' + sel.desc : ''}${open}`
  } else footer = `${changed} of ${layer.nodes.length} changed · click a node`
  const title = `${layer.title ?? p.ref}${changed ? ` · ${changed} changed` : ''}`
  return {
    key: p.key, title, summary: layer.summary, footer, content: d.canvas, nodes: d.nodes,
    selected: p.selected, scrollX: p.scrollX, scrollY: p.scrollY, prefWidth: d.canvas.w + 2,
  }
}

const PROGRESS_INK = { title: INK.TITLE, text: INK.TEXT, muted: INK.MUTED, error: INK.DEL } as const

// ---- what the reviewer is looking at -------------------------------------------------------

function paneDescription(ws: WS, p: PaneState): string {
  if (p.kind === 'layer') {
    const l = ws.layers.get(p.ref)?.layer
    return `layer "${p.ref}"${l?.title ? ` (${l.title})` : ''}${l?.summary ? ` — ${l.summary}` : ''}`
  }
  if (p.kind === 'diff') {
    const m = ws.diffs.get(p.ref)?.model
    const rows = p.hunkRows ?? []
    let at = -1
    rows.forEach((r, i) => { if (r <= p.scrollY + 2) at = i })
    const hunk = m && at >= 0 ? m.rows[m.hunks[at]!]?.text : undefined
    return `diff of ${p.ref}${m ? ` (+${m.added} −${m.removed})` : ''}${hunk ? `, scrolled to hunk ${at + 1} of ${rows.length}: ${hunk}` : ''}`
  }
  if (p.kind === 'src') return `source of ${p.ref}${p.mark ? `, lines ${p.mark[0]}–${p.mark[1]} marked` : ''}`
  return p.kind
}

export function focusOf(ws: WS): Focus {
  const cs = ws.changeset
  const review = cs ? `${ws.label} (git diff ${cs.base}..${cs.head ?? 'working tree'}) in ${cs.repo}` : ws.label
  const idx = ws.panes[ws.focus]?.kind === 'ask' ? ws.lookAt : ws.focus
  const p = ws.panes[idx]
  const f: Focus = { review, others: [], cache: cs ? ws.root : undefined }
  if (p && p.kind !== 'ask' && p.kind !== 'help' && p.kind !== 'gen') f.pane = paneDescription(ws, p)
  if (p?.kind === 'layer' && p.selected) {
    const n = ws.layers.get(p.ref)?.layer?.nodes.find(x => x.id === p.selected)
    if (n) {
      const where = n.target?.startsWith('layer:') ? `opens layer "${n.target.slice(6)}"` : n.target ? `file ${n.target.replace(/^(diff|src):/, '')}` : ''
      f.selected = [`box "${n.label.replace(/\n/g, ' ')}" [${n.status}]`, n.desc, where].filter(Boolean).join(' — ')
    }
  }
  f.others = ws.panes.filter((q, i) => i !== idx && q.kind !== 'ask' && q.kind !== 'help' && q.kind !== 'gen').map(q => paneDescription(ws, q).split(' — ')[0]!)
  return f
}

function askView(ws: WS, p: PaneState): PaneView {
  const changed = [...ws.files.keys()]
  const view: PaneView = {
    key: p.key, title: 'Ask', scrollX: 0, scrollY: p.scrollY,
    summary: `about: ${shortAbout(focusOf(ws))}`, prefWidth: 70,
  }
  view.build = (w) => {
    const r = renderAsk(ws.ask, w, resolverFor(changed))
    view.footer = ws.ask.pending ? '… answering' : draftLine(ws.ask, w - 2)
    return { content: r.canvas, links: r.links }
  }
  return view
}

function paneView(ws: WS, p: PaneState): PaneView {
  if (p.kind === 'ask') return askView(ws, p)
  if (p.kind === 'gen') {
    const lines = ws.job ? progressLines(ws.job, ws.now, Math.max(4, ws.height - 14)) : [['no generation', 'muted'] as const]
    const content = textCanvas(lines.map(([t, k]) => [t, PROGRESS_INK[k]] as [string, number]), Math.max(60, ws.width - 4))
    return {
      key: p.key, title: 'Generating the review', content, scrollX: 0, scrollY: 0,
      summary: 'Agents read the code; the workspace opens when the layers are ready. Stop them from /tasks.',
      footer: 'architecture is cached per commit and reused by later reviews', prefWidth: ws.width,
    }
  }
  if (p.kind === 'help') {
    const content = textCanvas(HELP)
    return { key: p.key, title: 'Help', content, scrollX: p.scrollX, scrollY: p.scrollY, prefWidth: content.w + 2 }
  }
  if (p.kind === 'diff') return diffView(ws, p)
  if (p.kind === 'src') return srcView(ws, p)
  return layerView(ws, p)
}

export function frame(ws: WS): FrameOutput {
  const header = `visual-reviewer · ${ws.label}${ws.message ? ' · ' + ws.message : ''}`
  return composeFrame({
    width: ws.width, height: ws.height, header, hint: HINT,
    panes: ws.panes.map(p => paneView(ws, p)), focus: ws.focus, zoom: ws.zoom,
  })
}

// ---- reducers ------------------------------------------------------------------------

const clampFocus = (ws: WS) => { ws.focus = Math.max(0, Math.min(ws.focus, ws.panes.length - 1)) }

// target: "layer:<id>", "diff:<path>[#L<n>]", "src:<path>[#L<n>]"
export function openTarget(ws: WS, from: number, target: string) {
  const [kind, ...rest] = target.split(':')
  let ref = rest.join(':')
  let anchor: number | undefined
  const m = /^(.*)#L(\d+)$/.exec(ref)
  if (m) { ref = m[1]!; anchor = Number(m[2]) }
  if (!ref || (kind !== 'layer' && kind !== 'diff' && kind !== 'src')) { ws.message = `unknown target "${target}"`; return }
  const key = `${kind}:${ref}`
  ws.zoom = false
  const at = ws.panes.findIndex(p => p.key === key)
  if (at >= 0) {
    ws.focus = at
    if (anchor !== undefined) ws.panes[at]!.anchor = anchor
    return
  }
  const pane: PaneState = { key, kind: kind as PaneKind, ref, scrollX: 0, scrollY: 0 }
  if (anchor !== undefined) pane.anchor = anchor
  ws.panes.splice(from + 1, 0, pane)
  ws.focus = from + 1
}

export function selectedNode(ws: WS, pi: number) {
  const p = ws.panes[pi]
  if (!p || p.kind !== 'layer') return undefined
  return ws.layers.get(p.ref)?.layer?.nodes.find(n => n.id === p.selected)
}

export function openSelected(ws: WS, pi: number) {
  const n = selectedNode(ws, pi)
  if (!n) { ws.message = 'select a node first'; return }
  if (!n.target) { ws.message = `"${n.label.split('\n')[0]}" has no deeper layer`; return }
  openTarget(ws, pi, n.target)
}

export function closePane(ws: WS, pi: number) {
  if (ws.panes.length <= 1) { ws.message = 'the last pane stays open'; return }
  ws.panes.splice(pi, 1)
  if (ws.focus >= pi) ws.focus--
  clampFocus(ws)
  if (ws.panes.length === 1) ws.zoom = false
}

export function setMode(ws: WS, pi: number, mode: DiffMode) {
  const p = ws.panes[pi]
  if (!p || p.kind !== 'diff') return
  // keep roughly the same place in the file across the switch
  const ratio = p.scrollY / Math.max(1, (frame(ws).viewports[pi]?.maxY ?? 0) || 1)
  p.mode = mode
  ws.diffMode = mode
  const maxY = frame(ws).viewports[pi]?.maxY ?? 0
  p.scrollY = Math.round(ratio * maxY)
}

export function clickRegion(ws: WS, kind: number, pi: number, id: string) {
  ws.message = undefined
  if (pi < 0 || pi >= ws.panes.length) return
  if (kind === Hit.Close) return closePane(ws, pi)
  ws.focus = pi
  if (ws.panes[pi]?.kind !== 'ask') ws.lookAt = pi
  if (kind === Hit.Tab) { ws.zoom = false; return }
  if (kind === Hit.Link) {
    if (id === 'mode:split' || id === 'mode:unified') return setMode(ws, pi, id === 'mode:split' ? 'split' : 'unified')
    return openTarget(ws, pi, id)
  }
  if (kind === Hit.Node) {
    const p = ws.panes[pi]!
    if (p.selected === id) openSelected(ws, pi)
    else p.selected = id
  }
}

function stepHunk(ws: WS, pi: number, dir: 1 | -1) {
  const p = ws.panes[pi]!
  frame(ws) // refreshes hunkRows for the current width and mode
  const rows = p.hunkRows ?? []
  const at = p.scrollY
  const next = dir > 0 ? rows.find(r => r > at) : [...rows].reverse().find(r => r < at)
  if (next === undefined) { ws.message = dir > 0 ? 'last hunk' : 'first hunk'; return }
  p.scrollY = next
  scroll(ws, pi, 0, 0) // clamp
}

export function stepSelection(ws: WS, pi: number, dir: 1 | -1) {
  const p = ws.panes[pi]
  if (p?.kind === 'diff') return stepHunk(ws, pi, dir)
  const layer = p && p.kind === 'layer' ? ws.layers.get(p.ref)?.layer : undefined
  if (!p || !layer) return
  const d = diagramFor(ws, p.ref)!
  // reading order: by rank, then position; changed nodes only, else all
  const order = [...d.layout.boxes].sort((a, b) => a.y - b.y || a.x - b.x).map(b => b.id)
  const changed = order.filter(id => isChanged(layer.nodes.find(n => n.id === id)!.status))
  const list = changed.length ? changed : order
  const i = p.selected ? list.indexOf(p.selected) : -1
  p.selected = list[(i + dir + list.length) % list.length]
  // keep the selection on screen
  const b = d.layout.byId.get(p.selected!)!
  const vp = frame(ws).viewports[pi]
  if (vp) {
    if (b.x < p.scrollX || b.x + b.w > p.scrollX + vp.w) p.scrollX = Math.max(0, Math.min(vp.maxX, b.x - 4))
    if (b.y < p.scrollY || b.y + b.h > p.scrollY + vp.h) p.scrollY = Math.max(0, Math.min(vp.maxY, b.y - 2))
  }
}

export function scroll(ws: WS, pi: number, dx: number, dy: number) {
  const p = ws.panes[pi]
  if (!p) return
  const vp = frame(ws).viewports[pi]
  const maxX = vp?.maxX ?? 0, maxY = vp?.maxY ?? 0
  p.scrollX = Math.max(0, Math.min(maxX, p.scrollX + dx))
  p.scrollY = Math.max(0, Math.min(maxY, p.scrollY + dy))
}

// Opens the Ask pane (or focuses it), remembering what the reviewer was looking at.
export function openAsk(ws: WS) {
  if (ws.panes[ws.focus]?.kind !== 'ask') ws.lookAt = ws.focus
  let at = ws.panes.findIndex(p => p.kind === 'ask')
  if (at < 0) { ws.panes.push({ key: 'ask', kind: 'ask', ref: 'ask', scrollX: 0, scrollY: 1e9 }); at = ws.panes.length - 1 }
  ws.focus = at
  ws.zoom = false
}

// Queues the draft as a question; register.ts sends it.
export function submitQuestion(ws: WS) {
  const q = ws.ask.draft.trim()
  if (!q || ws.ask.pending) { if (ws.ask.pending) ws.message = 'still answering the last question'; return }
  ws.ask.history.push({ q, about: shortAbout(focusOf(ws)) })
  ws.ask.draft = ''
  ws.ask.cursor = 0
  ws.askSubmit = q
  const p = ws.panes.find(x => x.kind === 'ask')
  if (p) p.scrollY = 1e9
}

export function toggleHelp(ws: WS) {
  const at = ws.panes.findIndex(p => p.kind === 'help')
  if (at >= 0) closePane(ws, at)
  else { ws.panes.push({ key: 'help', kind: 'help', ref: 'help', scrollX: 0, scrollY: 0 }); ws.focus = ws.panes.length - 1 }
}

const pageOf = (ws: WS, pi: number) => Math.max(1, (frame(ws).viewports[pi]?.h ?? 10) - 2)

// Returns true when the key did something.
export function handleKey(ws: WS, key: string, ctrl = false): boolean {
  ws.message = undefined
  const f = ws.focus
  if (ws.panes[f]?.kind === 'ask') {
    const r = editDraft(ws.ask, key, ctrl)
    if (r === 'submit') { submitQuestion(ws); return true }
    if (r === 'edit') return true
    if (key === 'up') { scroll(ws, f, 0, -3); return true }
    if (key === 'down') { scroll(ws, f, 0, 3); return true }
    if (key === 'pageup') { scroll(ws, f, 0, -pageOf(ws, f)); return true }
    if (key === 'pagedown') { scroll(ws, f, 0, pageOf(ws, f)); return true }
    if (key === 'tab') { ws.focus = ws.lookAt; return true }
    return false
  }
  if (key === 'a') { openAsk(ws); return true }
  switch (key) {
    case 'h': case 'left': scroll(ws, f, -6, 0); return true
    case 'l': case 'right': scroll(ws, f, 6, 0); return true
    case 'k': case 'up': scroll(ws, f, 0, -3); return true
    case 'j': case 'down': scroll(ws, f, 0, 3); return true
    case 'f': case ' ': case 'space': case 'pagedown': scroll(ws, f, 0, pageOf(ws, f)); return true
    case 'b': case 'pageup': scroll(ws, f, 0, -pageOf(ws, f)); return true
    case 'g': case 'home': scroll(ws, f, 0, -1e9); return true
    case 'G': case 'end': scroll(ws, f, 0, 1e9); return true
    case 'n': stepSelection(ws, f, 1); return true
    case 'p': stepSelection(ws, f, -1); return true
    case 'u': {
      const p = ws.panes[f]
      if (p?.kind !== 'diff') { ws.message = 'u switches a diff pane between unified and side by side'; return true }
      setMode(ws, f, (p.mode ?? ws.diffMode) === 'split' ? 'unified' : 'split')
      return true
    }
    case 'return': case 'enter': case 'o': openSelected(ws, f); return true
    case '[': ws.focus = Math.max(0, f - 1); return true
    case ']': ws.focus = Math.min(ws.panes.length - 1, f + 1); return true
    case 'x': closePane(ws, f); return true
    case 'z': ws.zoom = !ws.zoom; return true
    case '+': case '=': ws.height = Math.min(200, ws.height + 4); return true
    case '-': ws.height = Math.max(12, ws.height - 4); return true
    case '?': toggleHelp(ws); return true
  }
  return false
}
