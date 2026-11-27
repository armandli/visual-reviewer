// visual-reviewer: layered, clickable architecture diagrams for reviewing changesets.
//
// /vr [<branch> | <commit> | <a>..<b>]  resolves a changeset, then shows its layers
// (.visual-review/<changeset>/layers/*.mmd). When there are none it generates them:
//   1. facts (git): files at the head, what changed
//   2. architecture (vr-architect agent), cached per commit in .visual-review/arch/ and reused
//   3. status (computed: a box changed when a file it covers changed)
//   4. notes (vr-annotator agent): very brief descriptions, summaries, test relations
//   5. materialize: architecture + status + notes -> layers, a file layer under each leaf

import { checkArch, loadArch, materialize, type FileChange } from './lib/arch.ts'
import { toRows } from './lib/canvas.ts'
import { fitBudget, sliceFrame, type Slice } from './lib/frame.ts'
import {
  acceptNotes, annotatorPrompt, archOf, architectPrompt, checkReply, logLine, writeLayerReply, type Job,
} from './lib/gen.ts'
import { parseLayer } from './lib/mermaid.ts'
import { PALETTE, INK } from './lib/palette.ts'
import { isTestPath, parseTestsJson } from './lib/tests.ts'
import { answerPrompt, promptContext } from './lib/ask.ts'
import {
  clickRegion, focusOf, frame, handleKey, layerPath, missingDiffs, missingLayers, missingSources, newWorkspace, progressWorkspace,
  setDiffText, setSourceText, type Changeset, type WS,
} from './lib/workspace.ts'

let ws: WS | undefined
let rowId: string | undefined // the transcript row the live workspace draws in
let rowSeq = 0
let sized = false
let job: Job | undefined
let ticker: { cancel: () => void } | undefined
let lastColumns = 160
const ourAgents = new Set<string>() // every generator agent this session started
const closedRows = new Set<string>() // rows the person closed: they draw nothing

// Closes the workspace: its row draws nothing from now on (the engine keeps rows, so an
// empty one is how a row goes away). A running generation carries on and opens a new row.
function closeWorkspace(): string {
  if (!rowId) return 'visual-reviewer: no workspace is open'
  closedRows.add(rowId)
  rowId = undefined
  ws = undefined
  return job && job.stage !== 'done' && job.stage !== 'failed'
    ? `visual-reviewer: closed; ${job.label} is still generating and opens when it is ready`
    : 'visual-reviewer: closed'
}

const TOOL = 'mcp__visual-reviewer__'

// ---- git ---------------------------------------------------------------------------------

async function git($, repo: string, args: string[], timeoutMs = 30000) {
  const r = await $.process.run(['git', ...args], { cwd: repo, timeoutMs })
  return r.exitCode === 0 ? r.stdout.trim() : undefined
}

async function diffText($, cs: Changeset, path: string, untracked: boolean) {
  if (untracked) {
    // a new file git does not track yet: diff it against nothing (exit 1 means "differs")
    const r = await $.process.run(['git', 'diff', '--no-color', '--no-index', '--', '/dev/null', path], { cwd: cs.repo, timeoutMs: 20000 })
    return r.exitCode <= 1 ? { text: r.stdout } : { error: r.stderr.trim() || `git diff exited ${r.exitCode}` }
  }
  const r = await $.process.run(['git', 'diff', '--no-color', '--no-ext-diff', cs.base, ...(cs.head ? [cs.head] : []), '--', path], { cwd: cs.repo, timeoutMs: 20000 })
  return r.exitCode === 0 ? { text: r.stdout } : { error: r.stderr.trim() || `git diff exited ${r.exitCode}` }
}

