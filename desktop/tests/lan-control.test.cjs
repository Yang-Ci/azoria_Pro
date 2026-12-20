const assert = require('node:assert/strict')
const { test } = require('node:test')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

const filename = path.resolve(__dirname, '../src/main/lan.ts')
const compiled = new Module(filename, module)
compiled.paths = module.paths
compiled._compile(buildSync({
  entryPoints: [filename], bundle: true, write: false, platform: 'node',
  format: 'cjs', external: ['electron'],
}).outputFiles[0].text, filename)
const { LanController } = compiled.exports

function fixture(t) {
  const desktopId = 'a'.repeat(32)
  const writes = [], packets = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const monitor = {
    reachable: async () => true,
    control: async request => {
      writes.push(request)
      await gate
      return { brightness: request.value }
    },
  }
  const lan = new LanController(desktopId, monitor)
  t.after(() => lan.stop())
  lan.peers.set(desktopId, { id: desktopId, address: '192.168.1.2', reachable: true, master: true, seenAt: Date.now() })
  lan.masterId = desktopId
  const socket = { send: (wire, port, address) => packets.push({ wire: wire.toString(), port, address }) }
  const network = { address: '192.168.1.2', netmask: '255.255.255.0', broadcast: '192.168.1.255' }
  const remote = { address: '192.168.1.3', port: 8733 }
  const command = Buffer.from('AZORIA_TOUCH_COMMAND_V1|68F6578FEE68|1234abcd|42|brightness|73|1')
  const deliver = () => lan.handleCoordination(socket, network, command, remote)
  return { lan, desktopId, writes, packets, release, deliver, monitor, socket, network, remote }
}

test('broadcast, unicast and retries of one Touch command produce one monitor write', async t => {
  const f = fixture(t)
  await f.deliver()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.writes.length, 1)
  // A unicast copy can arrive before the broadcast's DDC transaction completes.
  await f.deliver()
  assert.equal(f.writes.length, 1)
  f.release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.lan.inflightCommands.size, 0)
  const confirmed = f.packets.find(packet => packet.port === 8733)
  assert.equal(confirmed.address, '192.168.1.3')
  assert.ok(confirmed.wire.endsWith('|1|1|brightness|73'))
  await f.deliver()
  assert.equal(f.writes.length, 1)
  assert.deepEqual(f.packets.at(-1), confirmed)
})

test('a unicast copy sent to a non-master cannot execute the Touch command', async t => {
  const f = fixture(t)
  const master = 'b'.repeat(32)
  f.lan.peers.set(master, { id: master, address: '192.168.1.4', reachable: true, master: true, seenAt: Date.now() })
  f.lan.peers.get(f.desktopId).master = false
  f.lan.masterId = master
  const consume = f.lan.consumeCommand.bind(f.lan)
  let completion
  f.lan.consumeCommand = (...args) => { completion = consume(...args); return completion }
  await f.deliver()
  await completion
  assert.deepEqual(f.writes, [])
  assert.equal(f.lan.inflightCommands.size, 0)
})

test('input delivery acknowledges the command without claiming that video is visible', async t => {
  const f = fixture(t)
  f.monitor.hasStatus = () => true
  f.monitor.control = async request => ({ input: request.value })
  const command = Buffer.from('AZORIA_TOUCH_COMMAND_V1|68F6578FEE68|1234abcd|43|input|hdmi2|1')
  await f.lan.handleCoordination(f.socket, f.network, command, f.remote)
  await new Promise(resolve => setImmediate(resolve))
  const result = f.packets.find(packet => packet.port === 8733)
  assert.ok(result.wire.endsWith('|1|0|input|hdmi2'))
})

test('a missing input replies immediately, replays only the rejection and accepts a new command after reconnection', async t => {
  const f = fixture(t)
  f.monitor.hasStatus = () => true
  let attempts = 0
  f.monitor.control = async request => {
    attempts++
    if (attempts === 1) throw Object.assign(new Error('该通道暂时没有设备'), { reason: 'no-device' })
    return { input: request.value }
  }
  const deliver = async id => {
    const wire = Buffer.from('AZORIA_TOUCH_COMMAND_V1|68F6578FEE68|1234abcd|' + id + '|input|hdmi2|1')
    await f.lan.handleCoordination(f.socket, f.network, wire, f.remote)
    await new Promise(resolve => setImmediate(resolve))
    return f.packets.at(-1)
  }
  const result = await deliver(43)
  assert.ok(result.wire.endsWith('|0|0|input|no-device'))
  assert.equal(result.port, 8733)
  assert.deepEqual(await deliver(43), result)
  assert.equal(attempts, 1)
  assert.ok((await deliver(44)).wire.endsWith('|1|0|input|hdmi2'))
  assert.equal(attempts, 2)
})

