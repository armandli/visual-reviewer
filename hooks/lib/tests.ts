// Test files and test cases: which paths are tests, where each case is, which changed.
// Tests never appear in the diagrams; the final (diff) layer links to them.

import type { DiffModel } from './diffmodel.ts'

export type TestCase = { name: string; short: string; line: number; end: number }

export function isTestPath(p: string): boolean {
  const f = p.split('/').pop() ?? p
  if (/(^|\/)(tests?|__tests__|testing|spec)\//i.test(p)) return true
  if (/(_test|_tests|_unittest|-test|\.test|\.spec)\.(c|cc|cpp|cxx|h|hh|hpp|py|js|jsx|ts|tsx|mjs|cjs)$/i.test(f)) return true
  if (/^test_.*\.(py|cpp|cc|cxx)$/i.test(f)) return true
  if (/^conftest\.py$/.test(f)) return true
  return false
}

const lang = (p: string) =>
  /\.(c|cc|cpp|cxx|h|hh|hpp)$/i.test(p) ? 'cpp' : /\.py$/i.test(p) ? 'py' : /\.(js|jsx|ts|tsx|mjs|cjs)$/i.test(p) ? 'js' : 'other'

export function parseCases(path: string, text: string): TestCase[] {
  const lines = text.split('\n')
  const found: { name: string; short: string; line: number }[] = []
  const L = lang(path)
  let cls: { name: string; indent: number } | undefined
  const describes: { name: string; indent: number }[] = []
  lines.forEach((raw, i) => {
    const line = i + 1
    if (L === 'cpp') {
      const g = /^\s*(?:TEST|TEST_F|TEST_P|TYPED_TEST|TYPED_TEST_P|FRIEND_TEST)\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)/.exec(raw)
      if (g) { found.push({ name: `${g[1]}.${g[2]}`, short: g[2]!, line }); return }
      const c2 = /^\s*(?:TEST_CASE|SCENARIO|TEST_CASE_METHOD\s*\(\s*\w+\s*,)\s*\(?\s*"([^"]+)"/.exec(raw)
      if (c2) found.push({ name: c2[1]!, short: c2[1]!, line })
    } else if (L === 'py') {
      const indent = raw.length - raw.trimStart().length
      const c = /^(\s*)class\s+(\w+)/.exec(raw)
      if (c) { cls = /^Test|Test$|TestCase/.test(c[2]!) ? { name: c[2]!, indent } : undefined; return }
      if (cls && raw.trim() && indent <= cls.indent) cls = undefined
      const d = /^(\s*)(?:async\s+)?def\s+(test\w*)\s*\(/.exec(raw)
      if (d) found.push({ name: cls ? `${cls.name}.${d[2]}` : d[2]!, short: d[2]!, line })
    } else if (L === 'js') {
      const indent = raw.length - raw.trimStart().length
      while (describes.length && raw.trim() && indent <= describes[describes.length - 1]!.indent && !/^\s*[})\]]/.test(raw)) describes.pop()
      const d = /^\s*describe(?:\.\w+)?\s*\(\s*(['"`])(.+?)\1/.exec(raw)
      if (d) { describes.push({ name: d[2]!, indent }); return }
      const t = /^\s*(?:it|test)(?:\.\w+)?\s*\(\s*(['"`])(.+?)\1/.exec(raw)
      if (t) {
        const prefix = describes.map(x => x.name).join(' › ')
        found.push({ name: prefix ? `${prefix} › ${t[2]}` : t[2]!, short: t[2]!, line })
      }
    }
  })
  const last = lines.length && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
  return found.map((f, i) => ({ ...f, end: i + 1 < found.length ? found[i + 1]!.line - 1 : last }))
}

// Cases whose lines the diff adds to or removes from (new-side line numbers).
export function changedCases(cases: TestCase[], model: DiffModel | undefined): Set<string> {
  const out = new Set<string>()
  if (!model) return out
  const touched: number[] = []
  for (const r of model.rows) {
    if (r.k === 'add' && r.new !== undefined) touched.push(r.new)
    else if (r.k === 'del' && r.at !== undefined) touched.push(r.at)
  }
  for (const c of cases) if (touched.some(n => n >= c.line && n <= c.end + 1)) out.add(c.name)
  return out
}

export const caseMatches = (c: TestCase, want: string) => c.name === want || c.short === want || c.name.endsWith('.' + want)

// tests.json, written by the generator: source path -> related test files and cases.
export type RelatedTests = Record<string, { file: string; cases?: string[] }[]>

export function parseTestsJson(text: string): RelatedTests | undefined {
  try {
    const j = JSON.parse(text) as { related?: unknown }
    if (!j || typeof j !== 'object' || !j.related || typeof j.related !== 'object') return undefined
    const out: RelatedTests = {}
    for (const [src, list] of Object.entries(j.related as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      out[src] = list
        .filter((x): x is { file: string; cases?: unknown } => !!x && typeof (x as { file?: unknown }).file === 'string')
        .map(x => ({ file: x.file, cases: Array.isArray(x.cases) ? x.cases.filter((s): s is string => typeof s === 'string') : undefined }))
    }
    return out
  } catch {
    return undefined
  }
}
