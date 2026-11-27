import { expect, test } from 'claude-code/testing'
import { checkArch, globRe, lintLayer, loadArch, materialize, outline, statusOf, type FileChange } from '../lib/arch.ts'
import { parseLayer, serializeLayer } from '../lib/mermaid.ts'

const ARCH = {
  overview: `%% @layer overview
%% @title shop
flowchart TB
  web["web"]
  api["api"]
  db["db"]
  web --> api
  api --> db
  click api "layer:api"
  %% @covers web web/
  %% @covers db db/**/*.sql`,
  api: `%% @layer api
%% @parent overview
flowchart LR
  routes["routes"]
  auth["auth"]
  pay["payments"]:::external
  routes --> auth
  %% @covers routes api/routes/*.py
  %% @covers auth api/auth.py`,
}
const HEAD = ['web/app.js', 'web/style.css', 'db/schema/one.sql', 'api/routes/a.py', 'api/routes/b.py', 'api/auth.py', 'api/tests/test_auth.py', 'README.md']

test('globs: directories, *, **, braces', () => {
  expect(globRe('web/').test('web/x/y.js')).toBe(true)
  expect(globRe('web').test('web/app.js')).toBe(true)
  expect(globRe('web').test('webby.js')).toBe(false)
  expect(globRe('api/routes/*.py').test('api/routes/a.py')).toBe(true)
  expect(globRe('api/routes/*.py').test('api/routes/x/a.py')).toBe(false)
  expect(globRe('db/**/*.sql').test('db/schema/one.sql')).toBe(true)
  expect(globRe('db/**/*.sql').test('db/one.sql')).toBe(true)
  expect(globRe('src/*.{h,cpp}').test('src/a.cpp')).toBe(true)
})

test('status: added only when every covered file is new', () => {
  const ch = new Map<string, FileChange>([['a', { path: 'a', kind: 'A', added: 1, removed: 0 }], ['b', { path: 'b', kind: 'D', added: 0, removed: 3 }]])
  expect(statusOf(['a'], ch)).toBe('added')
  expect(statusOf(['b'], ch)).toBe('removed')
  expect(statusOf(['a', 'b'], ch)).toBe('modified')
  expect(statusOf(['a', 'c'], ch)).toBe('modified')
  expect(statusOf(['c'], ch)).toBe('unchanged')
})

test('serialize round-trips through the parser', () => {
  const l = parseLayer(ARCH.api)
  const again = parseLayer(serializeLayer(l, { covers: true }))
  expect(again.nodes.map(n => [n.id, n.status, n.covers?.join(',')])).toEqual(l.nodes.map(n => [n.id, n.status, n.covers?.join(',')]))
  expect(again.edges).toEqual(l.edges)
  expect(again.parent).toBe('overview')
})

test('check finds uncovered files and missing child layers', () => {
  const sources = HEAD.filter(f => !f.includes('tests/'))
  const ok = checkArch(loadArch(ARCH), sources)
  expect(ok.uncovered).toEqual(['README.md'])
  expect(ok.missingLayers).toEqual([])
  const broken = checkArch(loadArch({ overview: ARCH.overview }), sources)
  expect(broken.missingLayers.map(m => m.target)).toEqual(['api'])
  expect(broken.ok).toBe(false)
})

test('lint: arch layers carry no status, need covers, stay small', () => {
  expect(lintLayer('api', parseLayer(ARCH.api)).errors).toEqual([])
  const bad = lintLayer('x', parseLayer('flowchart TB\n a:::modified\n b\n click b "diff:x.py"'))
  expect(bad.errors.some(e => e.includes('no change status'))).toBe(true)
  expect(bad.errors.some(e => e.includes('click only "layer:'))).toBe(true)
  const big = 'flowchart TB\n' + Array.from({ length: 20 }, (_, i) => ` n${i}\n %% @covers n${i} f${i}`).join('\n')
  expect(lintLayer('big', parseLayer(big)).errors.some(e => e.includes('split the layer'))).toBe(true)
})

test('materialize: status from covers, notes, file layers, unmapped changes', () => {
  const changes: FileChange[] = [
    { path: 'api/routes/b.py', kind: 'M', added: 10, removed: 2 },
    { path: 'api/auth.py', kind: 'A', added: 40, removed: 0 },
    { path: 'api/tests/test_auth.py', kind: 'A', added: 30, removed: 0 },
    { path: 'tools/x.sh', kind: 'A', added: 5, removed: 0 },
  ]
  const m = materialize(loadArch(ARCH), {
    headFiles: HEAD, changes,
    notes: { summary: 'Adds auth', nodes: { 'api/auth': 'New login check', 'overview/api': 'Login added' } },
  })
  const ov = parseLayer(m.layers.overview!)
  expect(ov.summary).toBe('Adds auth')
  expect(ov.nodes.find(n => n.id === 'api')!.status).toBe('modified') // via its child layer
  expect(ov.nodes.find(n => n.id === 'api')!.desc).toBe('Login added')
  expect(ov.nodes.find(n => n.id === 'web')!.status).toBe('unchanged')
  expect(ov.nodes.find(n => n.id === 'web')!.target).toBe('layer:overview/web~files')
  const un = ov.nodes.find(n => n.id === 'unmapped')!
  expect(un.target).toBe('layer:overview/unmapped~files')
  const api = parseLayer(m.layers.api!)
  expect(api.nodes.find(n => n.id === 'auth')!.status).toBe('added')
  expect(api.nodes.find(n => n.id === 'auth')!.target).toBe('diff:api/auth.py') // a single file
  expect(api.nodes.find(n => n.id === 'pay')!.status).toBe('external')
  const routes = parseLayer(m.layers['api/routes~files']!)
  expect(routes.nodes.map(n => `${n.label}:${n.status}:${n.target}`)).toEqual(['b.py:modified:diff:api/routes/b.py', 'a.py:unchanged:src:api/routes/a.py'])
  // tests never become nodes
  expect(Object.values(m.layers).join('\n')).not.toContain('test_auth')
  expect(m.changedNodes.map(c => `${c.layer}/${c.node}`).sort()).toEqual(['api/auth', 'api/routes', 'overview/api', 'overview/unmapped'])
})

test('outline lists directories by size', () => {
  const o = outline(['a/x.c', 'a/y.c', 'a/b/z.c', 'top.md'])
  expect(o.split('\n')[0]).toBe('a/  (3 files)')
  expect(o).toContain('  b/  (1 files)')
  expect(o).toContain('top.md')
})