// /vr arguments -> changeset and its cache key:
//   (none) uncommitted vs HEAD · <branch> current branch vs its merge-base with <branch>
//   <commit> that commit vs its parent · <a>..<b> the range
async function resolveChangeset($, repo: string, arg: string): Promise<{ key: string; label: string; cs: Changeset } | { error: string }> {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_')
  if (!arg) return { key: 'worktree', label: 'uncommitted changes', cs: { repo, base: 'HEAD' } }
  if (arg.includes('..')) {
    const [a, b] = arg.split(/\.{2,3}/)
    if (!a || !b) return { error: `bad range "${arg}": use <a>..<b>` }
    const ha = await git($, repo, ['rev-parse', '--verify', '--short', `${a}^{commit}`])
    const hb = await git($, repo, ['rev-parse', '--verify', '--short', `${b}^{commit}`])
    if (!ha || !hb) return { error: `cannot resolve "${arg}" in ${repo}` }
    return { key: `range-${safe(ha)}..${safe(hb)}`, label: `${a}..${b}`, cs: { repo, base: ha, head: hb } }
  }
  const isBranch = (await git($, repo, ['show-ref', '--verify', '--quiet', `refs/heads/${arg}`])) !== undefined
  if (isBranch) {
    const mb = await git($, repo, ['merge-base', 'HEAD', arg])
    const cur = (await git($, repo, ['rev-parse', '--abbrev-ref', 'HEAD'])) ?? 'HEAD'
    if (!mb) return { error: `no merge-base between HEAD and ${arg}` }
    return { key: `branch-${safe(cur)}-vs-${safe(arg)}`, label: `${cur} vs ${arg}`, cs: { repo, base: mb, head: 'HEAD' } }
  }
  const h = await git($, repo, ['rev-parse', '--verify', '--short', `${arg}^{commit}`])
  if (!h) return { error: `"${arg}" is not a branch, commit or range in ${repo}` }
  return { key: `commit-${h}`, label: `commit ${h}`, cs: { repo, base: `${h}^`, head: h } }
}

// ---- loading what the workspace shows ------------------------------------------------------

async function loadMissing($) {
  if (!ws) return
  for (const id of missingLayers(ws)) {
    const path = layerPath(ws.root, id)
    try {
      if (!(await $.fs.exists(path))) { ws.layers.set(id, { error: `not generated yet (${path})`, diagrams: new Map() }); continue }
      ws.layers.set(id, { layer: parseLayer(String(await $.fs.read(path))), diagrams: new Map() })
    } catch (err) {
      ws.layers.set(id, { error: `cannot read ${path}: ${String(err)}`, diagrams: new Map() })
    }
  }
  for (const path of missingDiffs(ws)) {
    const cs = ws.changeset
    if (!cs) { ws.diffs.set(path, { error: 'no changeset: the demo has no diffs' }); continue }
    try {
      const r = await diffText($, cs, path, ws.untracked.has(path))
      if ('error' in r) ws.diffs.set(path, { error: r.error! })
      else if (!r.text.trim()) ws.diffs.set(path, { error: `${path} is unchanged in this changeset` })
      else setDiffText(ws, path, r.text)
    } catch (err) {
      ws.diffs.set(path, { error: `git diff failed: ${String(err)}` })
    }
  }
  for (const path of missingSources(ws)) {
    const cs = ws.changeset
    if (!cs) { ws.sources.set(path, { error: 'no changeset' }); continue }
    try {
      if (cs.head) {
        // the file as the changeset leaves it
        const r = await $.process.run(['git', 'show', `${cs.head}:${path}`], { cwd: cs.repo, timeoutMs: 20000 })
        if (r.exitCode === 0) setSourceText(ws, path, r.stdout)
        else ws.sources.set(path, { error: r.stderr.trim() || `${path} does not exist at ${cs.head}` })
      } else {
        const full = `${cs.repo}/${path}`
        if (await $.fs.exists(full)) setSourceText(ws, path, String(await $.fs.read(full)))
        else ws.sources.set(path, { error: `${path} does not exist in the working tree` })
      }
    } catch (err) {
      ws.sources.set(path, { error: `cannot read ${path}: ${String(err)}` })
    }
  }
}

// What changed, file by file: kind and line counts (and, for the working tree, new files).
async function changesOf($, cs: Changeset): Promise<{ changes: FileChange[]; untracked: string[] }> {
  const range = [cs.base, ...(cs.head ? [cs.head] : [])]
  const kinds = new Map<string, FileChange['kind']>()
  for (const line of ((await git($, cs.repo, ['diff', '--name-status', '--no-renames', ...range])) ?? '').split('\n')) {
    const m = /^([AMDTUX])\t(.+)$/.exec(line)
    if (m) kinds.set(m[2]!, m[1] === 'A' ? 'A' : m[1] === 'D' ? 'D' : 'M')
  }
  const changes: FileChange[] = []
  for (const line of ((await git($, cs.repo, ['diff', '--numstat', '--no-renames', ...range])) ?? '').split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
    if (m) changes.push({ path: m[3]!, kind: kinds.get(m[3]!) ?? 'M', added: m[1] === '-' ? 0 : Number(m[1]), removed: m[2] === '-' ? 0 : Number(m[2]) })
  }
  const untracked: string[] = []
  if (!cs.head) {
    for (const p of ((await git($, cs.repo, ['ls-files', '--others', '--exclude-standard'])) ?? '').split('\n').filter(Boolean)) {
      if (p.startsWith('.visual-review/')) continue
      untracked.push(p)
      changes.push({ path: p, kind: 'A', added: 0, removed: 0 })
    }
  }
  return { changes, untracked }
}

