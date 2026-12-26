import type {
  AgentProfile,
  AgentTemplate,
  ArtifactRef,
  Channel,
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
  Message,
  Thread,
  Turn,
  TurnEvent,
  Workspace,
  Worktree,
} from "@heph/protocol"
import type { DaemonRpcClient } from "./rpc-client.js"
import type { WorkbenchStores } from "./stores.js"

/**
 * Hydration-first seeding (BF-1): populate every entity store from the
 * daemon's read-only RPCs so a reload against a daemon with
 * pre-existing workspaces/channels/threads/messages/turns/gates renders
 * immediately; live deltas then flow through the event stream.
 *
 * `/api/events` performs no replay, so anything the event stream will
 * not re-emit (notably pending DecisionGates) MUST be fetched here —
 * otherwise the Needs-you inbox dies on every refresh.
 */
export async function hydrateStores(
  client: DaemonRpcClient,
  stores: WorkbenchStores,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const [workspaces, templates] = await Promise.all([
    client.call<Workspace[]>("workspace.list"),
    client
      .call<AgentTemplate[]>("agentTemplate.list")
      .catch(() => [] as AgentTemplate[]),
  ])
  if (!isCurrent()) return
  stores.workspace.set(() => Object.freeze(workspaces))
  stores.agentTemplate.set(() => Object.freeze(templates))

  const agentLists = await Promise.all(
    workspaces.map((ws) =>
      client
        .call<AgentProfile[]>("agent.list", {
          workspaceId: ws.id,
          includeArchived: true,
        })
        .catch(() => [] as AgentProfile[]),
    ),
  )
  const worktreeLists = await Promise.all(
    workspaces.map((ws) =>
      client
        .call<Worktree[]>("worktree.listByWorkspace", { workspaceId: ws.id })
        .catch(() => [] as Worktree[]),
    ),
  )
  if (!isCurrent()) return
  stores.agent.set(() => Object.freeze(agentLists.flat()))
  stores.worktree.set(() => Object.freeze(worktreeLists.flat()))

  const channelLists = await Promise.all(
    workspaces.map((ws) =>
      client
        .call<Channel[]>("channel.list", { workspaceId: ws.id })
        .catch(() => [] as Channel[]),
    ),
  )
  const channels = channelLists.flat()
  if (!isCurrent()) return
  stores.channel.set(() => Object.freeze(channels))

  const threadLists = await Promise.all(
    channels.map((channel) =>
      client
        .call<Thread[]>("thread.list", { channelId: channel.id })
        .catch(() => [] as Thread[]),
    ),
  )
  const threads = threadLists.flat()
  if (!isCurrent()) return
  stores.thread.set(() => Object.freeze(threads))

  const messageLists = await Promise.all(
    threads.map((thread) =>
      client
        .call<Message[]>("message.listByThread", { threadId: thread.id })
        .catch(() => [] as Message[]),
    ),
  )
  const turnLists = await Promise.all(
    threads.map((thread) =>
      client
        .call<Turn[]>("turn.listByThread", { threadId: thread.id })
        .catch(() => [] as Turn[]),
    ),
  )
  if (!isCurrent()) return
  stores.message.set(() => Object.freeze(messageLists.flat()))
  stores.turn.set(() => Object.freeze(turnLists.flat()))

  const turnEventLists = await Promise.all(
    turnLists
      .flat()
      .map((turn) =>
        client
          .call<TurnEvent[]>("turnEvent.listByTurn", { turnId: turn.id })
          .catch(() => [] as TurnEvent[]),
      ),
  )
  const artifactLists = await Promise.all(
    threads.map((thread) =>
      client
        .call<ArtifactRef[]>("artifact.listByThread", { threadId: thread.id })
        .catch(() => [] as ArtifactRef[]),
    ),
  )
  if (!isCurrent()) return
  stores.turnEvent.set(() => Object.freeze(turnEventLists.flat()))
  stores.artifact.set(() => Object.freeze(artifactLists.flat()))

  // Gates (BF-1): fetch open + resolved gates via `gate.list`, falling
  // back to `gate.listPending` / empty on minimal or older daemons.
  try {
    const gates = await client.call<DecisionGate[]>("gate.list", {
      status: "all",
      limit: 100,
    })
    if (!isCurrent()) return
    stores.gate.set(() => Object.freeze(gates))
  } catch {
    try {
      if (!isCurrent()) return
      const gates = await client.call<DecisionGate[]>("gate.listPending", {})
      if (!isCurrent()) return
      stores.gate.set(() => Object.freeze(gates))
    } catch {
      // channel-bus not loaded (headless minimal daemon): no gates.
    }
  }

  // Delegations & delegated questions: pass `workspaceId` because the daemon
  // scopes `delegation.list` (all statuses) and `delegatedQuestion.list` by
  // workspace (omitting `workspaceId` returns only active tasks / `[]`).
  const delegatedTaskLists = await Promise.all(
    workspaces.map((ws) =>
      client
        .call<DelegatedTask[]>("delegation.list", { workspaceId: ws.id })
        .catch(() => [] as DelegatedTask[]),
    ),
  )
  const delegatedQuestionLists = await Promise.all(
    workspaces.map((ws) =>
      client
        .call<DelegatedQuestion[]>("delegatedQuestion.list", {
          workspaceId: ws.id,
          status: "all",
        })
        .catch(() => [] as DelegatedQuestion[]),
    ),
  )
  if (!isCurrent()) return
  stores.delegatedTask.set(() => Object.freeze(delegatedTaskLists.flat()))
  stores.delegatedQuestion.set(() =>
    Object.freeze(delegatedQuestionLists.flat()),
  )
}
