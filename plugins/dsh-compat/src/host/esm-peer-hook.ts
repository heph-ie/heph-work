import { realpathSync } from "node:fs"
import { register } from "node:module"
import { resolve } from "node:path"
import { MessageChannel, type MessagePort } from "node:worker_threads"

let updates: MessagePort | undefined
const registered = new Map<string, number>()

export function registerDshEsmPeerHook(
  allowedRoots: readonly string[] = [],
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
    if (roots.has(root)) continue
    roots.add(root)
    const count = registered.get(root) ?? 0
    if (!count) updates.postMessage({ root, enabled: true })
    registered.set(root, count + 1)
  }
  return () => {
    for (const root of roots) {
      const count = registered.get(root) ?? 0
      if (count > 1) registered.set(root, count - 1)
      else {
        registered.delete(root)
        updates?.postMessage({ root, enabled: false })
      }
    }
    roots.clear()
  }
}
