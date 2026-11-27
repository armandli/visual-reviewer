// Content of a diff pane: a tests block of links on top, then the diff (unified or split).
// Built per viewport width, since links wrap and the split view fits the pane.

import { blank, blit, put, type Canvas } from './canvas.ts'
import { renderSplit, renderUnified, type DiffModel, type Rendered } from './diffmodel.ts'
import { strWidth } from './layout.ts'
import { INK } from './palette.ts'

export type Link = { x: number; y: number; w: number; h: number; id: string }
export type DiffMode = 'unified' | 'split'

export type TestLinkCase = { name: string; short: string; line: number; changed: boolean }
export type TestLinkFile = { file: string; changed: boolean; added?: number; removed?: number; cases: TestLinkCase[]; loading?: boolean }
export type TestsBlock = {
  heading: string // "Tests related to this change", "Test cases changed in this file", …
  files: TestLinkFile[]
  empty?: string // shown when there are no files
}

export type DiffPaneContent = { canvas: Canvas; links: Link[]; blockRows: number; rendered: Rendered }

const MAX_CASES = 60

// Flows link labels into lines no wider than `w`, recording each label's box.
class Flow {
  lines: { text: string; ink: number; x: number }[][] = [[]]
  links: Link[] = []
  private x = 0
  private cur: number // indent of the current line; wrapped lines keep it
  constructor(private w: number, indent: number) { this.x = indent; this.cur = indent }
  newline(indent = this.cur) { this.lines.push([]); this.x = indent; this.cur = indent }
  word(text: string, ink: number, id?: string) {
    const len = strWidth(text)
    if (this.x + len > this.w && this.x > this.cur) this.newline()
    const y = this.lines.length - 1
    this.lines[y]!.push({ text, ink, x: this.x })
    if (id) this.links.push({ x: this.x, y, w: len, h: 1, id })
    this.x += len + 2
  }
}

export function buildDiffPane(args: {
  path: string
  model: DiffModel
  mode: DiffMode
  width: number // viewport width of the pane
  tests: TestsBlock
}): DiffPaneContent {
  const { model, mode, tests } = args
  const vw = Math.max(30, args.width)
  const flow = new Flow(vw - 1, 1)

  // view toggle
  flow.word('view', INK.MUTED)
  flow.word(mode === 'unified' ? '◉ unified' : '○ unified', mode === 'unified' ? INK.SEL : INK.LINK, 'mode:unified')
  flow.word(mode === 'split' ? '◉ side by side' : '○ side by side', mode === 'split' ? INK.SEL : INK.LINK, 'mode:split')
  flow.word('(u)', INK.MUTED)
  flow.newline(1)

  // tests
  flow.word(tests.heading, INK.TITLE)
  if (!tests.files.length) {
    flow.newline(3)
    flow.word(tests.empty ?? 'none', INK.MUTED)
  }
  for (const f of tests.files) {
    flow.newline(3)
    const stat = f.changed ? `+${f.added ?? 0} −${f.removed ?? 0}` : 'unchanged'
    flow.word(`${f.changed ? '±' : '▤'} ${f.file}`, INK.LINK, `${f.changed ? 'diff' : 'src'}:${f.file}`)
    flow.word(stat, f.changed ? INK.MUTED : INK.MUTED)
    if (f.loading) { flow.word('reading…', INK.MUTED); continue }
    if (!f.cases.length) continue
    flow.newline(7)
    const shown = f.cases.slice(0, MAX_CASES)
    for (const c of shown) {
      const target = c.changed && f.changed ? `diff:${f.file}#L${c.line}` : `src:${f.file}#L${c.line}`
      flow.word(`${c.changed ? '●' : '○'} ${c.short}`, c.changed ? INK.ADD : INK.TEXT, target)
    }
    if (f.cases.length > shown.length) flow.word(`+${f.cases.length - shown.length} more`, INK.MUTED, `${f.changed ? 'diff' : 'src'}:${f.file}`)
  }
  flow.newline(0)

  const rendered = mode === 'split' ? renderSplit(model, vw) : renderUnified(model)
  const blockRows = flow.lines.length // last line is the rule
  const W = Math.max(vw, rendered.canvas.w)
  const c = blank(W, blockRows + rendered.canvas.h, INK.TEXT)
  flow.lines.forEach((line, y) => line.forEach(seg => put(c, seg.x, y, seg.text, seg.ink)))
  put(c, 0, blockRows - 1, '─'.repeat(vw), INK.FRAME)
  blit(c, rendered.canvas, 0, blockRows)
  return { canvas: c, links: flow.links, blockRows, rendered }
}

// A file's text with line numbers, the lines lo..hi marked.
export function renderSource(text: string, lo?: number, hi?: number): Canvas {
  const lines = text.replace(/\t/g, '    ').split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const bodyW = Math.min(240, Math.max(20, ...lines.map(l => [...l].length)))
  const c = blank(9 + bodyW, Math.max(1, lines.length), INK.TEXT)
  lines.forEach((raw, i) => {
    const n = i + 1
    const marked = lo !== undefined && hi !== undefined && n >= lo && n <= hi
    put(c, 0, i, String(n).padStart(6) + ' ', marked ? INK.SEL : INK.MUTED)
    put(c, 7, i, marked ? '▌' : '│', marked ? INK.SEL : INK.FRAME)
    const body = [...raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')]
    put(c, 9, i, body.length > bodyW ? body.slice(0, bodyW - 1).join('') + '…' : body.join(''), INK.TEXT)
  })
  return c
}
