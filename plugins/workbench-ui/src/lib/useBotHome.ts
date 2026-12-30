import type { BotHomeResult, Thread } from "@heph/protocol"
import { formatErrorMessage } from "@heph/ui"
import { useApp } from "../app-context.js"

// Socket events can arrive on either side of the RPC. Never overwrite a
// newer value already projected by the socket.
function addMissing<T extends { id: string }>(
  current: readonly T[],
  rows: readonly T[],
) {
  const known = new Set(current.map((row) => row.id))
  const additions = rows.filter((row) => !known.has(row.id))
  return additions.length ? [...current, ...additions] : current
}

export function useBotHome() {
  const { client, stores, navigate, nav, toast, setInspector, inspector } =
    useApp()

  function switchChat(thread: Thread) {
    if (inspector?.kind === "subagent") setInspector(null)
    navigate({
      kind: "channel",
      channelId: thread.channelId,
      threadId: thread.id,
    })
  }

  async function open(agentId: string, method: "bot.openHome" | "bot.newChat") {
    const generation = client.endpointGeneration
    const from = nav?.route.getSnapshot()
    try {
      const home = await client.call<BotHomeResult>(method, { agentId })
      if (
        generation !== client.endpointGeneration ||
        from !== nav?.route.getSnapshot() ||
        !stores.agent
          .getSnapshot()
          .some((agent) => agent.id === agentId && !agent.archivedAt)
      )
        return
      stores.workspace.set((prev) => addMissing(prev, [home.workspace]))
      stores.channel.set((prev) => addMissing(prev, [home.channel]))
      stores.thread.set((prev) => addMissing(prev, home.threads))
      switchChat(home.thread)
    } catch (error) {
      if (generation === client.endpointGeneration)
        toast.show({ title: formatErrorMessage(error), tone: "fail" })
    }
  }

  return {
    openBotHome: (agentId: string) => open(agentId, "bot.openHome"),
    newChat: (agentId: string) => open(agentId, "bot.newChat"),
    switchChat,
  }
}
