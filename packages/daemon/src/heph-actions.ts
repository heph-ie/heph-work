import path from "node:path"
import type {
  AgentProfile,
  AutomationIsolation,
  DecisionGate,
  Turn,
  Workspace,
  WorkTodo,
  WorkTodoPriority,
} from "@heph/protocol"
import type { DaemonClient } from "./client-connection.js"

export function workspaces(client: DaemonClient, signal?: AbortSignal) {
  return client.rpc<Workspace[]>("workspace.list", {}, signal)
}

export async function resolveWorkspace(
  client: DaemonClient,
  selector?: string,
  signal?: AbortSignal,
) {
  const all = await workspaces(client, signal)
  if (!all.length) throw new Error("No registered workspaces")
  if (selector !== undefined) {
    const exact = all.find((w) => w.id === selector)
    if (exact) return exact
    const matches = all.filter(
      (w) =>
        w.name === selector ||
        path.resolve(w.rootPath) === path.resolve(selector),
    )
    if (matches.length === 1) return matches[0]
    throw new Error(
      matches.length
        ? "Ambiguous workspace. Use its ID."
        : "Workspace not found",
    )
  }
  if (all.length === 1) return all[0]
  const matches = all
    .filter((w) => {
      const rel = path.relative(w.rootPath, process.cwd())
      return (
        !path.isAbsolute(rel) &&
        rel !== ".." &&
        !rel.startsWith(`..${path.sep}`)
      )
    })
    .sort(
      (a, b) =>
        path.resolve(b.rootPath).length - path.resolve(a.rootPath).length,
    )
  if (!matches.length) throw new Error("Select a workspace with --workspace")
  return matches[0]
}

export async function status(client: DaemonClient) {
  const [health, snapshot] = await Promise.all([
    client.health(),
    client.rpc<{
      workspaces: Workspace[]
      turns: Turn[]
      gates: DecisionGate[]
    }>("workbench.snapshot", {}),
  ])
  return {
    health,
    url: client.url,
    workspaces: snapshot.workspaces.length,
    activeTurns: snapshot.turns.filter((t) =>
      ["queued", "running", "waiting_gate"].includes(t.status),
    ).length,
    pendingGates: snapshot.gates.filter((g) => g.status === "pending").length,
  }
}

export async function createTodo(
  client: DaemonClient,
  options: {
    workspace?: string
    title: string
    prompt?: string
    priority?: WorkTodoPriority
    isolation?: AutomationIsolation
    start?: boolean
  },
) {
  const { id: workspaceId } = await resolveWorkspace(client, options.workspace)
  const [agent] = await client.rpc<AgentProfile[]>("agent.list", {
    workspaceId,
  })
  if (options.start && !agent)
    throw new Error("Create a workspace agent before starting a task")
  const todo = await client.rpc<WorkTodo>("todos.create", {
    workspaceId,
    agentProfileId: agent?.id,
    title: options.title,
    prompt: options.prompt ?? options.title,
    priority: options.priority ?? "normal",
    isolation: options.isolation ?? "worktree",
    status: "backlog",
  })
  if (!options.start) return todo
  // An auto-running queue may already have claimed the new task.
  const current = (
    await client.rpc<WorkTodo[]>("todos.list", { workspaceId })
  ).find((t) => t.id === todo.id)
  if (current && current.status !== "backlog") return current
  return client.rpc<WorkTodo>("todos.start", { id: todo.id })
}
