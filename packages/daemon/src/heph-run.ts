import { randomUUID } from "node:crypto"
import type {
  Channel,
  DaemonEventEnvelope,
  Message,
  MessageDelivery,
  PostHumanMessageResult,
  Thread,
  Turn,
  Workspace,
} from "@heph/protocol"
import type { DaemonClient } from "./client-connection.js"
import { resolveAgent, resolveWorkspace } from "./heph-actions.js"

interface PostOptions {
  workspace?: string
  agent?: string
  thread?: string
  worktree?: boolean
  prompt: string
}

async function prepareThread(
  client: DaemonClient,
  options: PostOptions,
  signal?: AbortSignal,
) {
  if (!options.prompt.trim())
    throw new Error("Provide a prompt with -p or stdin.")
  let thread: Thread | undefined
  let expectedAgentId: string | undefined
  let workspace: Workspace
  if (options.thread !== undefined) {
    // Thread ids are globally unique. Allow -t even outside the workspace.
    const snapshot = await client.rpc<{
      channels: Channel[]
      threads: Thread[]
      workspaces: Workspace[]
    }>("workbench.snapshot", {}, signal)
    thread = snapshot.threads.find((t) => t.id === options.thread)
    const owner = snapshot.workspaces.find((w) => w.id === thread?.workspaceId)
    if (!thread || !owner) throw new Error("Thread not found.")
    expectedAgentId =
      thread.activeAgentProfileId ??
      snapshot.channels.find((c) => c.id === thread?.channelId)?.leadAgentId
    workspace =
      options.workspace === undefined
        ? owner
        : await resolveWorkspace(client, options.workspace, signal)
    if (workspace.id !== owner.id)
      throw new Error("Thread belongs to another workspace.")
  } else {
    workspace = await resolveWorkspace(client, options.workspace, signal)
  }
  const workspaceId = workspace.id
  if (!thread || options.agent !== undefined) {
    const agent = await resolveAgent(client, workspaceId, options.agent, signal)
    if (!agent) throw new Error("Select an available agent with -a <agent-id>.")
    expectedAgentId = agent.id
    if (!thread) {
      const title = options.prompt.trim().split("\n", 1)[0].slice(0, 80)
      const channel = await client.rpc<Channel>(
        "channel.create",
        {
          workspaceId,
          kind: "dm",
          name: agent.name,
          leadAgentId: agent.id,
          memberAgentIds: [agent.id],
        },
        signal,
      )
      thread = await client.rpc<Thread>(
        "thread.create",
        {
          workspaceId,
          channelId: channel.id,
          title,
          activeAgentProfileId: agent.id,
        },
        signal,
      )
    } else if (thread.activeAgentProfileId !== agent.id) {
      await client.rpc(
        "thread.switchAgent",
        agent.kind === "engine"
          ? { threadId: thread.id, providerId: agent.providerId }
          : { threadId: thread.id, agentProfileId: agent.id },
        signal,
      )
    }
  }
  if (options.worktree && !thread.worktreeId) {
    await client.rpc(
      "worktree.create",
      {
        workspaceId,
        threadId: thread.id,
        repoPath: thread.repoPath ?? workspace.rootPath,
      },
      signal,
    )
  }
  if (!expectedAgentId) throw new Error("Thread has no execution agent.")
  return { thread, expectedAgentId }
}

function dispatch(
  client: DaemonClient,
  threadId: string,
  expectedAgentId: string,
  body: string,
  authorName?: string,
  signal?: AbortSignal,
) {
  return client.rpc<PostHumanMessageResult>(
    "channels.postHumanMessage",
    { threadId, expectedAgentId, body, authorName, deliveryMode: "queue" },
    signal,
  )
}

export async function postMessage(client: DaemonClient, options: PostOptions) {
  const { thread, expectedAgentId } = await prepareThread(client, options)
  const { messageId, queued, dispatchedTurns } = await dispatch(
    client,
    thread.id,
    expectedAgentId,
    options.prompt,
    undefined,
    AbortSignal.timeout(600_000),
  )
  return {
    workspaceId: thread.workspaceId,
    channelId: thread.channelId,
    threadId: thread.id,
    messageId,
    queued,
    turnIds: dispatchedTurns.map((turn) => turn.id),
  }
}

