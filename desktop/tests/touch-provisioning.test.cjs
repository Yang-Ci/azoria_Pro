const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

let responses = []
class FakePort extends EventEmitter {
  constructor() { super(); this.isOpen = false }
  open(callback) { this.isOpen = true; callback() }
  write(_command, callback) {
    callback()
    for (const [delay, data] of responses) setTimeout(() => this.emit('data', Buffer.from(data)), delay)
  }
  close(callback) { this.isOpen = false; callback() }
}

const filename = path.resolve(__dirname, '../src/main/touch.ts')
const compiled = new Module(filename, module)
compiled.paths = module.paths
const originalRequire = compiled.require.bind(compiled)
compiled.require = (name) => name === 'serialport' ? { SerialPort: FakePort } : originalRequire(name)
compiled._compile(buildSync({ entryPoints: [filename], bundle: true, write: false,
  platform: 'node', packages: 'external', format: 'cjs', target: 'node20' }).outputFiles[0].text, filename)
const { TouchManager } = compiled.exports

test('waits for a complete error line when USB splits a response across chunks', async () => {
  responses = [[0, 'AZORIA_ERROR'], [5, ' Wi-Fi connection failed; check the password\n']]
  const manager = new TouchManager('test-token')
  await assert.rejects(manager.exchange('COM8', 'test\n', 'AZORIA_OK', 100), /检查名称、密码和 2\.4 GHz 信号/)
})

test('accepts a complete saved response split across USB chunks', async () => {
  responses = [[0, 'AZORIA_WIFI_OK ip=192.168.3.8\nAZORIA_'], [5, 'OK configuration saved\n']]
  const manager = new TouchManager('test-token')
  assert.match(await manager.exchange('COM8', 'test\n', 'AZORIA_OK', 100), /configuration saved/)
})

test('reports a configuration timeout as an unconfirmed result', async () => {
  const manager = new TouchManager('test-token')
  manager.assertDevice = async () => {}
  manager.exchange = async () => { throw new Error('小屏幕 USB 响应超时') }
  await assert.rejects(manager.configureWifi('COM8', 'network', 'password'), /配网结果未确认/)
})

test('Wi-Fi operations verify the selected port again before sending a command', async () => {
  const manager = new TouchManager('test-token')
  manager.listUsb = async () => [
    { path: 'COM1', verified: false },
    { path: 'COM2', verified: true, serialNumber: 'new' },
  ]
  manager.exchange = async () => assert.fail('must not send credentials or scan')
  await assert.rejects(manager.scanWifi('COM1'), /未识别/)
  await assert.rejects(manager.configureWifi('COM1', 'network', 'secret'), /未识别/)
  await assert.rejects(manager.configureWifi('COM2', 'network', 'secret', 'old'), /未识别/)
  await assert.rejects(manager.configureWifi('COM9', 'network', 'secret'), /当前检测/)
})

test('USB save returns the firmware device ID and assigned IPv4, without credentials', async () => {
  const manager = new TouchManager('test-token')
  const device = { path: 'COM2', verified: true, serialNumber: '68:EE:8F:57:F6:68' }
  manager.listUsb = async () => [device]
  manager.exchange = async () => 'AZORIA_WIFI_OK ip=192.168.3.8\r\nAZORIA_OK configuration saved\r\n'
  const start = Date.now()
  const saved = await manager.configureWifi('COM2', 'network', 'secret', device.serialNumber)
  assert.ok(saved.savedAt >= start)
  assert.deepEqual(saved, { savedAt: saved.savedAt, deviceId: '68F6578FEE68', address: '192.168.3.8' })
  device.serialNumber = '7&123&0&0000'
  const fallback = await manager.configureWifi('COM2', 'network', '')
  assert.equal(fallback.deviceId, undefined)
  assert.equal(fallback.address, '192.168.3.8')
  manager.exchange = async () => 'AZORIA_OK configuration saved\n'
  assert.equal((await manager.configureWifi('COM2', 'network', '')).address, undefined)
})

const helpers = new Module('wifi-provisioning', module)
helpers._compile(buildSync({ entryPoints: [path.resolve(__dirname, '../src/renderer/src/wifi-provisioning.ts')],
  bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text, 'wifi-provisioning')
const { verifiedTouch, visibleTouches, isWifiTarget } = helpers.exports

test('an unverified ESP32 never displaces a verified Touch or an explicit selection', () => {
  const devices = [{ path: 'COM1', verified: false }, { path: 'COM2', verified: true }, { path: 'COM3', verified: true }]
  assert.equal(verifiedTouch(devices, 'COM1'), devices[1])
  assert.equal(verifiedTouch(devices, 'COM3'), devices[2])
  assert.equal(verifiedTouch(devices.slice(0, 1), 'COM1'), undefined)
})

test('only this Touch can confirm its new Wi-Fi connection, even after delayed registration', () => {
  const target = { savedAt: 10000, deviceId: '68F6578FEE68', address: '192.168.3.8' }
  const previous = { id: '68f6578fee68', address: target.address, seenAt: 9000 }
  const other = { id: 'AA1122334455', address: target.address, seenAt: 12000 }
  const online = devices => visibleTouches(devices, target).find(device => isWifiTarget(device, target))
  assert.deepEqual(visibleTouches([previous, other], target), [other])
  assert.equal(online([previous, other]), undefined)
  assert.equal(online([{ ...previous, seenAt: 10100 }]), undefined)
  assert.equal(online([{ ...previous, seenAt: undefined }]), undefined)
  const reconnected = { ...previous, address: '192.168.3.21', seenAt: 60000 }
  assert.equal(online([reconnected, other]), reconnected)
  assert.equal(isWifiTarget(other, { savedAt: 10000 }), false)
  assert.equal(isWifiTarget(previous, { savedAt: 10000, address: target.address }), true)
  assert.equal(isWifiTarget(reconnected, { savedAt: 10000, address: target.address }), false)
})
