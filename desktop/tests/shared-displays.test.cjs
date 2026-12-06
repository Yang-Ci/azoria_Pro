const assert = require('node:assert/strict')
const { test } = require('node:test')
const { mkdtemp, rm, readFile, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')
const filename = path.resolve(__dirname, '../src/main/shared-displays.ts')
const compiled = new Module(filename, module)
compiled.paths = module.paths
compiled._compile(buildSync({ entryPoints: [filename], bundle: true, platform: 'node', format: 'cjs', write: false }).outputFiles[0].text, filename)
const { SharedDisplayManager, suspendDisplay, restoreDisplay } = compiled.exports

function makeLayout() {
  return { layoutMode: 1, monitors: ['eDP-1', 'HDMI-1', 'DP-2'].map((connector, i) => ({ connector, builtin: i === 0,
    modes: [{ id: 'mode', preferred: true, width: 1920, height: 1080 }] })),
    groups: ['eDP-1', 'HDMI-1', 'DP-2'].map((connector, i) => ({ x: i * 1920, y: 0, scale: 1, transform: 0,
      primary: connector === 'HDMI-1', monitors: [{ connector, mode: 'mode' }] })) }
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'yangci-shared-display-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const original = makeLayout()
  let current = structuredClone(original), input = 'hdmi2', sleeping = false, listener
  const displays = [{ id: 'shared', name: 'AOC Screen', model: 'Screen', connector: 'HDMI-A-1' },
    { id: 'private', name: 'Portable', model: 'Portable', connector: 'DP-2' }]
  const calls = []
  const backend = { capture: async () => structuredClone(current), isolate: async () => { throw Error('must not power off all outputs') },
    restore: async layout => {
      const saved = JSON.parse(await readFile(path.join(directory, 'shared-displays.json'), 'utf8'))
      calls.push({ layout: structuredClone(layout), recoverySavedBeforeApply: saved.recoveries.length > 0 })
      current = structuredClone(layout)
    } }
  const monitor = { displaySummaries: () => structuredClone(displays), readDisplayInput: async () => input,
    coordinateBrightness: async work => work(),
    onInputChange: cb => { listener = cb; return () => { listener = undefined } } }
  const manager = new SharedDisplayManager(directory, monitor, backend, () => sleeping)
  await manager.initialize()
  const configure = input => manager.save({ enabled: true, displays: [{ displayId: 'shared', input }] })
  return { manager, directory, original, calls, monitor, backend, configure,
    setInput: value => { input = value }, setPowerOff: value => { sleeping = value },
    layout: () => structuredClone(current), setLayout: value => { current = structuredClone(value) },
    displays, kick: () => listener?.(), hasListener: () => !!listener }
}

test('auto mode never infers the local socket from EDID, OS, or the current global source', async t => {
  const f = await fixture(t)
  await f.configure('auto')
  f.setInput('hdmi1')
  await f.manager.sync()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.manager.snapshot().learnedInputs, [])
})

test('a visible local interaction learns the physical input with HDMI connector name normalization', async t => {
  const f = await fixture(t)
  await f.configure('auto')
  await f.manager.observeInteraction({ x: 2000, y: 200, displayName: 'Screen' })
  assert.deepEqual(f.manager.snapshot().learnedInputs, [{ displayId: 'shared', input: 'hdmi2' }])
  f.setInput('hdmi1')
  await f.manager.sync()
  assert.deepEqual(f.layout().groups.flatMap(g => g.monitors.map(m => m.connector)), ['eDP-1', 'DP-2'])
  assert.equal(f.calls[0].recoverySavedBeforeApply, true)
  assert.deepEqual(f.manager.snapshot().suspendedDisplayIds, ['shared'])
  f.setInput('hdmi2')
  await f.manager.sync()
  assert.deepEqual(f.layout().groups, f.original.groups)
  assert.deepEqual(f.manager.snapshot().suspendedDisplayIds, [])
})

