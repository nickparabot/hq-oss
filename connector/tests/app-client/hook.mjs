// Node resolve hook for the app-client harness: the app's TS imports are extensionless
// ('./bytes') or '.js'-suffixed (vendored @hermes/shared). Map both to the .ts file. Node strips
// the types itself (no TS parameter properties or enums in the files this loads).
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (specifier.startsWith('.')) {
        const candidates = specifier.endsWith('.js') ? [`${specifier.slice(0, -3)}.ts`] : [`${specifier}.ts`, `${specifier}.tsx`, `${specifier}/index.ts`]
        for (const c of candidates) {
          try {
            return nextResolve(c, context)
          } catch {
            // try the next candidate
          }
        }
      }
      throw error
    }
  }
})
