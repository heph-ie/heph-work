import type {
  HephClientContext,
  InspectorTabSpec,
} from "@heph/plugin-sdk/client"

export function matchResourcePattern(
  pattern: string,
  uri: string,
): number | null {
  if (!pattern) return null
  const full = pattern.includes(":")
  const target = full ? uri : (URL.parse(uri)?.pathname ?? uri.split(/[?#]/)[0])
  const glob = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*?/g, (star) => (star === "**" ? ".*" : "[^/]*"))
  const prefix = full || pattern.startsWith("/") ? "^" : "(?:^|/)"
  return new RegExp(`${prefix}${glob}$`, full ? "s" : "is").test(target)
    ? pattern.length
    : null
}

const priority = { extension: 3, builtin: 2, fallback: 1 }

export function resolveInspectorTab(
  tabs: readonly InspectorTabSpec[],
  uri: string,
  preferredKind?: string,
): InspectorTabSpec | undefined {
  let winner: InspectorTabSpec | undefined
  let bestPriority = 0
  let bestScore = -1
  for (const tab of tabs) {
    let score = 0
    if (preferredKind !== undefined) {
      if (tab.kind !== preferredKind && tab.id !== preferredKind) continue
    } else {
      score = -1
      for (const pattern of tab.patterns ?? []) {
        score = Math.max(score, matchResourcePattern(pattern, uri) ?? -1)
      }
      if (score < 0) continue
    }
    if (tab.canOpen && !tab.canOpen(uri)) continue
    const rank = priority[tab.priority ?? "extension"]
    if (rank > bestPriority || (rank === bestPriority && score > bestScore)) {
      winner = tab
      bestPriority = rank
      bestScore = score
    }
  }
  return winner
}

type ActionBus = HephClientContext["actions"]
type Handler = Parameters<ActionBus["register"]>[1]

export function createActionBus(): ActionBus {
  const actions = new Map<string, { handler: Handler }[]>()
  return {
    register(name, handler) {
      const handlers = actions.get(name) ?? []
      const entry = { handler }
      handlers.push(entry)
      actions.set(name, handlers)
      return () => {
        const index = handlers.indexOf(entry)
        if (index < 0) return
        handlers.splice(index, 1)
        if (!handlers.length) actions.delete(name)
      }
    },
    async invoke<T>(name: string, payload?: unknown) {
      return (await actions.get(name)?.at(-1)?.handler(payload)) as
        | T
        | undefined
    },
  }
}

export function pluginActions(core: ActionBus): ActionBus {
  return {
    invoke: core.invoke,
    register(name, handler) {
      if (/^(composer|workbench)\./.test(name)) {
        throw new Error(`Reserved action: ${name}`)
      }
      return core.register(name, handler)
    },
  }
}
