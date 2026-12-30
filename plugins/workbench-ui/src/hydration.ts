import type {
  AgentProfile,
  ArtifactRef,
  BotCheckInState,
  BotSuggestion,
  Channel,
  ContextHandoff,
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
  MemberSession,
  MemoryEntry,
  Message,
  MessageDelivery,
  Thread,
  ThreadRuntimeHold,
  Turn,
  TurnEvent,
  TurnEventSummary,
  Workspace,
  Worktree,
} from "@heph/protocol"
import { type DaemonRpcClient, RpcCallError } from "./rpc-client.js"
import type { WorkbenchStores } from "./stores.js"

interface Snapshot {
  daemonInstanceId: string
  snapshotSeq: number
  workspaces: Workspace[]
  memories: MemoryEntry[]
  botSuggestions: BotSuggestion[]
  botCheckIns: BotCheckInState[]
  agentProfiles: AgentProfile[]
  channels: Channel[]
  threads: Thread[]
  memberSessions: MemberSession[]
  messages: Message[]
  messageDeliveries?: MessageDelivery[]
  activeHolds?: ThreadRuntimeHold[]
  turns: Turn[]
  turnEvents: TurnEvent[]
  turnEventSummaries?: TurnEventSummary[]
  artifacts: ArtifactRef[]
  gates: DecisionGate[]
  worktrees: Worktree[]
  delegatedTasks: DelegatedTask[]
  delegatedQuestions: DelegatedQuestion[]
  contextHandoffs: ContextHandoff[]
}

// The event socket has no replay. Start buffering before dispatching HTTP.
export async function hydrateStores(
  client: DaemonRpcClient,
  stores: WorkbenchStores,
  isCurrent: () => boolean = () => true,
  newSocket = false,
): Promise<void> {
  const fence = stores.beginHydration(newSocket)
  const current = () => fence.current() && isCurrent()
  let seq: number | undefined
  try {
    let snapshot: Snapshot | undefined
    try {
      snapshot = await client.call<Snapshot>("workbench.snapshot", {})
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          /not registered|unknown method|method not found|unhandled.*workbench\.snapshot/i.test(
            error.message,
          )
        )
      )
        throw error
    }
    if (!current()) return
    // Minimal RPC fixtures return [] or undefined for unimplemented methods.
    if (snapshot === undefined || Array.isArray(snapshot)) {
      stores.turnHistory.reset()
      await hydrateLegacy(client, stores, current)
      if (current())
        await hydrateActivity(
          client,
          stores,
          stores.thread.getSnapshot(),
          current,
        )
      return
    }
    if (
      !Number.isSafeInteger(snapshot.snapshotSeq) ||
      !snapshot.daemonInstanceId
    )
      throw new Error("Invalid workbench snapshot")
    await hydrateActivity(client, stores, snapshot.threads, current, snapshot)
    if (!current()) return
    stores.workspace.set(() => Object.freeze(snapshot.workspaces))
    stores.memories.set(() => Object.freeze(snapshot.memories ?? []))
    stores.botSuggestions.set(() =>
      Object.freeze(snapshot.botSuggestions ?? []),
    )
    stores.botCheckIns.set(() => Object.freeze(snapshot.botCheckIns ?? []))
    stores.agent.set(() => Object.freeze(snapshot.agentProfiles))
    stores.channel.set(() => Object.freeze(snapshot.channels))
    stores.thread.set(() => Object.freeze(snapshot.threads))
    stores.memberSession.set(() => Object.freeze(snapshot.memberSessions))
    stores.message.set(() => Object.freeze(snapshot.messages))
    stores.turn.set(() => Object.freeze(snapshot.turns))
    stores.turnEvent.set(() => Object.freeze(snapshot.turnEvents))
    stores.artifact.set(() => Object.freeze(snapshot.artifacts))
    stores.gate.set(() => Object.freeze(snapshot.gates))
    stores.worktree.set(() => Object.freeze(snapshot.worktrees))
    stores.delegatedTask.set(() =>
      Object.freeze(snapshot.delegatedTasks.filter((t) => !t.detachedAt)),
    )
    stores.delegatedQuestion.set(() =>
      Object.freeze(snapshot.delegatedQuestions),
    )
    stores.contextHandoff.set(() => Object.freeze(snapshot.contextHandoffs))

    seq = snapshot.snapshotSeq
    if (client.acceptSnapshot?.(snapshot.daemonInstanceId, seq) === false) {
      stores.turnHistory.reset()
      seq = Number.POSITIVE_INFINITY
    } else stores.turnHistory.seed(client, snapshot)
  } finally {
    fence.finish(seq)
  }
}

async function hydrateLegacy(
  client: DaemonRpcClient,
  stores: WorkbenchStores,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const workspaces = await client.call<Workspace[]>("workspace.list")
  if (!isCurrent()) return
  stores.workspace.set(() => Object.freeze(workspaces))

  const agentLists = await Promise.all(
    (workspaces.length ? workspaces : [undefined]).map((ws) =>
      client
        .call<AgentProfile[]>("agent.list", {
          workspaceId: ws?.id,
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
  stores.agent.set(() =>
    Object.freeze([
      ...new Map(agentLists.flat().map((a) => [a.id, a])).values(),
    ]),
  )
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
  stores.delegatedTask.set(() =>
    Object.freeze(delegatedTaskLists.flat().filter((t) => !t.detachedAt)),
  )
  stores.delegatedQuestion.set(() =>
    Object.freeze(delegatedQuestionLists.flat()),
  )
}

export function watchSynchronization(
  stores: WorkbenchStores,
  refresh: (url: string, newSocket: boolean) => void,
) {
  let online = false
  return stores.daemon.subscribe(() => {
    const { endpoint, state, missedEvents } = stores.daemon.getSnapshot()
    const opened = !online && state === "online"
    online = state === "online"
    if (online && endpoint && (opened || missedEvents))
      refresh(endpoint.url, opened)
  })
}

// Only fetch activity missing from the snapshot. Later reads of supplied
// collections would mix states from different event sequences.
async function hydrateActivity(
  client: DaemonRpcClient,
  stores: WorkbenchStores,
  threads: readonly Thread[],
  current: () => boolean,
  snapshot?: Snapshot,
) {
  async function list<T>(
    method: string,
    params: Record<string, string>,
  ): Promise<T[]> {
    try {
      const rows = await client.call<T[]>(method, params)
      return Array.isArray(rows) ? rows : []
    } catch (error) {
      if (error instanceof RpcCallError && error.code === -32601) return []
      throw error
    }
  }
  const deliveries: MessageDelivery[][] = []
  const workers = snapshot?.messageDeliveries ? 0 : Math.min(8, threads.length)
  let next = 0
  const [holds] = await Promise.all([
    snapshot?.activeHolds ?? list<ThreadRuntimeHold>("acp.listActiveHolds", {}),
    ...Array.from({ length: workers }, async () => {
      while (current() && next < threads.length) {
        const i = next++
        deliveries[i] = await list<MessageDelivery>("delivery.list", {
          threadId: threads[i].id,
        })
      }
    }),
  ])
  if (!current()) return
  stores.activeHolds.set(() => holds.filter((h) => h.backgroundTaskCount > 0))
  stores.messageDeliveries.set(
    () => snapshot?.messageDeliveries ?? deliveries.flat(),
  )
}
