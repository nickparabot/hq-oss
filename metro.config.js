// Metro config. The only customisation is the @hermes/shared shim (feasibility §1.2):
// the vendored package uses NodeNext-style `./x.js` specifiers that point at `./x.ts`.
// Vite maps .js -> .ts; Metro does not, so retry a failed relative `*.js` request
// without its extension.
const { getDefaultConfig } = require('expo/metro-config')

const config = getDefaultConfig(__dirname)
const upstream = config.resolver.resolveRequest
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolve = upstream ?? context.resolveRequest
  try {
    return resolve(context, moduleName, platform)
  } catch (error) {
    if (!/^\.{1,2}\/.*\.js$/.test(moduleName)) throw error
    return resolve(context, moduleName.slice(0, -3), platform)
  }
}

// bin/ci stages prebuild copies under tmp/; keep them out of the module graph.
const tmpDir = require('path').join(__dirname, 'tmp').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
config.resolver.blockList = [...[].concat(config.resolver.blockList ?? []), new RegExp(`^${tmpDir}/.*`)]

module.exports = config
