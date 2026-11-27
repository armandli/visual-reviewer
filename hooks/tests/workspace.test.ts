import { expect, test } from 'claude-code/testing'

const props = { id: 'ws-1', plugin: 'visual-reviewer' }

const FILES: Record<string, string> = {
  overview: `flowchart TB
  api["api"]:::modified
  auth["auth"]:::modified
  legacy["legacy_auth"]:::removed
  api --> auth
  %% @desc api Routes call refresh()
  click api "layer:api"
  click auth "layer:auth"`,
  auth: `flowchart LR
  session["Session"]:::modified
  store["TokenStore"]:::added
  session --> store
  click session "layer:auth/session"`,
  'auth/session': `flowchart TB
  rotate["TokenStore.rotate()"]:::added`,
}
const fileFor = (path: string) => {
  const m = /\/layers\/(.+)\.mmd$/.exec(path)
  return m ? FILES[m[1]!] : undefined
}

// what the engine would answer beneath the plugin
function engine(on) {
  on('session.start', (_$, e) => e)
  on('command.register', () => ({ value: undefined }))
  on('ui.place', (_$, e) => ({ value: { isPlaced: true, requestId: e.id } }))
  on('fs.exists', (_$, e) => ({ value: fileFor(e.path) !== undefined }))
  on('fs.read', (_$, e) => ({ value: fileFor(e.path) ?? '' }))
}

test('/vr demo places a full-width workspace that clicks drill into', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const res = await $.command.run({ command: 'vr', args: 'demo' })
  expect(res.text ?? '').not.toContain('cannot draw')
  const ui = await $.ui.mount({ plugin: 'visual-reviewer', surface: 'terminal', component: 'Placed', requestId: 'ws-1', props })
  const OV = 'ws-p-layer:overview', AUTH = 'ws-p-layer:auth', SESSION = 'ws-p-layer:auth/session'
  expect(JSON.stringify(await ui.drawn({ in: 'ws-hdr' }))).toContain('visual-reviewer')
  const first = JSON.stringify(await ui.drawn({ in: OV }))
  expect(first).toContain('overview')
  expect(first).toContain('legacy_auth')

  // a click is posted with its pane and node; click the auth node twice to drill in
  await ui.post({ t: 'click', kind: 1, pane: 0, id: 'auth' }, { in: OV })
  await ui.post({ t: 'click', kind: 1, pane: 0, id: 'auth' }, { in: OV })
  expect(JSON.stringify(await ui.drawn({ in: AUTH }))).toContain('TokenStore')

  // drill again, into a third layer, then close it with x
  await ui.post({ t: 'click', kind: 1, pane: 1, id: 'session' }, { in: AUTH })
  await ui.post({ t: 'click', kind: 1, pane: 1, id: 'session' }, { in: AUTH })
  expect(JSON.stringify(await ui.drawn({ in: SESSION }))).toContain('TokenStore.rotate()')
  await ui.post({ t: 'key', key: 'x' }, { in: SESSION })
  const clients = JSON.stringify(await ui.find({ type: 'Box' }))
  expect(clients).not.toContain('ws-p-layer:auth/session')
  await ui.unmount()
})

test('a real pointer click on a node selects it', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'vr', args: 'demo' })
  const ui = await $.ui.mount({ plugin: 'visual-reviewer', surface: 'terminal', component: 'Placed', requestId: 'ws-1', props })
  const OV = 'ws-p-layer:overview'
  const tree = await ui.find({ type: 'Client', key: OV })
  const regions = (tree?.props?.props?.regions ?? []) as [number, number, number, number, number, number, string][]
  const api = regions.find(r => r[4] === 1 && r[6] === 'api')
  expect(api).toBeDefined()
  await ui.pointer({ type: 'down', x: api![0] + 2, y: api![1] + 1, button: 'left', in: OV })
  await ui.pointer({ type: 'up', x: api![0] + 2, y: api![1] + 1, button: 'left', in: OV })
  expect(JSON.stringify(await ui.drawn({ in: OV }))).toContain('Routes call refresh()  · click again: open layer')
  await ui.unmount()
})

test('/vr close and q close the workspace: its row draws nothing', async ($, on) => {
  engine(on)
  on('ui.render', { component: 'Placed' }, () => ({ type: 'Box', props: {}, children: [] }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'vr', args: 'demo' })
  const ui = await $.ui.mount({ plugin: 'visual-reviewer', surface: 'terminal', component: 'Placed', requestId: 'ws-1', props })
  expect(JSON.stringify(await ui.find({ type: 'Client', key: 'ws-hdr' }))).toContain('ws-hdr')
  const res = await $.command.run({ command: 'vr', args: 'close' })
  expect(res.text).toBe('closed')
  expect(JSON.stringify(await ui.find({ type: 'Client', key: 'ws-hdr' }) ?? null)).toBe('null')
  expect((await $.command.run({ command: 'vr', args: 'close' })).text).toBe('no workspace is open')
  // q inside a fresh workspace closes it too
  await $.command.run({ command: 'vr', args: 'demo' })
  const ui2 = await $.ui.mount({ plugin: 'visual-reviewer', surface: 'terminal', component: 'Placed', requestId: 'ws-2', props: { id: 'ws-2', plugin: 'visual-reviewer' } })
  await ui2.post({ t: 'key', key: 'q' }, { in: 'ws-hdr' })
  expect(JSON.stringify(await ui2.find({ type: 'Client', key: 'ws-hdr' }) ?? null)).toBe('null')
  await ui.unmount()
  await ui2.unmount()
})
