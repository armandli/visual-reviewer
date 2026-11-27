// The generator's job: what it knows, the prompts it gives its agents, how it checks
// what they hand back. Pure; register.ts runs git, the agents and the files.

import { checkArch, lintLayer, loadArch, outline, type Arch, type ChangedNode, type FileChange, type Notes } from './arch.ts'
import { parseLayer } from './mermaid.ts'
import { isTestPath, type RelatedTests } from './tests.ts'

export type Stage = 'facts' | 'arch' | 'notes' | 'materialize' | 'done' | 'failed'

export type Job = {
  key: string
  label: string
  repo: string
  root: string // .visual-review/<key>
  base: string
  head?: string // absent: the working tree
  headCommit: string
  readRoot: string // where the architect reads the code (the repo, or a snapshot)
  archDir: string
  archFrom?: string // commit of an older architecture being updated
  stage: Stage
  headFiles: string[]
  sources: string[] // head files that are not tests
  changes: FileChange[]
  archTexts: Record<string, string>
  agentId?: string
  agent?: 'architect' | 'annotator'
  calls: number
  log: string[]
  started: number
  stageStarted: number
  notes?: Notes & { tests?: { related: RelatedTests } }
  changedNodes?: ChangedNode[]
  error?: string
}

export const LAYER_ID = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/

export function logLine(job: Job, line: string) {
  job.log.push(line.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 300))
  if (job.log.length > 200) job.log.splice(0, job.log.length - 200)
}

// ---- the architect ---------------------------------------------------------------------

const DOC = /(^|\/)(readme|architecture|design|overview|contributing)[^/]*\.(md|rst|txt)$|(^|\/)docs?\/[^/]+\.md$/i
const BUILD = /(^|\/)(CMakeLists\.txt|Makefile|meson\.build|BUILD(\.bazel)?|package\.json|pyproject\.toml|setup\.py|setup\.cfg|Cargo\.toml|go\.mod|tsconfig\.json)$/

export function architectPrompt(job: Job): string {
  const docs = job.headFiles.filter(f => DOC.test(f) && f.split('/').length <= 3).slice(0, 25)
  const builds = job.headFiles.filter(f => BUILD.test(f) && f.split('/').length <= 3).slice(0, 25)
  const common = [
    `The code is in ${job.readRoot} (read it there with Read, Grep and Glob; paths below are relative to it).`,
    '',
    `Project outline (directories by size; tests excluded; ${job.sources.length} source files):`,
    outline(job.sources),
    '',
    docs.length ? `Docs worth reading first: ${docs.join(', ')}` : 'No README or architecture docs found.',
    builds.length ? `Build files: ${builds.join(', ')}` : '',
  ]
  if (job.archFrom) {
    return [
      `Update the architecture layers of this project. Layers made at commit ${job.archFrom} are already`,
      `in place (read them in ${job.archDir}/layers/). Since then files were added or moved that no box covers.`,
      'Call vr_check_arch first to see them, then rewrite only the layers that need it with vr_write_layer',
      '(same ids; add child layers where a group grew), and call vr_check_arch again until it says OK.',
      '',
      ...common,
    ].join('\n')
  }
  return [
    'Map the architecture of this project into layers, starting with the layer "overview".',
    'Write each layer with vr_write_layer, then call vr_check_arch and fix what it reports until it says OK.',
    '',
    ...common,
  ].join('\n')
}

export function writeLayerReply(job: Job, id: string, text: string): { ok: boolean; reply: string } {
  if (!LAYER_ID.test(id) || id.includes('~')) return { ok: false, reply: `bad layer id "${id}": use path-like ids such as "overview" or "jfsh/modules"` }
  const layer = parseLayer(text)
  const { errors, warnings } = lintLayer(id, layer)
  if (errors.length) return { ok: false, reply: `NOT written. Fix:\n- ${errors.join('\n- ')}${warnings.length ? `\nAlso:\n- ${warnings.join('\n- ')}` : ''}` }
  job.archTexts[id] = text
  const children = layer.nodes.map(n => n.target).filter((t): t is string => Boolean(t?.startsWith('layer:'))).map(t => t.slice(6))
  const todo = children.filter(c => !job.archTexts[c])
  return {
    ok: true,
    reply: `written layer "${id}" (${layer.nodes.length} boxes, ${layer.edges.length} edges).` +
      (warnings.length ? `\nWarnings:\n- ${warnings.join('\n- ')}` : '') +
      (todo.length ? `\nChild layers still to write: ${todo.join(', ')}` : ''),
  }
}

