const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

const filename = path.resolve(__dirname, '../src/renderer/src/components/input-deck.tsx')
const compiled = new Module(filename, module)
compiled.paths = module.paths
compiled._compile(buildSync({
  entryPoints: [filename], bundle: true, platform: 'node', format: 'cjs',
  packages: 'external', jsx: 'automatic', target: 'node20', write: false,
}).outputFiles[0].text, filename)

function deck(overrides = {}) {
  return renderToStaticMarkup(createElement(compiled.exports.InputDeck, {
    current: 'internal', displayId: 'panel', online: true, disabled: false,
    pending: null, onSelect() {},
    targets: [
      ...['dp1', 'hdmi1', 'hdmi2', 'usbc'].map(input => ({ input, action: 'unavailable', reason: 'no-device' })),
      { input: 'internal', displayId: 'panel', displayName: '内屏', action: 'select-display' },
    ],
    ...overrides,
  }))
}

test('an internal-only desktop keeps four empty channels legible, tappable and idle', () => {
  const html = deck()
  assert.equal(html.match(/title="该通道暂时没有设备"/g).length, 4)
  assert.equal(html.match(/暂无设备/g).length, 4)
  assert.equal(html.match(/aria-pressed="true"/g).length, 1)
  assert.match(html, /aria-busy="false"/)
  assert.doesNotMatch(html, /disabled=|正在切换|正在检查|正在选择|animate-spin/)
  assert.doesNotMatch(deck({ online: false }), /aria-pressed="true"|当前输入源/)
})

test('an echoed input value alone cannot select a socket or claim a completed switch', () => {
  const props = { current: 'hdmi1', displayId: 'office', targets: [
    { input: 'hdmi1', action: 'switch-input', displayId: 'office' },
    { input: 'usbc', action: 'select-display', displayId: 'portable', displayName: '便携屏' },
    { input: 'dp1', action: 'unavailable', reason: 'ambiguous' },
    { input: 'hdmi2', action: 'unavailable', reason: 'asleep' },
  ] }
  const html = deck(props)
  assert.match(html, /未确认连接/)
  assert.match(html, /需选择显示器/)
  assert.match(html, /外接屏已熄灭/)
  assert.doesNotMatch(html, /aria-pressed="true"|当前输入源|正在切换/)
  assert.match(deck({ ...props, pending: 'hdmi1' }), /正在检查通道/)
  assert.match(deck({ ...props, pending: 'usbc' }), /正在选择显示器/)
  assert.doesNotMatch(deck({ ...props, current: 'usbc' }), /aria-pressed="true"/)
  assert.match(deck({ ...props, current: 'usbc', displayId: 'portable' }), /当前输入源/)
})
