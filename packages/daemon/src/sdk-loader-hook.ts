import { registerHooks } from "node:module"

let registered = false

export function registerSdkLoaderHook() {
  if (registered) return
  const modules = new Map(
    [
      "@heph/plugin-sdk",
      "@heph/plugin-sdk/schema",
      "@heph/plugin-sdk/host",
      "@heph/plugin-sdk/client",
    ].map((name) => [name, import.meta.resolve(name)]),
  )
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const url = modules.get(specifier)
      return url ? { url, shortCircuit: true } : nextResolve(specifier, context)
    },
  })
  registered = true
}
