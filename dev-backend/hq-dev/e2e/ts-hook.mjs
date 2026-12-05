// Node resolve hook for the A1 harness: the vendored @hermes/shared imports './x.js' meaning
// './x.ts' (same fix as the Metro shim and jest moduleNameMapper). Node strips the types.
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (specifier.startsWith('.') && specifier.endsWith('.js')) return nextResolve(`${specifier.slice(0, -3)}.ts`, context)
      throw error
    }
  }
})