async function loadChangeset($) {
  if (!ws?.changeset) return
  const { changes, untracked } = await changesOf($, ws.changeset)
  for (const c of changes) ws.files.set(c.path, { added: c.added, removed: c.removed })
  untracked.forEach(p => ws!.untracked.add(p))
  const tj = `${ws.root}/tests.json`
  if (await $.fs.exists(tj)) {
    const related = parseTestsJson(String(await $.fs.read(tj)))
    if (related) ws.related = related
    else ws.message = 'tests.json is not valid; showing changed tests instead'
  }
}

async function placeRow($) {
  rowId = `ws-${++rowSeq}`
  const placed = await $.ui.place({ id: rowId })
  return placed.isPlaced ? undefined : `visual-reviewer: cannot draw the workspace (${placed.reason})`
}

async function openWorkspace($, label: string, root: string, columns: number, cs?: Changeset, keepRow = false) {
  const prev = ws
  ws = newWorkspace(label, root, 'overview', prev && keepRow ? prev.width : Math.max(40, columns - 2), prev && keepRow ? prev.height : 40)
  if (cs) ws.changeset = cs
  if (!keepRow) sized = false
  await loadChangeset($)
  await loadMissing($)
  await loadQA($)
  if (keepRow && rowId && !closedRows.has(rowId)) { $.ui.invalidate('ui.render'); return undefined }
  return placeRow($)
}

// ---- generating ----------------------------------------------------------------------------

const redraw = ($) => $.ui.invalidate('ui.render')

async function readLayerDir($, dir: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  if (!(await $.fs.exists(dir))) return out
  for (const ent of await $.fs.list(dir)) {
    if (ent.kind === 'dir') Object.assign(out, await readLayerDir($, `${dir}/${ent.name}`, `${prefix}${ent.name}/`))
    else if (ent.kind === 'file' && ent.name.endsWith('.mmd')) out[`${prefix}${ent.name.slice(0, -4)}`] = String(await $.fs.read(`${dir}/${ent.name}`))
  }
  return out
}

async function fail($, why: string) {
  if (!job) return
  job.stage = 'failed'
  job.error = why
  logLine(job, `✗ ${why}`)
  ticker?.cancel()
  ticker = undefined
  redraw($)
}

// Facts the agents start from: the files at the head, what changed, where to read the code.
async function gatherFacts($, repo: string, key: string, label: string, cs: Changeset): Promise<Job | string> {
  const headCommit = await git($, repo, ['rev-parse', '--verify', `${cs.head ?? 'HEAD'}^{commit}`])
  if (!headCommit) return `cannot resolve the head of ${label}`
  const listing = cs.head
    ? await git($, repo, ['ls-tree', '-r', '--name-only', headCommit], 60000)
    : await git($, repo, ['ls-files'], 60000)
  const { changes, untracked } = await changesOf($, cs)
  const headFiles = [...new Set([...(listing ?? '').split('\n').filter(Boolean), ...untracked])].filter(f => !f.startsWith('.visual-review/'))
  const vr = `${repo}/.visual-review`
  const now = await $.clock.now()
  const j: Job = {
    key, label, repo, root: `${vr}/${key}`, base: cs.base, head: cs.head, headCommit,
    readRoot: repo, archDir: `${vr}/arch/${headCommit.slice(0, 12)}`, stage: 'facts',
    headFiles, sources: headFiles.filter(f => !isTestPath(f)), changes, archTexts: {}, calls: 0, log: [],
    started: now, stageStarted: now,
  }
  // the agents read the code as the changeset leaves it: the checkout when that is the
  // head (and clean), else a snapshot of the head commit
  const checkedOut = await git($, repo, ['rev-parse', 'HEAD'])
  const dirty = cs.head ? Boolean(await git($, repo, ['status', '--porcelain', '--untracked-files=no'])) : false
  if (cs.head && (checkedOut !== headCommit || dirty)) {
    const snap = `${vr}/snapshots/${headCommit.slice(0, 12)}`
    if (!(await $.fs.exists(`${snap}/.complete`))) {
      logLine(j, `snapshot of ${headCommit.slice(0, 12)} → ${snap}`)
      await $.process.run(['mkdir', '-p', snap])
      const tar = `${vr}/snapshots/${headCommit.slice(0, 12)}.tar`
      const a = await $.process.run(['git', 'archive', '--format=tar', '-o', tar, headCommit], { cwd: repo, timeoutMs: 120000 })
      if (a.exitCode !== 0) return `git archive failed: ${a.stderr.trim()}`
      const x = await $.process.run(['tar', '-xf', tar, '-C', snap], { timeoutMs: 120000 })
      if (x.exitCode !== 0) return `cannot unpack the snapshot: ${x.stderr.trim()}`
      await $.process.run(['rm', '-f', tar])
      await $.fs.write(`${snap}/.complete`, headCommit + '\n')
    }
    j.readRoot = snap
  }
  return j
}