test('clicks on another screen, ambiguous model labels and mirrored displays cannot teach a socket', async t => {
  const f = await fixture(t)
  await f.configure('auto')
  await f.manager.observeInteraction({ x: 0, y: 0, displayName: 'Portable' })
  assert.deepEqual(f.manager.snapshot().learnedInputs, [])
  f.manager.lastObservationAt = 0
  f.displays[1].model = 'Screen'
  await f.manager.observeInteraction({ x: 2000, y: 0, displayName: 'Screen' })
  assert.deepEqual(f.manager.snapshot().learnedInputs, [])
  f.displays[1].model = 'Portable'
  f.manager.lastObservationAt = 0
  const mirrored = f.layout()
  mirrored.groups[1].monitors.push({ connector: 'eDP-1', mode: 'mode' })
  f.setLayout(mirrored)
  await f.manager.observeInteraction({ x: 2000, y: 0, displayName: 'Screen' })
  assert.deepEqual(f.manager.snapshot().learnedInputs, [])
})

test('an unreadable or unknown source retains the last usable desktop', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  f.setInput(null)
  await f.manager.sync()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.layout(), f.original)
})

test('repeated source samples are idempotent and cannot overwrite the original recovery layout', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  f.setInput('hdmi1')
  await f.manager.sync()
  const saved = await readFile(path.join(f.directory, 'shared-displays.json'), 'utf8')
  await Promise.all([f.manager.sync(), f.manager.sync(), f.manager.sync()])
  assert.equal(f.calls.length, 1)
  assert.equal(await readFile(path.join(f.directory, 'shared-displays.json'), 'utf8'), saved)
})

test('changing the mapping and the explicit recovery action restore outputs before disabling handoff', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  f.setInput('hdmi1'); await f.manager.sync()
  await f.manager.restore()
  assert.deepEqual(f.layout().groups, f.original.groups)
  assert.equal(f.manager.snapshot().enabled, false)
  await f.configure('hdmi2'); await f.manager.sync()
  await f.manager.save({ enabled: false, displays: [] })
  assert.deepEqual(f.layout().groups, f.original.groups)
})

test('handoff never disables the last remaining screen', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  const only = f.layout(); only.groups = [only.groups[1]]; f.setLayout(only)
  f.setInput('hdmi1'); await f.manager.sync()
  assert.match(f.manager.snapshot().error, /最后一块/)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.manager.snapshot().suspendedDisplayIds, [])
})

test('restart preserves the recovery layout and restores when the local input becomes active', async t => {
  const f = await fixture(t)
  await f.configure('auto')
  await f.manager.observeInteraction({ x: 2000, y: 200, displayName: 'Screen' })
  f.setInput('hdmi1'); await f.manager.sync()
  const restarted = new SharedDisplayManager(f.directory, f.monitor, f.backend)
  await restarted.initialize()
  assert.deepEqual(restarted.snapshot().learnedInputs, [{ displayId: 'shared', input: 'hdmi2' }])
  f.setInput('hdmi2'); await restarted.sync()
  assert.deepEqual(f.layout().groups, f.original.groups)
})

test('OS application failure retains recovery for retry rather than losing the desktop layout', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  const restore = f.backend.restore
  f.backend.restore = async () => { throw Error('Compositor failure') }
  f.setInput('hdmi1'); await f.manager.sync()
  assert.match(f.manager.snapshot().error, /Compositor failure/)
  assert.deepEqual(f.manager.snapshot().suspendedDisplayIds, ['shared'])
  f.backend.restore = restore
  await f.manager.sync()
  f.setInput('hdmi2'); await f.manager.sync()
  assert.deepEqual(f.layout().groups, f.original.groups)
})