test('a transient DDC failure is not cached as an empty socket', async t => {
  const f = fixture(t)
  f.monitor.hasStatus = () => true
  f.monitor.control = async () => { throw new Error('DDC timed out') }
  const wire = Buffer.from('AZORIA_TOUCH_COMMAND_V1|68F6578FEE68|1234abcd|44|input|dp1|1')
  await f.lan.handleCoordination(f.socket, f.network, wire, f.remote)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.lan.commandResults.size, 0)
  assert.equal(f.lan.inflightCommands.size, 0)
  assert.deepEqual(f.packets, [])
})

test('a 10-field elected Desktop heartbeat and a legacy heartbeat maintain one master', async t => {
  const f = fixture(t)
  f.lan.peers.clear()
  const id = 'b'.repeat(32)
  const heartbeat = (id, suffix) => f.lan.handleCoordination(f.socket, f.network,
    Buffer.from('AZORIA_DESKTOP_HEARTBEAT_V1|' + id + '|' + f.remote.address + suffix), f.remote)
  await heartbeat(id, '|1|1|12|73|44|1|internal')
  assert.equal(f.lan.masterId, id)
  await heartbeat('a'.repeat(32), '|1|0|14')
  assert.equal(f.lan.masterId, id)
  await heartbeat('c'.repeat(32), '|1|1|12|200|44|1|internal')
  await heartbeat('d'.repeat(32), '|1|0|12|53|44|1|internal')
  await heartbeat('e'.repeat(32), '|1|1|12|53|44|1|unknown')
  assert.equal(f.lan.peers.size, 2)
  assert.equal(f.lan.masterId, id)
})

test('local BLE reports an online Desktop with no monitors without attempting any controls', async t => {
  const f = fixture(t)
  f.lan.peers.clear()
  f.monitor.reachable = async () => false
  f.monitor.hasStatus = () => false
  f.monitor.snapshot = () => ({ input: 'usbc', brightness: 50, volume: 20, mute: false })
  f.monitor.controlState = () => ({ targets: ['internal','usbc','hdmi2','hdmi1','dp1'].map(input => ({
    input, action: 'unavailable', reason: 'no-device',
  })) })
  const status = await f.lan.relayStatus()
  assert.equal(status.available, false)
  assert.equal(status.touchInputTargets, '00000')
  await assert.rejects(f.lan.relayControl({ control: 'input', value: 'hdmi1' }, '1234abcd', '4'), { reason: 'no-device' })
  assert.deepEqual(f.writes, [])
})

test('HTTP input failure uses a stable code instead of a success or a transport timeout', async t => {
  const f = fixture(t)
  f.lan.reachable = true
  f.monitor.control = async () => { throw Object.assign(new Error('该通道暂时没有设备'), { reason: 'no-device' }) }
  let status, result
  const request = require('node:stream').Readable.from([JSON.stringify({ control: 'input', value: 'dp1' })])
  Object.assign(request, { method: 'POST', url: '/v1/control', socket: { remoteAddress: f.remote.address } })
  await f.lan.handleHttp(request, {
    writeHead: code => { status = code },
    end: body => { result = JSON.parse(body) },
  })
  assert.equal(status, 409)
  assert.deepEqual(result, { accepted: false, confirmed: false, error: 'no-device' })
})

test('Touch registration can clear the wallpaper hash and report zero available space', t => {
  const { lan } = fixture(t)
  const id = '68F6578FEE68', address = '192.168.1.3'
  lan.rememberTouch(id, address, { wallpaperHash: 'a'.repeat(64), wallpaperLimit: 1024 })
  lan.rememberTouch(id, address, { wallpaperHash: '', wallpaperLimit: 0 })
  lan.rememberTouch(id, address)
  const { device } = lan.touchDevices.get(id)
  assert.equal(device.wallpaperHash, '')
  assert.equal(device.wallpaperLimit, 0)
})

test('a LAN search without replies preserves the original observation time', async t => {
  const { lan } = fixture(t)
  lan.start = async () => {}
  lan.discoverOn = async () => {}
  const id = '68F6578FEE68'
  lan.rememberTouch(id, '192.168.1.3', { wallpaperStorage: 'tf' })
  const before = Date.now() - 30000
  lan.touchDevices.get(id).seenAt = before
  const [cached] = await lan.discover()
  assert.equal(cached.seenAt, before)
  lan.rememberTouch(id, '192.168.1.4')
  const [fresh] = lan.devices()
  assert.ok(fresh.seenAt > before)
  assert.equal(fresh.wallpaperStorage, 'tf')
  assert.equal(fresh.address, '192.168.1.4')
})
