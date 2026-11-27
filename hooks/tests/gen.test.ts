import { expect, test } from 'claude-code/testing'
import { materialize, type FileChange } from '../lib/arch.ts'
import { acceptNotes, annotatorPrompt, archOf, architectPrompt, checkReply, progressLines, writeLayerReply, type Job } from '../lib/gen.ts'

function job(over: Partial<Job> = {}): Job {
  const headFiles = ['README.md', 'src/a.cpp', 'src/b.cpp', 'lib/x.py', 'tests/a_test.cpp', 'CMakeLists.txt']
  return {
    key: 'commit-abc', label: 'commit abc', repo: '/r', root: '/r/.visual-review/commit-abc', base: 'abc^', head: 'abc',
    headCommit: 'abc1234', readRoot: '/r', archDir: '/r/.visual-review/arch/abc1234', stage: 'arch',
    headFiles, sources: headFiles.filter(f => !f.startsWith('tests/')), changes: [], archTexts: {}, calls: 0, log: [],
    started: 0, stageStarted: 0, ...over,
  }
}

const OVERVIEW = `%% @layer overview
flowchart TB
  core["core"]
  py["python"]
  meta["meta"]
  core --> py
  click core "layer:core"
  %% @covers py lib/
  %% @covers meta README.md CMakeLists.txt`
const CORE = `%% @layer core
%% @parent overview
flowchart LR
  a["a.cpp"]
  b["b.cpp"]
  a --> b
  %% @covers a src/a.cpp
  %% @covers b src/b.cpp`

test('write: refuses broken layers with what to fix, keeps good ones, lists child layers to write', () => {
  const j = job()
  const bad = writeLayerReply(j, 'overview', 'flowchart TB\n x:::modified\n click x "diff:src/a.cpp"')
  expect(bad.ok).toBe(false)
  expect(bad.reply).toContain('NOT written')
  expect(j.archTexts.overview).toBe(undefined)
  expect(writeLayerReply(j, '../evil', OVERVIEW).ok).toBe(false)
  const good = writeLayerReply(j, 'overview', OVERVIEW)
  expect(good.ok).toBe(true)
  expect(good.reply).toContain('Child layers still to write: core')
})

test('check: names missing layers and uncovered files, then OK', () => {
  const j = job()
  writeLayerReply(j, 'overview', OVERVIEW)
  const first = checkReply(j)
  expect(first.ok).toBe(false)
  expect(first.reply).toContain('opens layer "core", which is not written yet')
  writeLayerReply(j, 'core', CORE)
  const second = checkReply(j)
  expect(second.ok).toBe(true)
  expect(second.reply).toContain('every source file covered')
})

test('architect prompt: outline, docs and build files; update mode says so', () => {
  const p = architectPrompt(job())
  expect(p).toContain('starting with the layer "overview"')
  expect(p).toContain('src/  (2 files)')
  expect(p).toContain('README.md')
  expect(p).toContain('CMakeLists.txt')
  expect(p).not.toContain('tests/')
  expect(architectPrompt(job({ archFrom: 'old123' }))).toContain('made at commit old123')
})

test('annotator prompt lists changed boxes with their files, and changed tests', () => {
  const changes: FileChange[] = [
    { path: 'src/a.cpp', kind: 'M', added: 5, removed: 1 },
    { path: 'tests/a_test.cpp', kind: 'A', added: 20, removed: 0 },
  ]
  const j = job({ changes })
  writeLayerReply(j, 'overview', OVERVIEW)
  writeLayerReply(j, 'core', CORE)
  j.changedNodes = materialize(archOf(j), { headFiles: j.headFiles, changes }).changedNodes
  const p = annotatorPrompt(j)
  expect(p).toContain('core/a — a.cpp [modified] — src/a.cpp (+5 −1)')
  expect(p).toContain('overview/core')
  expect(p).toContain('tests/a_test.cpp (new, +20)')
})

test('notes: keeps what is valid, names unknown boxes, long notes and missing ones', () => {
  const changes: FileChange[] = [{ path: 'src/a.cpp', kind: 'M', added: 5, removed: 1 }]
  const j = job({ changes })
  writeLayerReply(j, 'overview', OVERVIEW)
  writeLayerReply(j, 'core', CORE)
  j.changedNodes = materialize(archOf(j), { headFiles: j.headFiles, changes }).changedNodes
  const { notes, problems } = acceptNotes(j, {
    summary: 'Faster a',
    layers: { core: 'a.cpp gets a cache', nope: 'x' },
    nodes: { 'core/a': 'Adds a lookup cache in front of the slow path, really long words here', 'core/zzz': 'x' },
    tests: { related: { 'src/a.cpp': [{ file: 'tests/a_test.cpp', cases: ['A.Cache'] }, { file: 'tests/missing.cpp' }] } },
  })
  expect(notes.summary).toBe('Faster a')
  expect(notes.layers).toEqual({ core: 'a.cpp gets a cache' })
  expect([...notes.nodes!['core/a']!].length).toBe(40)
  expect(notes.tests!.related['src/a.cpp']).toEqual([{ file: 'tests/a_test.cpp', cases: ['A.Cache'] }])
  const text = problems.join('\n')
  expect(text).toContain('no layer "nope"')
  expect(text).toContain('"core/zzz" is not one of the changed boxes')
  expect(text).toContain('keep it ≤ 40')
  expect(text).toContain('no note for 1 changed box(es): overview/core')
  expect(text).toContain('tests/missing.cpp')
})

test('progress shows the step, the agent and the latest log lines', () => {
  const j = job({ agent: 'architect', calls: 7, started: 0, stageStarted: 2000 })
  for (let i = 0; i < 50; i++) j.log.push(`line ${i}`)
  const lines = progressLines(j, 10000, 5).map(l => l[0])
  expect(lines[0]).toBe('Mapping the architecture · commit abc')
  expect(lines[2]).toContain('✓ changeset   ▸ architecture')
  expect(lines[3]).toContain('architect: 7 tool calls')
  expect(lines.slice(-5)).toEqual(['line 45', 'line 46', 'line 47', 'line 48', 'line 49'])
})