interface Output {
  write(s: string): unknown
}

function terminal(turn: Turn) {
  return ["completed", "failed", "cancelled"].includes(turn.status)
}

export async function runPrompt(
  client: DaemonClient,
  options: PostOptions & { json?: boolean; timeout?: string },
  io: { stdout: Output; stderr: Output },
) {
  const ms = Number(options.timeout ?? 600) * 1000
  if (!Number.isFinite(ms) || ms < 1 || ms > 2147483647)
    throw new Error("Invalid --timeout in seconds.")
  const controller = new AbortController()
  const { signal } = controller
  const timeoutError = new Error(
    "Turn timed out. The daemon may still be running it.",
  )
  const timer = setTimeout(() => controller.abort(timeoutError), ms)
  let threadId: string | undefined
  let turnId: string | undefined
  let unsubscribe: (() => void) | undefined
  try {
    const { thread, expectedAgentId } = await prepareThread(
      client,
      options,
      signal,
    )
    threadId = thread.id
    // The daemon can hold the POST until completion. Correlate its live
    // message before the response arrives, even for identical queued prompts.
    const author = `heph-${randomUUID()}`
    const settled = Promise.withResolvers<Turn>()
    let messageId: string | undefined
    function observeDelivery(delivery?: MessageDelivery) {
      if (
        !delivery ||
        delivery.authorName !== author ||
        delivery.threadId !== threadId
      )
        return
      if (
        delivery.status === "paused" ||
        delivery.status === "cancelled" ||
        delivery.status === "failed"
      ) {
        settled.reject(
          new Error(
            delivery.errorMessage ?? `Message delivery ${delivery.status}.`,
          ),
        )
      }
    }
    function onEvent(event: DaemonEventEnvelope) {
      const payload = event.payload as {
        turn?: Turn
        message?: Message
        delivery?: MessageDelivery
      } | null
      if (event.type === "delivery.updated") observeDelivery(payload?.delivery)
      if (
        event.type === "message.appended" &&
        event.threadId === threadId &&
        payload?.message?.authorLabel === author
      ) {
        messageId = payload.message.id
        return
      }
      const turn = payload?.turn
      if (
        turn &&
        turn.threadId === threadId &&
        messageId &&
        turn.triggerMessageId === messageId
      )
        turnId = turn.id
      if (!turnId || event.turnId !== turnId) return
      if (options.json) io.stdout.write(`${JSON.stringify(event)}\n`)
      if (turn && terminal(turn)) settled.resolve(turn)
    }
    unsubscribe = await client.subscribeEvents(
      onEvent,
      (error) => controller.abort(error),
      signal,
    )
    if (!options.json) io.stderr.write(`Thread ${threadId}\n`)
    signal.throwIfAborted()
    signal.addEventListener("abort", () => settled.reject(signal.reason), {
      once: true,
    })
    dispatch(client, threadId, expectedAgentId, options.prompt, author, signal)
      .then((result) => {
        messageId = result.messageId
        observeDelivery(result.delivery)
        const turn = result.dispatchedTurns[0]
        if (turn) {
          turnId = turn.id
          if (terminal(turn)) settled.resolve(turn)
        } else if (!result.queued)
          settled.reject(new Error("No turn was dispatched."))
      })
      .catch(settled.reject)
    const turn = await settled.promise
    const reply = turn.completedReply ?? ""
    if (options.json) {
      io.stdout.write(
        `${JSON.stringify({ type: "summary", threadId, turnId: turn.id, status: turn.status, reply })}\n`,
      )
    } else if (turn.status === "completed") {
      io.stdout.write(reply.endsWith("\n") ? reply : `${reply}\n`)
    } else io.stderr.write(`Turn ${turn.status}.\n`)
    return turn.status === "completed" ? 0 : 1
  } catch (error) {
    if (options.json) {
      const status = signal.reason === timeoutError ? "timeout" : "error"
      io.stdout.write(
        `${JSON.stringify({ type: "summary", threadId, turnId, status })}\n`,
      )
    }
    throw signal.reason ?? error
  } finally {
    clearTimeout(timer)
    unsubscribe?.()
    controller.abort()
  }
}