// An architecture for this head: the exact one, an older one that still covers every
// source file, an older one to update, or none.
async function findArch($, fresh: boolean): Promise<'reuse' | 'update' | 'new'> {
  if (!job) return 'new'
  if (fresh) return 'new'
  const exact = await readLayerDir($, `${job.archDir}/layers`)
  if (exact.overview && checkArch(loadArch(exact), job.sources).ok) { job.archTexts = exact; return 'reuse' }
  const archRoot = `${job.repo}/.visual-review/arch`
  if (!(await $.fs.exists(archRoot))) return 'new'
  const dirs = (await $.fs.list(archRoot)).filter(d => d.kind === 'dir').sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const d of dirs) {
    const texts = await readLayerDir($, `${archRoot}/${d.name}/layers`)
    if (!texts.overview) continue
    job.archTexts = texts
    if (checkArch(loadArch(texts), job.sources).ok) {
      logLine(job, `reusing the architecture made at ${d.name}: it covers every source file`)
      job.archDir = `${archRoot}/${d.name}`
      return 'reuse'
    }
    // carry it over and let the architect update what no longer fits
    job.archFrom = d.name
    for (const [id, text] of Object.entries(texts)) await $.fs.write(`${job.archDir}/layers/${id}.mmd`, text)
    return 'update'
  }
  return 'new'
}

async function spawn($, kind: 'architect' | 'annotator', prompt: string, description: string) {
  if (!job) return
  job.agent = kind
  job.calls = 0
  job.stageStarted = await $.clock.now()
  const r = await $.agent.spawn({ prompt, description, subagentType: `visual-reviewer:vr-${kind}`, cwd: job.readRoot })
  if (r.deny || !r.agentId) return fail($, `could not start the ${kind}: ${r.deny ?? 'no agent id'}`)
  job.agentId = r.agentId
  ourAgents.add(r.agentId)
  logLine(job, `▸ ${kind} started (${r.model})`)
  redraw($)
}

async function startNotes($) {
  if (!job) return
  job.stage = 'notes'
  const first = materialize(archOf(job), { headFiles: job.headFiles, changes: job.changes })
  job.changedNodes = first.changedNodes
  if (!first.changedNodes.length) { logLine(job, 'no box changed: nothing to annotate'); return finish($) }
  await spawn($, 'annotator', annotatorPrompt(job), `Annotate ${job.label}`)
}

async function finish($) {
  if (!job) return
  job.stage = 'materialize'
  job.agent = undefined
  job.agentId = undefined
  redraw($)
  const m = materialize(archOf(job), { headFiles: job.headFiles, changes: job.changes, notes: job.notes })
  await $.process.run(['rm', '-rf', `${job.root}/layers`])
  for (const [id, text] of Object.entries(m.layers)) await $.fs.write(layerPath(job.root, id), text)
  if (job.notes?.tests) await $.fs.write(`${job.root}/tests.json`, JSON.stringify({ version: 1, related: job.notes.tests.related }, null, 1))
  await $.fs.write(`${job.root}/meta.json`, JSON.stringify({
    version: 1, changeset: job.label, base: job.base, head: job.head ?? 'working tree', headCommit: job.headCommit,
    architecture: job.archDir, generated: new Date(await $.clock.now()).toISOString(), layers: Object.keys(m.layers).length,
  }, null, 1))
  job.stage = 'done'
  ticker?.cancel()
  ticker = undefined
  const done = job
  logLine(done, `✓ ${Object.keys(m.layers).length} layers written to ${done.root}/layers`)
  await openWorkspace($, done.label, done.root, lastColumns, { repo: done.repo, base: done.base, head: done.head }, true)
  if (ws) ws.message = `generated in ${Math.round(((await $.clock.now()) - done.started) / 1000)}s`
  job = undefined
  redraw($)
}

