import type { ResolveHook } from "node:module"
import { sep } from "node:path"
import { fileURLToPath } from "node:url"
import { type MessagePort, receiveMessageOnPort } from "node:worker_threads"

const peers = new Map([
  ["@deepseek-ai/cordis", "cordis"],
  ["@deepseek-ai/schemastery", "schemastery"],
  ["@deepseek-ai/dsh-settings", "dsh-settings"],
  ["@deepseek-ai/dsh-home-paths", "dsh-home-paths"],
])
const roots = new Map<
  string,
  { pluginId: string; homeDir?: string } | undefined
>()
let updates: MessagePort

export function initialize(port: MessagePort) {
  updates = port
  updates.unref()
}

export const resolve: ResolveHook = async (specifier, context, nextResolve) => {
  const name = peers.get(specifier)
  if (!name || !context.parentURL?.startsWith("file:")) {
    return nextResolve(specifier, context)
  }

  // Drain synchronously so the very first import after registration sees updates.
  let update = receiveMessageOnPort(updates)
  while (update) {
    const { root, enabled } = update.message
    if (enabled) roots.set(root, update.message.scope)
    else roots.delete(root)
    update = receiveMessageOnPort(updates)
  }

  const parent = fileURLToPath(context.parentURL)
  const root = [...roots.keys()]
    .filter((root) => parent.startsWith(root + sep))
    .sort((a, b) => b.length - a.length)[0]
  if (!root) {
    return nextResolve(specifier, context)
  }

  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js"
  const url = new URL(`./peers/${name}.${ext}`, import.meta.url)
  const scope = roots.get(root)
  if (name === "dsh-home-paths" && scope) {
    url.searchParams.set("pluginId", scope.pluginId)
    if (scope.homeDir) url.searchParams.set("homeDir", scope.homeDir)
  }
  return { url: url.href, shortCircuit: true }
}
