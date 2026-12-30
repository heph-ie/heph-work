import type {
  ActionResult,
  ComposerContextPayload,
  HephClientContext,
  InspectorTabSpec,
} from "@heph/plugin-sdk/client"
import { formatErrorMessage } from "@heph/ui"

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

type ActionBus = Required<HephClientContext["actions"]>

// Preserve the legacy invoke() response while identifying this specific refusal.
const mismatch = Object.freeze({ attached: false })
export function targetMismatch() {
  return mismatch
}

type Handler = Parameters<ActionBus["register"]>[1]

export function createActionBus(onAvailabilityChange?: () => void): ActionBus {
  const actions = new Map<string, { handler: Handler }[]>()
  return {
    register(name, handler) {
      const handlers = actions.get(name) ?? []
      const entry = { handler }
      handlers.push(entry)
      actions.set(name, handlers)
      if (handlers.length === 1) onAvailabilityChange?.()
      return () => {
        const index = handlers.indexOf(entry)
        if (index < 0) return
        handlers.splice(index, 1)
        if (!handlers.length) {
          actions.delete(name)
          onAvailabilityChange?.()
        }
      }
    },
    hasAction: (name) => actions.has(name),
    async invokeActionResult<T>(
      name: string,
      payload?: unknown,
    ): Promise<ActionResult<T>> {
      const entry = actions.get(name)?.at(-1)
      if (!entry) return { status: "unsupported" }
      if (name === "composer.attachContext") {
        const target = (payload as Partial<ComposerContextPayload> | null)
          ?.target
        if (
          typeof target?.workspaceId !== "string" ||
          !target.workspaceId.trim() ||
          typeof target.threadId !== "string" ||
          !target.threadId.trim()
        )
          return { status: "rejected", code: "target_mismatch" }
      }
      try {
        const value = await entry.handler(payload)
        if (value === mismatch)
          return { status: "rejected", code: "target_mismatch" }
        return { status: "ok", value: value as T }
      } catch (error) {
        return {
          status: "failed",
          code: "action_failed",
          message: formatErrorMessage(error),
        }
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
    ...core,
    register(name, handler) {
      if (/^(composer|workbench)\./.test(name)) {
        throw new Error(`Reserved action: ${name}`)
      }
      return core.register(name, handler)
    },
  }
}