async function onAgentDone($, answer: string) {
  if (!job) return
  const kind = job.agent
  logLine(job, `■ ${kind} finished: ${answer.split('\n')[0]?.slice(0, 160) ?? ''}`)
  if (kind === 'architect') {
    const report = checkReply(job)
    if (!job.archTexts.overview) return fail($, 'the architect wrote no "overview" layer')
    if (!report.ok) logLine(job, `architecture not complete; carrying on (uncovered changed files go on the overview):\n${report.reply.split('\n')[0]}`)
    await $.fs.write(`${job.archDir}/meta.json`, JSON.stringify({ version: 1, commit: job.headCommit, layers: Object.keys(job.archTexts).length }, null, 1))
    return startNotes($)
  }
  if (kind === 'annotator') {
    if (!job.notes) logLine(job, 'the annotator wrote no notes; the boxes keep their colours without descriptions')
    return finish($)
  }
}

async function generate($, key: string, label: string, cs: Changeset, fresh: boolean): Promise<string | undefined> {
  if (job && job.stage !== 'done' && job.stage !== 'failed') return `visual-reviewer: already generating ${job.label}`
  const facts = await gatherFacts($, cs.repo, key, label, cs)
  if (typeof facts === 'string') return `visual-reviewer: ${facts}`
  job = facts
  ws = progressWorkspace(job, Math.max(40, lastColumns - 2), 40)
  ws.now = await $.clock.now()
  sized = false
  const err = await placeRow($)
  if (err) return err
  ticker = $.clock.every(1000, async () => { if (ws) { ws.now = await $.clock.now(); redraw($) } })
  const how = await findArch($, fresh)
  if (how === 'reuse') {
    logLine(job, `architecture: reused (${Object.keys(job.archTexts).length} layers)`)
    await startNotes($)
  } else {
    job.stage = 'arch'
    logLine(job, how === 'update' ? `architecture: updating the one made at ${job.archFrom}` : 'architecture: mapping the whole project (cached for later reviews)')
    await spawn($, 'architect', architectPrompt(job), `Map the architecture of ${label}`)
  }
  return undefined
}

// ---- the generator's tools -----------------------------------------------------------------

const TOOLS = [
  {
    name: 'vr_write_layer',
    description: 'visual-reviewer architect: write one architecture layer (mermaid flowchart subset). Checked on write; the reply says what to fix.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'layer id, path-like: "overview", "jfsh/modules"' },
        mermaid: { type: 'string', description: 'the layer text' },
      },
      required: ['id', 'mermaid'],
    },
  },
  {
    name: 'vr_check_arch',
    description: 'visual-reviewer architect: check the whole architecture (missing child layers, source files no box covers).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vr_diff',
    description: 'visual-reviewer annotator: the diff of one file in the changeset under review, paged.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'repo-relative path' }, page: { type: 'number', description: 'page, from 1' } },
      required: ['path'],
    },
  },
  {
    name: 'vr_write_notes',
    description: 'visual-reviewer annotator: write the change notes JSON (summary, layers, nodes, tests.related).',
    inputSchema: {
      type: 'object',
      properties: { notes: { type: 'object', description: 'the notes: { summary, layers, nodes, tests: { related } }' } },
      required: ['notes'],
    },
  },
]

async function runTool($, name: string, inp: Record<string, unknown>, scope: NonNullable<ReturnType<typeof toolScope>>): Promise<string> {
  if (name === 'vr_diff') {
    const path = String(inp.path ?? '')
    const c = scope.changed.get(path)
    if (!c) return `"${path}" is not changed in this changeset. Changed files: ${[...scope.changed.keys()].slice(0, 40).join(', ')}`
    const untracked = !scope.head && c.kind === 'A' && c.added === 0
    const r = await diffText($, { repo: scope.repo, base: scope.base, head: scope.head }, path, untracked)
    if ('error' in r) return `git diff failed: ${r.error}`
    const PAGE = 30000
    const pages = Math.max(1, Math.ceil(r.text.length / PAGE))
    const page = Math.min(pages, Math.max(1, Number(inp.page ?? 1) || 1))
    return `diff of ${path}, page ${page} of ${pages}${page < pages ? ' (ask for the next page)' : ''}:\n` + r.text.slice((page - 1) * PAGE, page * PAGE)
  }
  if (!job || !scope.generator) return 'visual-reviewer: this tool belongs to the /vr generator.'
  if (name === 'vr_write_layer') {
    const id = String(inp.id ?? '')
    const r = writeLayerReply(job, id, String(inp.mermaid ?? ''))
    if (r.ok) await $.fs.write(`${job.archDir}/layers/${id}.mmd`, job.archTexts[id]!)
    logLine(job, `${r.ok ? '✎' : '✗'} layer ${id}${r.ok ? '' : ': ' + r.reply.split('\n')[1]}`)
    return r.reply
  }
  if (name === 'vr_check_arch') {
    const r = checkReply(job)
    logLine(job, `check: ${r.reply.split('\n')[0]}`)
    return r.reply
  }
  if (name === 'vr_write_notes') {
    let raw = inp.notes
    if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { return 'notes is not valid JSON' } }
    const { notes, problems } = acceptNotes(job, raw)
    job.notes = notes
    await $.fs.write(`${job.root}/notes.json`, JSON.stringify(notes, null, 1))
    logLine(job, `✎ notes: ${Object.keys(notes.nodes ?? {}).length} boxes${problems.length ? `, ${problems.length} problem(s)` : ''}`)
    return problems.length ? `Saved what was valid. Fix and call again:\n- ${problems.join('\n- ')}` : 'OK: notes saved.'
  }
  return `unknown tool ${name}`
}

