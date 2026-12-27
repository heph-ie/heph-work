import type { HostContext } from "@heph/kernel"

function readonly(): never {
  throw new Error(
    "Read-only loader: manage plugins through Heph Work's PluginManager / Discover",
  )
}

export function readonlyLoader(host: HostContext) {
  const entries = () =>
    (host.plugins ?? []).map(
      ({ id, enabled, status, version, dir, adoptedBy }) => ({
        id,
        enabled,
        status,
        version,
        dir,
        adoptedBy,
      }),
    )
  return Object.freeze({
    entries,
    get: (id: string) => entries().find((entry) => entry.id === id),
    install: readonly,
    remove: readonly,
    enable: readonly,
    disable: readonly,
    restart: readonly,
    writePatch: readonly,
  })
}
declare module "cordis" {
  interface Context {
    loader: ReturnType<typeof readonlyLoader>
  }
}
