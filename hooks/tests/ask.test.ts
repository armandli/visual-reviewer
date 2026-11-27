import { expect, test } from 'claude-code/testing'
import { answerPrompt, draftLine, editDraft, findLinks, newAsk, promptContext, renderAsk, resolverFor } from '../lib/ask.ts'
import { toText } from '../lib/canvas.ts'
import { Hit } from '../lib/frame.ts'
import { parseLayer } from '../lib/mermaid.ts'
import { clickRegion, focusOf, frame, handleKey, newWorkspace, setDiffText } from '../lib/workspace.ts'

test('draft line: typing, paste, cursor moves, word and line deletes, submit', () => {
  const s = newAsk()
  for (const k of ['w', 'h', 'y', 'space']) editDraft(s, k)
  expect(editDraft(s, 'this change?')).toBe('edit') // pasted text arrives as one string
  expect(s.draft).toBe('why this change?')
  editDraft(s, 'home'); editDraft(s, 'right'); editDraft(s, 'right'); editDraft(s, 'right')
  editDraft(s, 'w', true) // ctrl+w deletes the word before the cursor
  expect(s.draft).toBe(' this change?')
  editDraft(s, 'end'); editDraft(s, 'backspace')
  expect(s.draft).toBe(' this change')
  expect(editDraft(s, 'pageup')).toBe('pass')
  expect(editDraft(s, 'return')).toBe('submit')
  editDraft(s, 'u', true)
  expect(s.draft).toBe('')
  expect(editDraft(s, 'return')).toBe('edit') // nothing to send
})

test('draft line shows the end that holds the caret', () => {
  const s = newAsk()
  editDraft(s, 'a'.repeat(50))
  const line = draftLine(s, 20)
  expect(line.startsWith('› ')).toBe(true)
  expect(line.endsWith('▏')).toBe(true)
  expect([...line].length).toBeLessThanOrEqual(22)
})

test('file references resolve to changed files (by unique name) or sources', () => {
  const resolve = resolverFor(['jfsh/src/modules/zutil.cpp', 'jfsh/src/a/x.h', 'jfsh/src/b/x.h'])
  const ids = (line: string) => findLinks(line, resolve).map(l => l.id)
  expect(ids('see `zutil.cpp:1081` and modules/zutil.cpp')).toEqual(['diff:jfsh/src/modules/zutil.cpp#L1081', 'diff:jfsh/src/modules/zutil.cpp'])
  expect(ids('x.h is ambiguous')).toEqual([])
  expect(ids('unchanged jfsh/src/core/params.cpp:40-52')).toEqual(['src:jfsh/src/core/params.cpp#L40'])
  expect(ids('version 1.2 and e.g. and foo.bar')).toEqual([])
})

test('answers draw as text with links, code and bullets', () => {
  const s = newAsk()
  s.history.push({ q: 'why?', about: 'box module.cpp', a: 'Because zsh does.\n\n- see `zutil.cpp:12`\n```\nint x;\n```' })
  s.pending = { calls: 2, last: 'Read zutil.cpp' }
  const r = renderAsk(s, 60, resolverFor(['src/zutil.cpp']))
  const t = toText(r.canvas)
  expect(t).toContain('› why?')
  expect(t).toContain('about: box module.cpp')
  expect(t).toContain('- see `zutil.cpp:12`')
  expect(t).toContain('│ int x;')
  expect(t).toContain('thinking · 2 lookups · Read zutil.cpp')
  expect(r.links.map(l => l.id)).toEqual(['diff:src/zutil.cpp#L12', 'diff:src/zutil.cpp']) // the answer's, then the progress line's
})

const LAYER = `%% @layer overview
%% @title Overview
flowchart TB
  mod["module.cpp"]:::modified
  %% @desc mod zmodload as zsh
  click mod "diff:src/module.cpp"`

function reviewWs() {
  const ws = newWorkspace('commit abc', '/r/.visual-review/commit-abc', 'overview', 180, 40)
  ws.changeset = { repo: '/r', base: 'abc^', head: 'abc' }
  ws.files.set('src/module.cpp', { added: 3, removed: 1 })
  ws.layers.set('overview', { layer: parseLayer(LAYER), diagrams: new Map() })
  setDiffText(ws, 'src/module.cpp', '@@ -1,2 +1,3 @@ void load()\n a\n+b\n c\n')
  return ws
}

test('the focus names the review, the pane and the selected box', () => {
  const ws = reviewWs()
  clickRegion(ws, Hit.Node, 0, 'mod')
  const ctx = promptContext(focusOf(ws))
  expect(ctx).toContain('commit abc (git diff abc^..abc) in /r')
  expect(ctx).toContain('layer "overview" (Overview)')
  expect(ctx).toContain('box "module.cpp" [modified] — zmodload as zsh — file src/module.cpp')
})

test('a opens Ask; keys type instead of navigating; Enter queues the question about what was in view', () => {
  const ws = reviewWs()
  clickRegion(ws, Hit.Node, 0, 'mod')
  handleKey(ws, 'a')
  expect(ws.panes[ws.focus]!.kind).toBe('ask')
  for (const k of ['x', 'q', 'n']) handleKey(ws, k) // would close / step if not typing
  expect(ws.panes.length).toBe(2)
  expect(ws.ask.draft).toBe('xqn')
  handleKey(ws, 'u', true)
  handleKey(ws, 'why is this needed?')
  handleKey(ws, 'return')
  expect(ws.askSubmit).toBe('why is this needed?')
  expect(ws.ask.history[0]!.about).toBe('box "module.cpp" [modified]')
  // the prompt the answerer gets says what was in view, though Ask has the focus
  const p = answerPrompt(focusOf(ws), 'why is this needed?', [])
  expect(p).toContain('Selected box: box "module.cpp"')
  expect(p).toContain('Their question: why is this needed?')
  // the pane footer is the input line; Tab goes back to the pane looked at
  expect(JSON.stringify(frame(ws).canvas.ch.join(''))).toContain('› ▏')
  handleKey(ws, 'tab')
  expect(ws.panes[ws.focus]!.kind).toBe('layer')
})
