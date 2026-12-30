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
import { isProjectWorkspace, resolveAgentReference } from "@heph/protocol"
import type { DaemonClient } from "./client-connection.js"

export async function workspaces(client: DaemonClient, signal?: AbortSignal) {
  const rows = await client.rpc<Workspace[]>("workspace.list", {}, signal)
  return rows.filter(isProjectWorkspace)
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
    workspaces: snapshot.workspaces.filter(isProjectWorkspace).length,
    activeTurns: snapshot.turns.filter((t) =>
      ["queued", "running", "waiting_gate"].includes(t.status),
    ).length,
    pendingGates: snapshot.gates.filter((g) => g.status === "pending").length,
  }
}

export async function resolveAgent(
  client: DaemonClient,
  workspaceId: string,
  selector?: string,
  signal?: AbortSignal,
) {
  const agents = await client.rpc<AgentProfile[]>(
    "agent.list",
    { workspaceId },
    signal,
  )
  if (selector !== undefined) {
    const selected = resolveAgentReference(selector, agents)
    if (!selected) throw new Error("Agent not found in workspace.")
    return selected
  }
  const first = agents[0]
  if (
    first &&
    !agents.some(
      (agent) =>
        agent.id !== first.id &&
        agent.name.toLowerCase() === first.name.toLowerCase(),
    )
  )
    return first
}

export async function createTodo(
  client: DaemonClient,
  options: {
    workspace?: string
    agent?: string
    title: string
    prompt?: string
    priority?: WorkTodoPriority
    isolation?: AutomationIsolation
    start?: boolean
  },
) {
  const { id: workspaceId } = await resolveWorkspace(client, options.workspace)
  const agent = await resolveAgent(client, workspaceId, options.agent)
  if (options.start && !agent)
    throw new Error("Select an unambiguous agent before starting a task")
  const todo = await client.rpc<WorkTodo>("todos.create", {
    workspaceId,
    assigneeKind: agent ? "agent" : "unassigned",
    agentProfileId: agent?.id,
    title: options.title,
    prompt: options.prompt ?? "",
    priority: options.priority ?? "normal",
    isolation: options.isolation ?? "worktree",
    status: "backlog",
  })
  if (!options.start) return todo
  return client.rpc<WorkTodo>("todos.start", { id: todo.id })
}