// ---- questions from the Ask pane -------------------------------------------------------------

let answerer: string | undefined // the agent answering the current question

async function saveQA($) {
  if (!ws?.changeset) return
  await $.fs.write(`${ws.root}/qa.json`, JSON.stringify({ version: 1, history: ws.ask.history.filter(h => h.a !== undefined || h.error) }, null, 1))
}

async function loadQA($) {
  if (!ws?.changeset || !(await $.fs.exists(`${ws.root}/qa.json`))) return
  try {
    const j = JSON.parse(String(await $.fs.read(`${ws.root}/qa.json`))) as { history?: unknown }
    if (Array.isArray(j.history)) ws.ask.history = j.history.filter((h): h is typeof ws.ask.history[number] => !!h && typeof (h as { q?: unknown }).q === 'string')
  } catch { /* a broken file starts the conversation afresh */ }
}

async function sendQuestion($) {
  if (!ws?.askSubmit) return
  const q = ws.askSubmit
  ws.askSubmit = undefined
  const entry = ws.ask.history[ws.ask.history.length - 1]!
  const cwd = ws.changeset?.repo ?? (await $.session.cwd())
  ws.ask.pending = { calls: 0, last: '' }
  const r = await $.agent.spawn({
    prompt: answerPrompt(focusOf(ws), q, ws.ask.history.slice(0, -1)),
    description: `Answer: ${q.slice(0, 40)}`,
    subagentType: 'visual-reviewer:vr-answerer',
    cwd,
  })
  if (r.deny || !r.agentId) {
    entry.error = `could not start the answer: ${r.deny ?? 'no agent id'}`
    ws.ask.pending = undefined
    return
  }
  answerer = r.agentId
  ourAgents.add(r.agentId)
  ws.ask.pending.agentId = r.agentId
}

async function onAnswer($, text: string) {
  answerer = undefined
  if (!ws) return
  const entry = [...ws.ask.history].reverse().find(h => h.a === undefined && !h.error)
  if (entry) {
    if (text.trim()) entry.a = text.trim()
    else entry.error = 'no answer came back'
  }
  ws.ask.pending = undefined
  const p = ws.panes.find(x => x.kind === 'ask')
  if (p) p.scrollY = 1e9
  await saveQA($)
  $.ui.invalidate('ui.render')
}

// The changeset the generator's or the answerer's tools work on.
function toolScope(agentId: string | undefined): { repo: string; base: string; head?: string; changed: Map<string, { kind: string; added: number }>; generator: boolean } | undefined {
  if (!agentId) return undefined
  if (job && agentId === job.agentId) {
    return { repo: job.repo, base: job.base, head: job.head, generator: true, changed: new Map(job.changes.map(c => [c.path, { kind: c.kind, added: c.added }])) }
  }
  if (ws?.changeset && agentId === answerer) {
    const cs = ws.changeset
    return { repo: cs.repo, base: cs.base, head: cs.head, generator: false, changed: new Map([...ws.files].map(([p, f]) => [p, { kind: ws!.untracked.has(p) ? 'A' : 'M', added: f.added }])) }
  }
  return undefined
}