export function archOf(job: Job): Arch {
  return loadArch(job.archTexts)
}

export function checkReply(job: Job): { ok: boolean; reply: string } {
  const r = checkArch(archOf(job), job.sources)
  const lines: string[] = []
  if (!job.archTexts.overview) lines.push('There is no "overview" layer yet: write it first.')
  for (const m of r.missingLayers) lines.push(`"${m.from}" box "${m.node}" opens layer "${m.target}", which is not written yet.`)
  if (r.unreachable.length) lines.push(`Layers no box opens (remove them or link them): ${r.unreachable.join(', ')}`)
  if (r.emptyNodes.length) lines.push(`Boxes covering no file (check their @covers paths): ${r.emptyNodes.slice(0, 30).join(', ')}${r.emptyNodes.length > 30 ? ' …' : ''}`)
  if (r.uncovered.length) {
    const sample = r.uncovered.slice(0, 80)
    lines.push(`${r.uncovered.length} source file(s) no box covers${r.uncovered.length > sample.length ? ' (first 80)' : ''}:\n  ${sample.join('\n  ')}`)
  }
  const ok = r.ok && !r.unreachable.length
  return { ok, reply: ok ? `OK: ${r.layers} layers, ${r.nodes} boxes, every source file covered.` : lines.join('\n') }
}

// ---- the annotator -----------------------------------------------------------------------

const stat = (c: FileChange) => (c.kind === 'A' ? `new, +${c.added}` : c.kind === 'D' ? `deleted, −${c.removed}` : `+${c.added} −${c.removed}`)

export function annotatorPrompt(job: Job): string {
  const nodes = job.changedNodes ?? []
  const byLayer = new Map<string, ChangedNode[]>()
  for (const n of nodes) (byLayer.get(n.layer) ?? byLayer.set(n.layer, []).get(n.layer)!).push(n)
  const tests = job.changes.filter(c => isTestPath(c.path))
  const added = job.changes.reduce((a, c) => a + c.added, 0), removed = job.changes.reduce((a, c) => a + c.removed, 0)
  const lines = [
    `Annotate this changeset: ${job.label} — ${job.changes.length} files changed (+${added} −${removed}).`,
    `The code is in ${job.readRoot}. Read diffs with vr_diff.`,
    '',
    `Changed boxes (${nodes.length}), by layer:`,
  ]
  let shown = 0
  for (const [layer, list] of byLayer) {
    lines.push(`  layer ${layer}:`)
    for (const n of list) {
      if (shown++ > 400) break
      const fs = n.files.slice(0, 6).map(f => `${f.path} (${stat(f)})`).join(', ')
      lines.push(`    ${layer}/${n.node} — ${n.label} [${n.status}] — ${fs}${n.files.length > 6 ? `, +${n.files.length - 6} more` : ''}`)
    }
  }
  lines.push('', tests.length ? `Changed test files (${tests.length}):` : 'No test files changed.')
  for (const t of tests.slice(0, 80)) lines.push(`  ${t.path} (${stat(t)})`)
  lines.push('', 'Write the notes with vr_write_notes.')
  return lines.join('\n')
}

type RawNotes = { summary?: unknown; layers?: unknown; nodes?: unknown; tests?: unknown }

