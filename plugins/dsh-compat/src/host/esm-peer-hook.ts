import { realpathSync } from "node:fs"
import { register } from "node:module"
import { resolve } from "node:path"
import { MessageChannel, type MessagePort } from "node:worker_threads"

let updates: MessagePort | undefined
interface PeerScope {
  pluginId: string
  homeDir?: string
}
const registered = new Map<string, { count: number; scope?: PeerScope }>()

export function registerDshEsmPeerHook(
  allowedRoots: readonly string[] = [],
  scope?: PeerScope,
): () => void {
  if (!updates) {
    const { port1, port2 } = new MessageChannel()
    const ext = import.meta.url.endsWith(".ts") ? "ts" : "js"
    register(new URL(`./esm-peer-loader.${ext}`, import.meta.url), {
      data: port2,
      transferList: [port2],
    })
    updates = port1
    updates.unref()
  }

  const roots = new Set<string>()
  for (const path of allowedRoots) {
    let root = resolve(path)
    try {
      root = realpathSync(root)
    } catch {
      // Discovery may register a directory before installation creates it.
    }
    const current = registered.get(root)
    if (
      current &&
      (current.scope?.pluginId !== scope?.pluginId ||
        current.scope?.homeDir !== scope?.homeDir)
    ) {
      throw new Error(
        "Conflicting DSH plugin data roots for one plugin directory",
      )
    }
    roots.add(root)
  }
  for (const root of roots) {
    const current = registered.get(root)
    if (current) current.count++
    else {
      updates.postMessage({ root, enabled: true, scope })
      registered.set(root, { count: 1, scope })
    }
  }
  return () => {
    for (const root of roots) {
      const current = registered.get(root)
      if (current && current.count > 1) current.count--
      else {
        registered.delete(root)
        updates?.postMessage({ root, enabled: false })
      }
    }
    roots.clear()
  }
}
