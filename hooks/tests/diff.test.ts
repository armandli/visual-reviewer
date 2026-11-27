import { expect, test } from 'claude-code/testing'
import { parseDiff, renderSplit, renderUnified, rowForNewLine, wordSpan } from '../lib/diffmodel.ts'
import { buildDiffPane, renderSource } from '../lib/diffpane.ts'
import { toText } from '../lib/canvas.ts'
import { changedCases, isTestPath, parseCases, parseTestsJson } from '../lib/tests.ts'
import { Hit } from '../lib/frame.ts'
import { INK } from '../lib/palette.ts'
import { clickRegion, frame, handleKey, newWorkspace, setDiffText, setSourceText, testRefsFor } from '../lib/workspace.ts'

const DIFF = `diff --git a/src/a.cpp b/src/a.cpp
index 111..222 100644
--- a/src/a.cpp
+++ b/src/a.cpp
@@ -1,4 +1,5 @@ int main()
 int a = 1;
-int b = 2;
+int b = 3;
+int c = 4;
 return a;
@@ -20,2 +21,2 @@
-old tail
+new tail
`

test('diff model: line numbers, pairing, hunks; git headers hidden', () => {
  const m = parseDiff(DIFF)
  expect(m.added).toBe(3)
  expect(m.removed).toBe(2)
  expect(m.hunks.length).toBe(2)
  expect(m.rows.some(r => r.text.startsWith('index'))).toBe(false)
  const del = m.rows.find(r => r.k === 'del')!
  expect(del.old).toBe(2)
  expect(m.rows[del.pair!]!.text).toBe('int b = 3;')
  expect(m.rows.find(r => r.text === 'int c = 4;')!.new).toBe(3)
  expect(m.rows[rowForNewLine(m, 21)!]!.text).toBe('old tail')
})

test('word span lights only what changed', () => {
  expect(wordSpan('int b = 2;', 'int b = 3;')).toEqual({ start: 8, endA: 9, endB: 9 })
  expect(wordSpan('completely', 'different!')).toBe(null)
})

test('unified and side-by-side views', () => {
  const m = parseDiff(DIFF)
  const u = toText(renderUnified(m).canvas)
  expect(u).toContain('-int b = 2;')
  expect(u).toContain('+int b = 3;')
  const r = renderUnified(m)
  const y = m.rows.findIndex(x => x.text === 'int b = 3;')
  const x = r.canvas.ch.slice(y * r.canvas.w, (y + 1) * r.canvas.w).join('').indexOf('3')
  expect(r.canvas.ink[y * r.canvas.w + x]).toBe(INK.ADD_WORD)
  const s = renderSplit(m, 80)
  expect(s.canvas.w).toBe(80)
  const lines = toText(s.canvas).split('\n')
  const pairLine = lines.find(l => l.includes('int b = 2;'))!
  expect(pairLine).toContain('int b = 3;') // replaced lines sit side by side
  expect(lines.some(l => l.includes('╱') && l.includes('int c = 4;'))).toBe(true) // added-only row
  expect(s.hunkRows.length).toBe(2)
})

test('test paths across C++, Python and JavaScript', () => {
  for (const p of ['jfsh/tests/modules_test.cpp', 'pkg/test_io.py', 'a/b_test.py', 'web/x.test.ts', 'web/__tests__/y.js', 'src/foo.spec.tsx'])
    expect(isTestPath(p)).toBe(true)
  for (const p of ['src/modules/zutil.cpp', 'python/jeff/eval/metrics.py', 'web/contest.ts'])
    expect(isTestPath(p)).toBe(false)
})

test('test cases: gtest, pytest classes, jest describe', () => {
  const cpp = parseCases('t.cpp', 'TEST(Mod, A) {\n  x();\n}\n\nTEST_F(Fix, B) {\n}\n')
  expect(cpp.map(c => `${c.name}@${c.line}-${c.end}`)).toEqual(['Mod.A@1-4', 'Fix.B@5-6'])
  const py = parseCases('test_x.py', 'def test_top():\n  pass\nclass TestThing:\n  def test_one(self):\n    pass\ndef helper():\n  pass\n')
  expect(py.map(c => c.name)).toEqual(['test_top', 'TestThing.test_one'])
  const js = parseCases('a.test.ts', "describe('store', () => {\n  it('saves', () => {})\n  test('loads', () => {})\n})\nit('top', () => {})\n")
  expect(js.map(c => c.name)).toEqual(['store › saves', 'store › loads', 'top'])
})

test('changed cases come from the diff', () => {
  const cases = parseCases('t.cpp', 'TEST(S, A) {\n}\nTEST(S, B) {\n  y();\n}\n')
  const m = parseDiff('@@ -3,3 +3,4 @@\n TEST(S, B) {\n+  z();\n   y();\n }\n')
  expect([...changedCases(cases, m)]).toEqual(['S.B'])
})