// Keeps what is well-formed and names what is not, so the annotator can fix it.
export function acceptNotes(job: Job, raw: unknown): { notes: NonNullable<Job['notes']>; problems: string[] } {
  const problems: string[] = []
  const notes: NonNullable<Job['notes']> = {}
  const r = (raw && typeof raw === 'object' ? raw : {}) as RawNotes
  const clip = (s: string, n: number, what: string) => {
    const t = s.replace(/\s+/g, ' ').trim()
    if ([...t].length > n) problems.push(`${what} is ${[...t].length} characters; keep it ≤ ${n}`)
    return [...t].slice(0, n).join('')
  }
  if (typeof r.summary === 'string') notes.summary = clip(r.summary, 110, 'summary')
  else problems.push('summary is missing')
  const layerIds = new Set(Object.keys(job.archTexts))
  const changed = new Set((job.changedNodes ?? []).map(n => `${n.layer}/${n.node}`))
  if (r.layers && typeof r.layers === 'object') {
    notes.layers = {}
    for (const [id, v] of Object.entries(r.layers as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      if (!layerIds.has(id)) { problems.push(`layers: no layer "${id}"`); continue }
      notes.layers[id] = clip(v, 110, `layers["${id}"]`)
    }
  }
  if (r.nodes && typeof r.nodes === 'object') {
    notes.nodes = {}
    for (const [k, v] of Object.entries(r.nodes as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      if (!changed.has(k)) { problems.push(`nodes: "${k}" is not one of the changed boxes`); continue }
      notes.nodes[k] = clip(v, 40, `nodes["${k}"]`)
    }
    const missing = [...changed].filter(k => !notes.nodes![k])
    if (missing.length) problems.push(`no note for ${missing.length} changed box(es): ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ' …' : ''}`)
  } else problems.push('nodes is missing')
  const t = r.tests as { related?: unknown } | undefined
  if (t && typeof t === 'object' && t.related && typeof t.related === 'object') {
    const files = new Set(job.headFiles)
    const related: RelatedTests = {}
    for (const [src, list] of Object.entries(t.related as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      const ok = list.filter((x): x is { file: string; cases?: unknown } => {
        const f = (x as { file?: unknown })?.file
        if (typeof f !== 'string') return false
        if (!files.has(f)) { problems.push(`tests: "${f}" is not a file at the head of this changeset`); return false }
        return true
      }).map(x => ({ file: x.file, cases: Array.isArray(x.cases) ? x.cases.filter((c): c is string => typeof c === 'string') : undefined }))
      if (ok.length) related[src] = ok
    }
    notes.tests = { related }
  }
  return { notes, problems }
}

// ---- progress ------------------------------------------------------------------------------

const STAGE_TEXT: Record<Stage, string> = {
  facts: 'Reading the changeset',
  arch: 'Mapping the architecture',
  notes: 'Writing change notes',
  materialize: 'Drawing the layers',
  done: 'Done',
  failed: 'Failed',
}

export function progressLines(job: Job, now: number, maxLog = 30): [string, 'title' | 'text' | 'muted' | 'error'][] {
  const secs = (ms: number) => `${Math.max(0, Math.round(ms / 1000))}s`
  const out: [string, 'title' | 'text' | 'muted' | 'error'][] = []
  out.push([`${STAGE_TEXT[job.stage]} · ${job.label}`, job.stage === 'failed' ? 'error' : 'title'])
  out.push([`${job.changes.length} files changed · ${job.sources.length} source files in the project · ${secs(now - job.started)} so far`, 'muted'])
  const steps: [Stage, string][] = [['facts', 'changeset'], ['arch', 'architecture'], ['notes', 'change notes'], ['materialize', 'layers']]
  const order: Stage[] = ['facts', 'arch', 'notes', 'materialize', 'done']
  const at = order.indexOf(job.stage === 'failed' ? 'facts' : job.stage)
  out.push([steps.map(([s, name]) => `${order.indexOf(s) < at || job.stage === 'done' ? '✓' : s === job.stage ? '▸' : '·'} ${name}`).join('   '), 'text'])
  if (job.agent) out.push([`${job.agent}: ${job.calls} tool calls · ${Object.keys(job.archTexts).length} layers · ${secs(now - job.stageStarted)} in this step`, 'muted'])
  if (job.error) out.push([job.error, 'error'])
  out.push(['', 'text'])
  for (const l of job.log.flatMap(x => x.split('\n')).slice(-maxLog)) out.push([l, 'muted'])
  return out
}
