// Bundle the same shared input routing helpers that Electron uses.
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

const filename = path.resolve(__dirname, '../src/main/monitor.ts')
const compiled = new Module(filename, module)
compiled.paths = module.paths
compiled._compile(buildSync({
  entryPoints: [filename], bundle: true, write: false,
  platform: 'node', format: 'cjs', target: 'node20',
}).outputFiles[0].text, filename)
module.exports = compiled.exports