test('tests.json is validated', () => {
  const r = parseTestsJson('{"related":{"src/a.cpp":[{"file":"t/a_test.cpp","cases":["S.A",3]},{"nofile":1}]}}')!
  expect(r['src/a.cpp']).toEqual([{ file: 't/a_test.cpp', cases: ['S.A'] }])
  expect(parseTestsJson('not json')).toBe(undefined)
})

test('diff pane: tests block of links above the diff', () => {
  const m = parseDiff(DIFF)
  const pane = buildDiffPane({
    path: 'src/a.cpp', model: m, mode: 'unified', width: 70,
    tests: { heading: 'Tests related to this change', files: [
      { file: 't/a_test.cpp', changed: true, added: 5, removed: 1, cases: [
        { name: 'S.A', short: 'A', line: 3, changed: true }, { name: 'S.B', short: 'B', line: 9, changed: false }] },
    ] },
  })
  const ids = pane.links.map(l => l.id)
  expect(ids).toContain('mode:split')
  expect(ids).toContain('diff:t/a_test.cpp')
  expect(ids).toContain('diff:t/a_test.cpp#L3') // changed case -> its diff
  expect(ids).toContain('src:t/a_test.cpp#L9') // unchanged case -> its source
  expect(toText(pane.canvas)).toContain('● A')
  expect(pane.canvas.h).toBe(pane.blockRows + m.rows.length)
})

test('source view marks a case', () => {
  const c = renderSource('a\nb\nc\nd', 2, 3)
  const t = toText(c).split('\n')
  expect(t[1]).toContain('▌ b')
  expect(t[0]).toContain('│ a')
})

function jeffLike() {
  const ws = newWorkspace('t', '/r', 'overview', 200, 50)
  ws.changeset = { repo: '/r', base: 'a', head: 'b' }
  ws.files.set('src/a.cpp', { added: 3, removed: 2 })
  ws.files.set('t/a_test.cpp', { added: 1, removed: 0 })
  setDiffText(ws, 'src/a.cpp', DIFF)
  setDiffText(ws, 't/a_test.cpp', '@@ -3,3 +3,4 @@\n TEST(S, B) {\n+  z();\n   y();\n }\n')
  setSourceText(ws, 't/a_test.cpp', 'TEST(S, A) {\n}\nTEST(S, B) {\n  z();\n  y();\n}\n')
  return ws
}

test('without tests.json a diff pane lists the changed tests and their changed cases', () => {
  const ws = jeffLike()
  expect(testRefsFor(ws, 'src/a.cpp').refs.map(r => r.file)).toEqual(['t/a_test.cpp'])
  ws.panes.push({ key: 'diff:src/a.cpp', kind: 'diff', ref: 'src/a.cpp', scrollX: 0, scrollY: 0 })
  ws.focus = 1
  const f = frame(ws)
  const links = f.regions.filter(r => r[4] === Hit.Link).map(r => r[6])
  expect(links).toContain('diff:t/a_test.cpp#L3')
  expect(links).not.toContain('src:t/a_test.cpp#L1') // S.A did not change
})

test('clicking a test case opens its diff scrolled to the case; u toggles the view; n jumps hunks', () => {
  const ws = jeffLike()
  ws.height = 12 // short enough that the diff scrolls
  ws.panes.push({ key: 'diff:src/a.cpp', kind: 'diff', ref: 'src/a.cpp', scrollX: 0, scrollY: 0 })
  ws.focus = 1
  clickRegion(ws, Hit.Link, 1, 'diff:t/a_test.cpp#L3')
  expect(ws.panes.map(p => p.key)).toEqual(['layer:overview', 'diff:src/a.cpp', 'diff:t/a_test.cpp'])
  frame(ws)
  expect(ws.panes[2]!.anchor).toBe(undefined) // consumed while drawing
  ws.focus = 1
  handleKey(ws, 'u')
  expect(ws.panes[1]!.mode).toBe('split')
  expect(JSON.stringify(frame(ws).regions)).toContain('mode:unified')
  handleKey(ws, 'u')
  handleKey(ws, 'g')
  handleKey(ws, 'n')
  const first = ws.panes[1]!.scrollY
  handleKey(ws, 'n')
  expect(ws.panes[1]!.scrollY).toBeGreaterThan(first)
  // an unchanged case opens the source with the case marked
  clickRegion(ws, Hit.Link, 1, 'src:t/a_test.cpp#L1')
  frame(ws)
  const src = ws.panes.find(p => p.kind === 'src')!
  expect(src.mark).toEqual([1, 2])
})