// /vr: open, generate, or close
async function vrCommand($, e): Promise<{ text?: string }> {
  const words = e.args.trim().split(/\s+/).filter(Boolean)
  const fresh = words.includes('--fresh')
  const args = words.filter(w => w !== '--fresh').join(' ')
  const columns = e.presentation?.columns ?? 160
  lastColumns = columns
  if (args === 'close') {
    const text = closeWorkspace()
    $.ui.invalidate('ui.render')
    return { text }
  }
  if (args === 'pin') {
    // the same workspace, drawn again at the bottom of the conversation
    if (!ws || !rowId) return { text: 'visual-reviewer: no workspace is open' }
    closedRows.add(rowId)
    const err = await placeRow($)
    $.ui.invalidate('ui.render')
    return { text: err ?? '' }
  }
  const note = e.presentation && !e.presentation.isFullscreen
    ? 'visual-reviewer: clicks and keys need the fullscreen layout (/tui fullscreen); the workspace draws read-only here.'
    : undefined
  if (args === 'demo') {
    const err = await openWorkspace($, 'demo', `${$.plugin.root}/examples/demo`, columns)
    return { text: err ?? note ?? '' }
  }
  const cwd = await $.session.cwd()
  const repo = await git($, cwd, ['rev-parse', '--show-toplevel'])
  if (!repo) return { text: `visual-reviewer: ${cwd} is not inside a git repository` }
  const r = await resolveChangeset($, repo, args)
  if ('error' in r) return { text: `visual-reviewer: ${r.error}` }
  const root = `${repo}/.visual-review/${r.key}`
  if (!fresh && (await $.fs.exists(layerPath(root, 'overview')))) {
    const err = await openWorkspace($, r.label, root, columns, r.cs)
    return { text: err ?? note ?? '' }
  }
  const err = await generate($, r.key, r.label, r.cs, fresh)
  return { text: err ?? note ?? '' }
}

// ---- hooks ---------------------------------------------------------------------------------


