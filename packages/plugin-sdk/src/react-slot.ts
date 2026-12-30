import type { HephClientContext } from "./client.js"

// Use the host's React instance. The SDK also runs in non-React hosts.
type SlotRuntime = Pick<
  HephClientContext["runtime"],
  "react" | "reactDOMClient"
>
interface SlotRoot {
  render(node: unknown): void
  unmount(): void
}

export function mountReactSlot(
  runtime: SlotRuntime,
  container: HTMLElement,
  children: unknown,
  {
    fallback = null,
    onError = console.error,
  }: {
    fallback?: unknown
    onError?: (error: unknown) => void
  } = {},
): () => void {
  const { Component, createElement } = runtime.react as {
    Component: new () => { props: { children: unknown } }
    createElement: (type: unknown, props: null, children: unknown) => unknown
  }
  const { createRoot } = runtime.reactDOMClient as {
    createRoot: (container: HTMLElement) => SlotRoot
  }
  class Boundary extends Component {
    state = { failed: false }
    static getDerivedStateFromError() {
      return { failed: true }
    }
    componentDidCatch(error: unknown) {
      onError(error)
    }
    render() {
      return this.state.failed ? fallback : this.props.children
    }
  }
  // Give every mount its own node so a quick remount cannot reuse a live root.
  const node = container.appendChild(
    container.ownerDocument.createElement("div"),
  )
  node.style.display = "contents"
  let root: SlotRoot | undefined
  let disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    // Parent React may still be committing this effect's cleanup.
    queueMicrotask(() => {
      try {
        root?.unmount()
      } catch (error) {
        onError(error)
      } finally {
        node.remove()
      }
    })
  }
  try {
    root = createRoot(node)
    root.render(createElement(Boundary, null, children))
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}

interface EnginePreset {
  id: string
  label: string
  available: boolean
  enabled?: boolean
}

export function probeEngines(ctx: HephClientContext) {
  return ctx.rpc.call<EnginePreset[]>("acp.probePresets")
}

/** Offer each provider once. Persist a global identity only on submission. */
export function executionAgentChoices(
  ctx: HephClientContext,
  workspaceId: string,
  presets: readonly EnginePreset[] = [],
) {
  const snapshot = ctx.workbench.getSnapshot()
  const engines = presets
    .filter((preset) => preset.available && preset.enabled !== false)
    .map(({ id, label }) => ({
      id: `engine:${id}`,
      kind: "engine" as const,
      providerId: id,
      name: label,
    }))
  const roles = snapshot.agents.filter(
    (agent) =>
      agent.kind !== "engine" &&
      !agent.archivedAt &&
      (!agent.workspaceId || agent.workspaceId === workspaceId),
  )
  const agents = [...engines, ...roles]
  const zh = snapshot.locale === "zh-CN"
  function group(label: string, rows: typeof agents) {
    if (!rows.length) return []
    return [
      { value: `group:${label}`, label, disabled: true },
      ...rows.map((agent) => ({
        value: agent.id,
        label: agent.name,
        icon: ctx.ui.agentAvatar(agent),
      })),
    ]
  }
  return {
    agents,
    options: [
      ...group(zh ? "CLI 引擎" : "CLI Engines", engines),
      ...group(zh ? "自定义角色" : "Custom Roles", roles),
    ],
    async resolve(id: string) {
      const agent = agents.find((candidate) => candidate.id === id)
      if (!agent) throw new Error(zh ? "智能体不可用" : "Unavailable agent")
      if (agent.kind !== "engine") return agent.id
      const profile = await ctx.rpc.call<{ id: string }>("agent.ensureEngine", {
        providerId: agent.providerId,
      })
      return profile.id
    },
  }
}
