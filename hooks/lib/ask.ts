// Asking questions about the review from inside the workspace: the draft line, what the
// reviewer is looking at (shared with the normal prompt's context), and the answers drawn
// with links back into the review. Pure; register.ts runs the answering agent.

import { blank, put, type Canvas } from './canvas.ts'
import type { Link } from './diffpane.ts'
import { wrap } from './layout.ts'
import { INK } from './palette.ts'

export type QA = { q: string; a?: string; about: string; error?: string }
export type AskState = {
  history: QA[]
  draft: string
  cursor: number // in code points
  pending?: { agentId?: string; calls: number; last: string }
}

export const newAsk = (): AskState => ({ history: [], draft: '', cursor: 0 })

const SPECIAL = new Set(['up', 'down', 'left', 'right', 'return', 'enter', 'tab', 'backspace', 'delete', 'pageup', 'pagedown',
  'home', 'end', 'escape', 'insert', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12'])

// One key into the draft line. 'submit' hands back the question to ask.
export function editDraft(s: AskState, key: string, ctrl = false): 'submit' | 'edit' | 'pass' {
  const cs = [...s.draft]
  const at = Math.max(0, Math.min(s.cursor, cs.length))
  const set = (chars: string[], cursor: number) => { s.draft = chars.join(''); s.cursor = cursor }
  if (ctrl) {
    if (key === 'u') { set(cs.slice(at), 0); return 'edit' }
    if (key === 'k') { set(cs.slice(0, at), at); return 'edit' }
    if (key === 'a') { s.cursor = 0; return 'edit' }
    if (key === 'e') { s.cursor = cs.length; return 'edit' }
    if (key === 'w') {
      let i = at
      while (i > 0 && cs[i - 1] === ' ') i--
      while (i > 0 && cs[i - 1] !== ' ') i--
      set([...cs.slice(0, i), ...cs.slice(at)], i)
      return 'edit'
    }
    return 'pass'
  }
  switch (key) {
    case 'return': case 'enter': return s.draft.trim() ? 'submit' : 'edit'
    case 'backspace': if (at > 0) set([...cs.slice(0, at - 1), ...cs.slice(at)], at - 1); return 'edit'
    case 'delete': if (at < cs.length) set([...cs.slice(0, at), ...cs.slice(at + 1)], at); return 'edit'
    case 'left': s.cursor = Math.max(0, at - 1); return 'edit'
    case 'right': s.cursor = Math.min(cs.length, at + 1); return 'edit'
    case 'home': s.cursor = 0; return 'edit'
    case 'end': s.cursor = cs.length; return 'edit'
    case 'space': set([...cs.slice(0, at), ' ', ...cs.slice(at)], at + 1); return 'edit'
  }
  if (SPECIAL.has(key)) return 'pass'
  // a typed character, or pasted text arriving as one string
  const text = [...key.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '')]
  if (!text.length) return 'pass'
  set([...cs.slice(0, at), ...text, ...cs.slice(at)], at + text.length)
  return 'edit'
}

// The draft as the pane's last line shows it: the end that holds the cursor, with a caret.
export function draftLine(s: AskState, width: number): string {
  const cs = [...s.draft]
  const at = Math.max(0, Math.min(s.cursor, cs.length))
  const line = [...cs.slice(0, at), '▏', ...cs.slice(at)]
  const room = Math.max(4, width - 2)
  const start = Math.max(0, Math.min(at + 1 - room, line.length - room))
  return '› ' + line.slice(Math.max(0, start), Math.max(0, start) + room).join('')
}

// ---- what the reviewer is looking at -------------------------------------------------------

export type Focus = {
  review: string // "commit c2a2f6e (git diff c2a2f6e^..c2a2f6e) in /repo"
  pane?: string // "layer jfsh/modules (jfsh · Modules)", "diff of src/a.cpp, at hunk @@ … @@", …
  selected?: string // "box module.cpp — zmodload, autoload… — opens layer jfsh/modules/framework"
  others: string[] // other open panes
  cache?: string
}

export function describeFocus(f: Focus): string {
  const lines = [`Review: ${f.review}.`]
  if (f.pane) lines.push(`Focused pane: ${f.pane}.`)
  if (f.selected) lines.push(`Selected box: ${f.selected}.`)
  if (f.others.length) lines.push(`Also open: ${f.others.join('; ')}.`)
  if (f.cache) lines.push(`Review layers (mermaid) are in ${f.cache}/layers/; change notes in ${f.cache}/notes.json.`)
  return lines.join('\n')
}

export function promptContext(f: Focus): string {
  return [
    'The user has the visual-reviewer workspace open (a code-review view of a changeset drawn above the prompt).',
    'Words like "this", "here" or "that change" in their message most likely refer to what it shows:',
    describeFocus(f),
  ].join('\n')
}

export function answerPrompt(f: Focus, question: string, history: QA[]): string {
  const prior = history.filter(h => h.a).slice(-4)
  return [
    'A reviewer is reading a changeset in visual-reviewer and asks a question about it.',
    describeFocus(f),
    '',
    prior.length ? 'Earlier in this review they asked:' : '',
    ...prior.map(h => `Q: ${h.q}\nA: ${h.a!.slice(0, 1500)}`),
    '',
    `Their question: ${question}`,
    '',
    'Read what you need (vr_diff for this changeset\'s diffs, Read/Grep/Glob for code), then answer.',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n')
}

// ---- drawing the conversation --------------------------------------------------------------

const PATH = /`?((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:cpp|cxx|cc|c|hpp|hh|h|py|jsx|js|tsx|ts|mjs|cjs|md|json|ya?ml|toml|txt|sh|cmake|mmd)(?![A-Za-z0-9]))(?::(\d+)(?:[-–]\d+)?)?`?/g

// Turns a file reference into a repo path the review knows, and whether the changeset changed it.
export type Resolve = (ref: string) => { path: string; changed: boolean } | undefined

// Links for file references in a line: a changed file opens its diff, any other its source.
export function findLinks(line: string, resolve: Resolve): { start: number; len: number; id: string }[] {
  const out: { start: number; len: number; id: string }[] = []
  for (const m of line.matchAll(PATH)) {
    const hit = resolve(m[1]!.replace(/^\.\//, ''))
    if (!hit) continue
    const anchor = m[2] ? `#L${m[2]}` : ''
    const before = [...line.slice(0, m.index)].length
    out.push({ start: before, len: [...m[0]].length, id: `${hit.changed ? 'diff' : 'src'}:${hit.path}${anchor}` })
  }
  return out
}

// Changed files by full path or by a unique file name; other paths with a directory as given.
export function resolverFor(changed: string[]): Resolve {
  const set = new Set(changed)
  const byName = new Map<string, string[]>()
  for (const p of changed) { const n = p.split('/').pop()!; byName.set(n, [...(byName.get(n) ?? []), p]) }
  return ref => {
    if (set.has(ref)) return { path: ref, changed: true }
    const tail = changed.filter(p => p.endsWith('/' + ref))
    if (tail.length === 1) return { path: tail[0]!, changed: true }
    if (!ref.includes('/')) { const n = byName.get(ref); return n?.length === 1 ? { path: n[0]!, changed: true } : undefined }
    return { path: ref, changed: false }
  }
}

export function renderAsk(s: AskState, width: number, resolve: Resolve): { canvas: Canvas; links: Link[] } {
  const W = Math.max(20, width)
  type Row = { text: string; ink: number; links?: { start: number; len: number; id: string }[] }
  const rows: Row[] = []
  const push = (text: string, ink: number, indent = 0) => {
    for (const piece of wrap(text, W - 2 - indent)) {
      const t = ' '.repeat(indent) + piece
      rows.push({ text: t, ink, links: findLinks(t, resolve) })
    }
  }
  if (!s.history.length) {
    push('Ask about anything in this review: why a change was made, what a box does, what could break.', INK.MUTED)
    push('The question carries what you are looking at (the focused pane, the selected box, the open diff).', INK.MUTED)
    push('Type below and press Enter. Click another pane to go back to navigating.', INK.MUTED)
  }
  for (const h of s.history) {
    rows.push({ text: '', ink: INK.TEXT })
    push(`› ${h.q}`, INK.TITLE)
    push(`  about: ${h.about}`, INK.MUTED)
    if (h.error) { push(h.error, INK.DEL, 2); continue }
    if (h.a === undefined) continue
    let code = false
    for (const raw of h.a.replace(/\r/g, '').split('\n')) {
      if (/^\s*```/.test(raw)) { code = !code; continue }
      if (code) { rows.push({ text: '  │ ' + raw.replace(/\t/g, '    '), ink: INK.MUTED }); continue }
      const line = raw.replace(/\*\*(.+?)\*\*/g, '$1').replace(/^#+\s*/, '')
      const heading = /^#+\s/.test(raw)
      if (!line.trim()) { rows.push({ text: '', ink: INK.TEXT }); continue }
      const bullet = /^\s*([-*•]|\d+\.)\s+/.exec(line)
      if (bullet) push(line.trim(), INK.TEXT, 4)
      else push(line, heading ? INK.BOLD : INK.TEXT, 2)
    }
  }
  if (s.pending) {
    rows.push({ text: '', ink: INK.TEXT })
    push(`  … thinking${s.pending.calls ? ` · ${s.pending.calls} lookups` : ''}${s.pending.last ? ` · ${s.pending.last}` : ''}`, INK.MUTED)
  }
  const c = blank(W, Math.max(1, rows.length), INK.TEXT)
  const links: Link[] = []
  rows.forEach((r, y) => {
    put(c, 1, y, r.text, r.ink)
    for (const l of r.links ?? []) {
      put(c, 1 + l.start, y, [...r.text].slice(l.start, l.start + l.len).join(''), INK.LINK)
      links.push({ x: 1 + l.start, y, w: l.len, h: 1, id: l.id })
    }
  })
  return { canvas: c, links }
}

export const shortAbout = (f: Focus) => (f.selected ?? f.pane ?? f.review).split(' — ')[0]!.slice(0, 80)