test('power scheduling prevents auto handoff from waking intentionally sleeping screens', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  f.setInput('hdmi1'); await f.manager.sync()
  const applied = f.calls.length
  f.setPowerOff(true); f.setInput('hdmi2'); await f.manager.sync()
  assert.equal(f.calls.length, applied)
  await assert.rejects(f.manager.restore(), /先恢复外接屏电源/)
  f.setPowerOff(false); await f.manager.sync()
  assert.deepEqual(f.layout().groups, f.original.groups)
})

test('automatic restoration keeps new and rearranged screens and does not revive other suspended screens', () => {
  const original = makeLayout()
  const suspended = suspendDisplay(original, 'HDMI-1')
  const current = structuredClone(suspended)
  current.groups[0].x = 100
  current.groups[1].x = 2020
  current.monitors.push({ connector: 'DP-3', builtin: false, modes: [{ id: 'mode', width: 1920, height: 1080 }] })
  current.groups.push({ x: 3940, y: 0, scale: 1, transform: 0, primary: false, monitors: [{ connector: 'DP-3', mode: 'mode' }] })
  const restored = restoreDisplay(current, { displayId: 'shared', connector: 'HDMI-1', original, suspended })
  assert.deepEqual(restored.groups.flatMap(g => g.monitors.map(m => m.connector)), ['eDP-1', 'DP-2', 'DP-3', 'HDMI-1'])
  assert.equal(restored.groups[1].x - restored.groups[0].x, 1920)
})

test('changed connector identity invalidates auto learning and never guesses the new socket', async t => {
  const f = await fixture(t)
  await f.configure('auto')
  await f.manager.observeInteraction({ x: 2000, y: 200, displayName: 'Screen' })
  f.displays[0].connector = 'HDMI-A-2'
  f.setInput('hdmi1'); await f.manager.sync()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.manager.snapshot().learnedInputs, [])
})

test('relearning after a cable change updates the source instead of keeping an OS-specific mapping', async t => {
  const f = await fixture(t)
  await f.configure('auto')
  await f.manager.observeInteraction({ x: 2000, y: 200, displayName: 'Screen' })
  f.manager.lastObservationAt = 0
  f.setInput('hdmi1')
  await f.manager.observeInteraction({ x: 2000, y: 200, displayName: 'Screen' })
  assert.deepEqual(f.manager.snapshot().learnedInputs, [{ displayId: 'shared', input: 'hdmi1' }])
  await f.manager.sync()
  assert.deepEqual(f.calls, [])
})

test('removing a bridge monitor compacts disconnected desktop regions and preserves the original for restoration', () => {
  const original = makeLayout()
  const suspended = suspendDisplay(original, 'HDMI-1')
  assert.deepEqual(suspended.groups.map(group => group.x), [0, 1920])
  assert.deepEqual(restoreDisplay(suspended, { displayId: 'shared', connector: 'HDMI-1', original, suspended }).groups, original.groups)
  assert.deepEqual(original.groups.map(group => group.x), [0, 1920, 3840], 'Suspension cannot mutate the recovery snapshot')
})

test('compositor normalization after suspension is not mistaken for a user rearrangement', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  const restore = f.backend.restore
  f.backend.restore = async layout => {
    await restore(layout)
    if (!layout.groups.some(group => group.monitors.some(monitor => monitor.connector === 'HDMI-1'))) {
      const actual = f.layout()
      actual.groups[0].y = 1080
      actual.groups[1].x = 1720
      actual.groups[1].y = 0
      f.setLayout(actual)
    }
  }
  f.setInput('hdmi1'); await f.manager.sync()
  f.setInput('hdmi2'); await f.manager.sync()
  assert.deepEqual(f.layout().groups, f.original.groups)
})

test('GNOME rearranging the remaining outputs when the input returns still restores the original layout', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  f.setInput('hdmi1'); await f.manager.sync()
  const reconnected = f.layout()
  reconnected.groups[0].y = 1080
  reconnected.groups[1].x = 1720
  reconnected.groups[1].y = 0
  f.setLayout(reconnected)
  f.setInput('hdmi2'); await f.manager.sync()
  assert.deepEqual(f.layout().groups, f.original.groups)
})