export function register(on) {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'vr',
      description: 'Visual review: layered architecture diagrams of a changeset (generated on first use)',
      argumentHint: '[<branch> | <commit> | <a>..<b>] [--fresh] | pin | close | demo',
    })
    for (const t of TOOLS) await $.tool.register(t)
    return next(e)
  })

  // the engine names the plugin above a command's answer, so the answer leaves it out
  on('command.run', { command: 'vr' }, async ($, e) => {
    const r = await vrCommand($, e)
    return r.text ? { text: r.text.replace(/^visual-reviewer: /, '') } : r
  })
  // the generator's own tools: answered here, never by the engine
  on('tool.call', { tool: /^mcp__visual-reviewer__vr_/ }, async ($, e) => {
    const name = String(e.tool).slice(TOOL.length)
    const scope = toolScope(e.agentId)
    if (!scope) return { result: 'visual-reviewer: these tools belong to the agents /vr starts.' }
    const inp = ((e as { input?: unknown }).input ?? e) as Record<string, unknown>
    const result = await runTool($, name, inp, scope)
    redraw($)
    return { result }
  })

  // progress: what the generator's agents are doing
  on('tool.call', async ($, e, next) => {
    if (job && e.agentId && e.agentId === job.agentId) {
      job.calls++
      const i = e as unknown as Record<string, unknown>
      const arg = String(i.file_path ?? i.pattern ?? i.path ?? i.id ?? '').replace(job.readRoot + '/', '')
      if (!String(e.tool).startsWith(TOOL)) logLine(job, `${e.tool} ${arg}`.trim())
      redraw($)
    } else if (ws?.ask.pending && e.agentId && e.agentId === answerer) {
      const i = e as unknown as Record<string, unknown>
      ws.ask.pending.calls++
      ws.ask.pending.last = `${String(e.tool).replace(TOOL, '')} ${String(i.file_path ?? i.pattern ?? i.path ?? '').replace((ws.changeset?.repo ?? '') + '/', '')}`.trim().slice(0, 60)
      redraw($)
    }
    return next(e)
  })

  // the generator's agents read the project and write only through the tools above
  on('tool.check', async ($, e, next) => {
    const scope = toolScope(e.agentId)
    if (!scope) return next(e)
    if (String(e.tool).startsWith(TOOL)) return { decision: 'allow', reason: 'visual-reviewer tool' }
    if (e.tool === 'Read' || e.tool === 'Grep' || e.tool === 'Glob') {
      const i = (e.input ?? {}) as Record<string, unknown>
      const p = String(i.file_path ?? i.path ?? '')
      const inside = !p || p.startsWith(scope.repo) || (job ? p.startsWith(job.readRoot) : false) || !p.startsWith('/')
      if (inside) return { decision: 'allow', reason: 'visual-reviewer reads the project under review' }
    }
    return next(e)
  })

  // a generator agent's hand-back is the mod's business: it arrives as a peer message that
  // would wake the main conversation to summarize what the workspace already shows
  on('prompt.submit', async ($, e, next) => {
    const o = (e as { origin?: { kind?: string; from?: string } }).origin
    if (o?.kind === 'peer' || o?.kind === 'task-notification') {
      // the engine's envelope names the sending agent: <agent-message from="<agent id>">
      const from = o.from ?? /<agent-message from="([^"]+)"/.exec(String((e as { text?: unknown }).text ?? ''))?.[1]
      if (from && ourAgents.has(from)) return { drop: 'visual-reviewer: its agent finished; the workspace shows the result' }
    }
    // a question typed in the normal prompt while the workspace is open: tell the model what
    // the reviewer is looking at, so "this" and "here" resolve
    const text = String((e as { text?: unknown }).text ?? '')
    if (o?.kind === 'composer' && ws?.changeset && rowId && !text.trimStart().startsWith('/')) {
      const ctx = (e as { context?: readonly string[] }).context ?? []
      return next({ ...e, context: [...ctx, promptContext(focusOf(ws))] })
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const said = String((e as { answer?: unknown }).answer ?? (e as { text?: unknown }).text ?? '')
    if (job && e.agentId && e.agentId === job.agentId) await onAgentDone($, said)
    else if (e.agentId && e.agentId === answerer) await onAnswer($, said)
    return next(e)
  })

  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    if (e.props.plugin !== $.plugin.name) return next(e)
    if (closedRows.has(e.props.id)) return next(e) // a closed row draws nothing
    const { Box, Text, Client } = $.ui.resolve(e)
    if (!ws || e.props.id !== rowId) {
      const why = ws ? 'this workspace moved further down' : 'workspace closed (plugin reloaded) · run /vr again'
      return Text({ dimColor: true, children: [`visual-reviewer · ${why}`] })
    }
    if (e.surface !== 'terminal' || !Client) {
      return Text({ dimColor: true, children: ['visual-reviewer draws in the terminal only'] })
    }
    if (!sized) {
      // first draw: take the screen's width and most of its height
      const vp = e.viewport
      if (vp?.columns) ws.width = Math.max(40, vp.columns - 2)
      if (vp?.rows) ws.height = Math.max(16, vp.rows - 8)
      sized = true
    }
    const fr = frame(ws)
    const { rows, inks } = toRows(fr.canvas)
    const cut = sliceFrame(fr, rows, inks)
    const hasBg = PALETTE.map(st => Boolean(st.bg))
    const words: [number, number][] = [[INK.ADD_WORD, INK.ADD_LINE], [INK.DEL_WORD, INK.DEL_LINE]]
    const header = cut.header
    const panes = cut.panes.map(sl => fitBudget(sl, hasBg, words))
    const client = (sl: Slice, extra: Record<string, unknown> = {}) =>
      Client({
        key: sl.key,
        module: './client/workspace.ts',
        props: { rows: sl.rows, inks: sl.inks, palette: PALETTE, regions: sl.regions, hoverInk: INK.HOVER, width: sl.width, height: sl.height, ...extra },
        width: extra.reportsSize ? '100%' : sl.width,
        height: sl.height,
      })
    return Box({
      flexDirection: 'column',
      width: '100%',
      children: [client(header, { reportsSize: true }), Box({ flexDirection: 'row', children: panes.map(sl => client(sl)) })],
    })
  }).catch(async ($, e, next) => {
    const { Text } = $.ui.resolve(e)
    return Text({ color: 'error', children: [`visual-reviewer failed to draw (${next.error.kind}); see ~/.claude/logs`] })
  })

  on('ui.message', async ($, e, next) => {
    if (!e.element.startsWith('ws-') || !ws) return next(e)
    const d = e.data as { t: string; kind?: number; pane?: number; id?: string; key?: string; w?: number; h?: number }
    if (d.t === 'size' && d.w) {
      if (d.w === ws.width) return {}
      ws.width = Math.max(40, d.w)
    } else if (d.t === 'click') {
      clickRegion(ws, d.kind ?? 0, d.pane ?? -1, d.id ?? '')
    } else if (d.t === 'key' && d.key === 'q' && ws.panes[ws.focus]?.kind !== 'ask') {
      closeWorkspace()
      $.ui.invalidate('ui.render')
      return {}
    } else if (d.t === 'key' && d.key) {
      if (!handleKey(ws, d.key, Boolean((d as { ctrl?: boolean }).ctrl))) return {}
    } else return {}
    await loadMissing($)
    $.ui.invalidate('ui.render')
    if (ws?.askSubmit) await sendQuestion($)
    return {}
  })
}
