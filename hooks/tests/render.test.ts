import { expect, test } from 'claude-code/testing'
import { parseLayer } from '../lib/mermaid.ts'
import { renderDiagram } from '../lib/diagram.ts'
import { toText } from '../lib/canvas.ts'
import { composeFrame, chooseVisible, fitBudget, Hit } from '../lib/frame.ts'
import { wrap } from '../lib/layout.ts'
import { clickRegion, handleKey, newWorkspace, frame } from '../lib/workspace.ts'

const OVERVIEW = `
%% @layer overview
%% @summary Adds token rotation
flowchart TB
  api["api"]:::modified
  auth["auth"]:::added
  db[db]
  old(["legacy"]):::removed
  api -->|uses| auth
  auth --> db
  old -.-> db
  %% @desc auth new rotation
  click auth "layer:auth"
`

test('parser reads nodes, edges, classes, clicks and metadata', () => {
  const l = parseLayer(OVERVIEW)
  expect(l.errors).toEqual([])
  expect(l.summary).toBe('Adds token rotation')
  expect(l.nodes.map(n => `${n.id}:${n.status}`)).toEqual(['api:modified', 'auth:added', 'db:unchanged', 'old:removed'])
  expect(l.edges.map(e => `${e.from}>${e.to}:${e.style}:${e.label ?? ''}`)).toEqual(['api>auth:solid:uses', 'auth>db:solid:', 'old>db:dotted:'])
  expect(l.nodes[1]!.desc).toBe('new rotation')
  expect(l.nodes[1]!.target).toBe('layer:auth')
})

test('parser handles chains, & groups, <br/> and reports bad lines', () => {
  const l = parseLayer('flowchart LR\n a & b --> c["x<br/>y"] --- d\n ??? nonsense')
  expect(l.dir).toBe('LR')
  expect(l.edges.length).toBe(3)
  expect(l.nodes.find(n => n.id === 'c')!.label).toBe('x\ny')
  expect(l.edges[2]!.arrow).toBe(false)
  expect(l.errors.length).toBe(1)
  expect(l.errors[0]!.line).toBe(3)
})

test('diagram draws boxes, tags, arrows and routes every edge', () => {
  const d = renderDiagram(parseLayer(OVERVIEW))
  const text = toText(d.canvas)
  expect(text).toContain('MOD')
  expect(text).toContain('NEW')
  expect(text).toContain('DEL')
  expect(text).toContain('▼')
  expect(text).toContain('uses')
  expect(d.routes.every(r => r.ok)).toBe(true)
  // boxes never overlap
  for (const a of d.nodes) for (const b of d.nodes) {
    if (a === b) continue
    const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y
    expect(apart).toBe(true)
  }
})

test('invisible links shape ranks but draw nothing', () => {
  const l = parseLayer('flowchart TB\n a --> b\n b ~~~ c')
  expect(l.edges[1]!.style).toBe('invisible')
  const d = renderDiagram(l)
  expect(d.layout.byId.get('c')!.rank).toBe(2)
  expect(d.routes.length).toBe(1)
})

test('cycles and isolated nodes still lay out', () => {
  const d = renderDiagram(parseLayer('flowchart TB\n a --> b\n b --> c\n c --> a\n lone'))
  expect(d.nodes.length).toBe(4)
  expect(d.routes.every(r => r.ok)).toBe(true)
})

test('frame keeps the focused pane visible and turns the rest into tabs', () => {
  expect(chooseVisible([40, 40, 40, 40], 3, 100, false)).toEqual([2, 3])
  expect(chooseVisible([40, 40, 40], 0, 100, false)).toEqual([0, 1])
  expect(chooseVisible([40, 40, 40], 1, 200, true)).toEqual([1])
  const d = renderDiagram(parseLayer(OVERVIEW))
  const pane = (k: string) => ({ key: k, title: k, content: d.canvas, nodes: d.nodes, scrollX: 0, scrollY: 0 })
  const f = composeFrame({ width: 90, height: 30, header: 'vr', hint: '', panes: [pane('a'), pane('b'), pane('c')], focus: 2, zoom: false })
  expect(f.visible).toEqual([1, 2])
  expect(f.regions.some(r => r[4] === Hit.Tab && r[6] === 'a')).toBe(true)
  expect(f.regions.filter(r => r[4] === Hit.Close).length).toBe(2)
})

test('click selects, click again opens the child layer, x closes it', () => {
  const ws = newWorkspace('t', '/r', 'overview', 160, 40)
  ws.layers.set('overview', { layer: parseLayer(OVERVIEW), diagrams: new Map() })
  clickRegion(ws, Hit.Node, 0, 'auth')
  expect(ws.panes[0]!.selected).toBe('auth')
  expect(ws.panes.length).toBe(1)
  clickRegion(ws, Hit.Node, 0, 'auth')
  expect(ws.panes.map(p => p.key)).toEqual(['layer:overview', 'layer:auth'])
  expect(ws.focus).toBe(1)
  handleKey(ws, 'x')
  expect(ws.panes.length).toBe(1)
  // a node with no target explains itself
  clickRegion(ws, Hit.Node, 0, 'db')
  clickRegion(ws, Hit.Node, 0, 'db')
  expect(ws.message).toContain('no deeper layer')
  expect(frame(ws).canvas.w).toBe(160)
})

test('n walks changed nodes only', () => {
  const ws = newWorkspace('t', '/r', 'overview', 160, 40)
  ws.layers.set('overview', { layer: parseLayer(OVERVIEW), diagrams: new Map() })
  const seen = new Set<string>()
  for (let i = 0; i < 6; i++) { handleKey(ws, 'n'); seen.add(ws.panes[0]!.selected!) }
  expect([...seen].sort()).toEqual(['api', 'auth', 'old'])
})

test('a slice near the tree cap sheds word highlights, then colour', () => {
  const row = 'ab'.repeat(500)
  const inks = '01'.repeat(500)
  const sl = { key: 'k', rows: [row, row], inks: [inks, inks], regions: [], width: 1000, height: 2 }
  expect(fitBudget(sl, [false, false], [], 1e9)).toBe(sl)
  const out = fitBudget(sl, [false, false], [], 1000)
  expect(out.inks[0]).toBe('0'.repeat(1000))
  const words = { ...sl, inks: ['AB'.repeat(500), 'AB'.repeat(500)] } // 17/18 = word inks
  const bg = new Array(20).fill(false); bg[12] = bg[13] = true
  const swapped = fitBudget(words, bg, [[17, 12], [18, 13]], 60000)
  expect(swapped.inks[0]!.startsWith('<=')).toBe(true) // 12 and 13
})

test('long words break after a separator, not mid-name', () => {
  expect(wrap('sysopen/sysread/zsystem as zsh', 22)).toEqual(['sysopen/sysread/', 'zsystem as zsh'])
  expect(wrap('abcdefghijklmnopqrstuvwxyz', 10)).toEqual(['abcdefghij', 'klmnopqrst', 'uvwxyz'])
})
