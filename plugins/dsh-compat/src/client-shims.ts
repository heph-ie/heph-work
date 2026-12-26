import type {
  DaemonRpcClient,
  LayoutState,
  NavService,
  WorkbenchStores,
} from "@core/workbench-ui"
import type { Context } from "cordis"
import type {
  DshSessionReference,
  DshUiLayout,
  DshUiWorkspace,
  DshWorkspaceController,
} from "./dsh-types.js"

/**
 * Browser-side DSH client shims. Provides the five DSH client token
 * families under BOTH the long package token (what `dsh.client.inject`
 * declares) and the short service alias (what DSH client code accesses:
 * `ctx.sessions`, `ctx.workspaces`, `ctx.uiWorkspace`,
 * `ctx.uiConversation`, `ctx.layout`) — same object, two names. The
 * DSH alias `layout` is distinct from workbench-ui's generic
 * `ctx.shellLayout` (LayoutState).
 *
 * STRICTLY browser-safe: zero `node:*` imports, zero React imports.
 * Backed by `DaemonRpcClient` (HTTP RPC + WS event stream),
 * `WorkbenchStores`, the generic `NavService`/`LayoutState`, and the
 * `ctx.ui` slot registry.
 */

export const DSH_CLIENT_TOKENS = [
  "@deepseek-ai/dsh-api-session-controller",
  "@deepseek-ai/dsh-api-workspace-controller",
  "@deepseek-ai/dsh-client-ui-workspace",
  "@deepseek-ai/dsh-client-ui-conversation",
  "@deepseek-ai/dsh-client-ui-layout",
] as const

export const DSH_CLIENT_SHORT_ALIASES = [
  "sessions",
  "workspaces",
  "uiWorkspace",
  "uiConversation",
  "layout",
] as const

export interface DshClientShimDeps {
  client: DaemonRpcClient
  stores: WorkbenchStores
  nav?: NavService
  /** Generic shell layout state (ctx.shellLayout), NOT the DSH alias. */
  shellLayout?: LayoutState
}

interface RetainEntry {
  count: number
  sources: Set<string>
}

/** Call `mountDshClientShims` from inside a plugin fiber so every
 * provided token unwinds when that fiber is disposed. */
export function mountDshClientShims(
  ctx: Context,
  deps: DshClientShimDeps,
): void {
  const retains = new Map<string, RetainEntry>()

  function requireNav(): NavService {
    if (deps.nav === undefined) {
      throw new Error(
        "DSH client shims require the generic navigation service (deps.nav)",
      )
    }
    return deps.nav
  }

  function requireThread(channelIdResolution: string):
    | {
        channelId: string
      }
    | undefined {
    const thread = deps.stores.thread
      .getSnapshot()
      .find((candidate) => candidate.id === channelIdResolution)
    return thread ? { channelId: thread.channelId } : undefined
  }

  const sessionController = {
    async list() {
      return await deps.client.call("dsh.sessions.list")
    },
    binding(id: string): { id: string } | undefined {
      const exists = deps.stores.thread
        .getSnapshot()
        .some((thread) => thread.id === id)
      return exists ? { id } : undefined
    },
    async create(input: { cwd?: string; workspaceId?: string }) {
      return await deps.client.call("dsh.sessions.create", input ?? {})
    },
    async fork(input: {
      sessionId: string
      atSeq: number
      increaseTitle?: boolean
    }) {
      return await deps.client.call("dsh.sessions.fork", input)
    },
    retain(id: string, options?: { source?: string }): DshSessionReference {
      const entry = retains.get(id) ?? { count: 0, sources: new Set<string>() }
      entry.count += 1
      if (options?.source !== undefined) entry.sources.add(options.source)
      retains.set(id, entry)
      return {
        release() {
          const current = retains.get(id)
          if (current === undefined || current !== entry) return
          current.count -= 1
          if (options?.source !== undefined)
            current.sources.delete(options.source)
          if (current.count <= 0) {
            retains.delete(id)
          }
        },
      }
    },
    /** Introspection for tests/diagnostics (not part of the DSH token). */
    retainCount(id: string): number {
      return retains.get(id)?.count ?? 0
    },
  }

  const workspaceController: DshWorkspaceController = {
    async list() {
      return await deps.client.call("workspace.list")
    },
    getActive() {
      return deps.stores.workspace.getSnapshot()[0] ?? null
    },
  }

  const uiWorkspace: DshUiWorkspace = {
    openSession(sessionId: string): void {
      const resolved = requireThread(sessionId)
      if (resolved === undefined) {
        throw new Error(`openSession: unknown session "${sessionId}"`)
      }
      requireNav().openThread({
        channelId: resolved.channelId,
        threadId: sessionId,
      })
    },
  }

  const uiConversation = {
    binding(id: string) {
      requireThread(id)
      return {
        target(view: string): void {
          if (view === "chat") {
            requireNav().closeMainView()
          }
        },
      }
    },
  }

  const uiLayout: DshUiLayout = {
    toggleSidebar(): void {
      if (deps.shellLayout === undefined) {
        throw new Error(
          "DSH client shims require the generic shell layout state (deps.shellLayout)",
        )
      }
      deps.shellLayout.toggleSidebar()
    },
    // Slot registrations resolve ctx.ui through the MOUNTING context, so
    // the reversible effects bind to the shim's own fiber.
    registerMainView(spec: Record<string, unknown>): void {
      ctx.ui.register("mainView", spec as never)
    },
    registerTopbarToggle(spec: Record<string, unknown>): void {
      ctx.ui.register("topbarPill", spec as never)
    },
  }

  const provided: Array<[string, unknown]> = [
    ["@deepseek-ai/dsh-api-session-controller", sessionController],
    ["sessions", sessionController],
    ["@deepseek-ai/dsh-api-workspace-controller", workspaceController],
    ["workspaces", workspaceController],
    ["@deepseek-ai/dsh-client-ui-workspace", uiWorkspace],
    ["uiWorkspace", uiWorkspace],
    ["@deepseek-ai/dsh-client-ui-conversation", uiConversation],
    ["uiConversation", uiConversation],
    ["@deepseek-ai/dsh-client-ui-layout", uiLayout],
    ["layout", uiLayout],
  ]
  for (const [name, service] of provided) {
    ctx.provide(name, service)
  }
}

// Ambient typing for the DSH-only client services (strictly inside this
// package). The DSH alias `layout` is a DIFFERENT service from
// workbench-ui's generic `ctx.shellLayout` — no merging conflicts.
declare module "cordis" {
  interface Context {
    uiWorkspace: DshUiWorkspace
    uiConversation: { binding(id: string): { target(view: string): void } }
    layout: DshUiLayout
  }
}
