import { expect, test } from 'claude-code/testing'

// A fake repo: one commit that rewrites src/big.cpp (1,500 lines) and adds tests.
const LAYERS: Record<string, string> = {
  overview: `flowchart TB
  big["big.cpp"]:::modified
  util["util"]
  big --> util
  %% @desc big Rewritten
  click big "diff:src/big.cpp"`,
}
const bigDiff = () => {
  const out = ['diff --git a/src/big.cpp b/src/big.cpp', 'index 1..2 100644', '--- a/src/big.cpp', '+++ b/src/big.cpp']
  for (let h = 0; h < 30; h++) {
    out.push(`@@ -${h * 60 + 1},50 +${h * 60 + 1},50 @@ void f${h}()`)
    for (let i = 0; i < 25; i++) {
      out.push(`   int keep_${h}_${i} = compute(${i}, "context line with some text in it");`)
      out.push(`-  int value_${h}_${i} = old_call(alpha, beta, ${i});`)
      out.push(`+  int value_${h}_${i} = new_call(alpha, gamma, ${i});`)
    }
  }
  return out.join('\n') + '\n'
}
const TEST_SRC = Array.from({ length: 40 }, (_, i) => `TEST(Big, Case${i}) {\n  EXPECT_EQ(f${i}(), ${i});\n}\n`).join('')
const TEST_DIFF = `diff --git a/tests/big_test.cpp b/tests/big_test.cpp\n@@ -1,0 +1,${TEST_SRC.split('\n').length} @@\n` +
  TEST_SRC.split('\n').filter(Boolean).map(l => '+' + l).join('\n') + '\n'

function engine(on) {
  on('session.start', (_$, e) => e)
  on('command.register', () => ({ value: undefined }))
  on('ui.place', (_$, e) => ({ value: { isPlaced: true, requestId: e.id } }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.exists', (_$, e) => ({ value: /\/layers\/overview\.mmd$/.test(e.path) }))
  on('fs.read', (_$, e) => ({ value: /\/layers\/(.+)\.mmd$/.test(e.path) ? LAYERS[/\/layers\/(.+)\.mmd$/.exec(e.path)![1]!] ?? '' : '' }))
  on('process.run', (_$, e) => {
    const a = e.argv.join(' ')
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    const fail = () => ({ value: { exitCode: 1, stdout: '', stderr: 'no', isStdoutTruncated: false, isStderrTruncated: false } })
    if (a === 'git rev-parse --show-toplevel') return ok('/repo\n')
    if (a.startsWith('git show-ref')) return fail()
    if (a.startsWith('git rev-parse --verify --short')) return ok('abc1234\n')
    if (a.includes('--numstat')) return ok('750\t750\tsrc/big.cpp\n120\t0\ttests/big_test.cpp\n')
    if (a.endsWith('-- src/big.cpp')) return ok(bigDiff())
    if (a.endsWith('-- tests/big_test.cpp')) return ok(TEST_DIFF)
    if (a === 'git show abc1234:tests/big_test.cpp') return ok(TEST_SRC)
    return fail()
  })
}

test('/vr <commit> resolves through git and every Client stays under the tree cap', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const res = await $.command.run({ command: 'vr', args: 'abc1234' })
  expect(res.text ?? '').toBe('')
  const ui = await $.ui.mount({ plugin: 'visual-reviewer', surface: 'terminal', component: 'Placed', requestId: 'ws-1', props: { id: 'ws-1', plugin: 'visual-reviewer' } })
  // a big screen: 230 columns, then taller
  await ui.post({ t: 'size', w: 230 }, { in: 'ws-hdr' })
  for (let i = 0; i < 5; i++) await ui.post({ t: 'key', key: '+' }, { in: 'ws-hdr' })
  const OV = 'ws-p-layer:overview'
  await ui.post({ t: 'click', kind: 1, pane: 0, id: 'big' }, { in: OV })
  await ui.post({ t: 'click', kind: 1, pane: 0, id: 'big' }, { in: OV })
  const DIFF = 'ws-p-diff:src/big.cpp'
  const diff = JSON.stringify(await ui.drawn({ in: DIFF }))
  expect(diff).toContain('Tests changed in this changeset')
  expect(diff).toContain('Case0')
  expect(diff).toContain('new_call')
  // open a test case, then side by side, then zoom: the densest drawings there are
  await ui.post({ t: 'click', kind: 5, pane: 1, id: 'diff:tests/big_test.cpp#L5' }, { in: DIFF })
  await ui.post({ t: 'key', key: '[' }, { in: DIFF })
  await ui.post({ t: 'key', key: 'u' }, { in: DIFF })
  for (const key of ['ws-hdr', OV, DIFF, 'ws-p-diff:tests/big_test.cpp']) {
    const size = JSON.stringify(await ui.drawn({ in: key })).length
    expect(size).toBeLessThan(100000)
  }
  await ui.post({ t: 'key', key: 'z' }, { in: DIFF })
  const zoomed = JSON.stringify(await ui.drawn({ in: DIFF }))
  expect(zoomed).toContain('side by side')
  expect(zoomed.length).toBeLessThan(100000)
  await ui.unmount()
})