test('GNOME automatically re-enabling the shared output does not bypass restoration of its saved position', () => {
  const original = makeLayout(), suspended = suspendDisplay(original, 'HDMI-1'), current = structuredClone(original)
  current.groups[1].x = 5760
  const restored = restoreDisplay(current, { displayId: 'shared', connector: 'HDMI-1', original, suspended })
  assert.deepEqual(restored.groups, original.groups)
})

test('a failed desktop restore retains recovery data and succeeds on the next source sample', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  f.setInput('hdmi1'); await f.manager.sync()
  const restore = f.backend.restore
  f.backend.restore = async () => { throw Error('Restore busy') }
  f.setInput('hdmi2'); await f.manager.sync()
  assert.deepEqual(f.manager.snapshot().suspendedDisplayIds, ['shared'])
  f.backend.restore = restore
  await f.manager.sync()
  assert.deepEqual(f.layout().groups, f.original.groups)
})

test('disconnecting a suspended screen retains recovery until it is available again', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  f.setInput('hdmi1'); await f.manager.sync()
  const current = f.layout()
  const absent = structuredClone(current); absent.monitors = absent.monitors.filter(m => m.connector !== 'HDMI-1')
  f.setLayout(absent); f.setInput('hdmi2'); await f.manager.sync()
  assert.deepEqual(f.manager.snapshot().suspendedDisplayIds, ['shared'])
  f.setLayout(current); await f.manager.sync()
  assert.deepEqual(f.layout().groups, f.original.groups)
})

test('corrupt recovery files are left untouched', async t => {
  const f = await fixture(t)
  const file = path.join(f.directory, 'shared-displays.json')
  await writeFile(file, '{broken recovery')
  const restarted = new SharedDisplayManager(f.directory, f.monitor, f.backend)
  await restarted.initialize(); await restarted.sync()
  assert.match(restarted.snapshot().error, /原文件已保留/)
  assert.equal(await readFile(file, 'utf8'), '{broken recovery')
})

test('input-change wakeups are coalesced and lifecycle listeners are removed on shutdown', async t => {
  const f = await fixture(t)
  await f.configure('hdmi2')
  f.manager.start(); t.after(() => f.manager.stop())
  assert.equal(f.hasListener(), true)
  f.setInput('hdmi1'); f.kick(); f.kick()
  await f.manager.sync()
  assert.equal(f.calls.length, 1)
  f.manager.stop()
  assert.equal(f.hasListener(), false)
})

test('Touch icons follow confirmed bindings for the resolved target and direct displays', async t => {
  const { manager, monitor, configure, setInput } = await fixture(t)
  const hostIcon = { linux: 'l', darwin: 'm', win32: 'w' }[process.platform]
  const target = input => ({ input, displayId: input === 'usbc' ? 'private' : 'shared', action: 'select-display' })
  monitor.controlState = () => ({ targets: ['dp1', 'hdmi1', 'hdmi2', 'usbc'].map(target) })
  monitor.isDirectDisplayTarget = item => item.displayId === 'private'
  assert.equal(manager.touchInputIcons(), '---d')
  setInput('dp1')
  await manager.observeInteraction({ x: 2050, y: 70, displayName: 'Screen' })
  assert.equal(manager.touchInputIcons(), hostIcon + '--d')
  manager.lastObservationAt = 0
  await configure('auto')
  setInput('hdmi1')
  await manager.observeInteraction({ x: 2050, y: 70, displayName: 'Screen' })
  assert.equal(manager.touchInputIcons(), '-' + hostIcon + '-d')
  monitor.controlState = () => ({ targets: [{ ...target('hdmi1'), displayId: 'private' }] })
  assert.equal(manager.touchInputIcons(), '-d--')
})
