import type { AppContextValue } from "../../app-context.js"
import type { CommandResultMessage } from "../../stores.js"

let commandResultId = 0

export async function executeCommand(
  { client, stores, t, toast }: AppContextValue,
  {
    name,
    args,
    channelId,
    threadId,
    workspaceId,
  }: {
    name: string
    args: string
    channelId?: string
    threadId: string
    workspaceId: string
  },
) {
  const generation = client.endpointGeneration
  const endpoint = stores.daemon.getSnapshot().endpoint?.url
  const result = await client.call<{
    ok: boolean
    text?: string
    card?: CommandResultMessage["card"]
    error?: string
  }>("commands.execute", {
    name,
    args,
    channelId,
    threadId: threadId || undefined,
    workspaceId,
  })
  if (
    client.endpointGeneration !== generation ||
    stores.daemon.getSnapshot().endpoint?.url !== endpoint
  )
    return
  if (result.ok === false || result.error) {
    throw new Error(result.error || t.requestFailed)
  }
  const body =
    result.text || JSON.stringify(result.card?.payload, null, 2) || t.done
  if (!threadId) {
    toast.show({ title: body, tone: "done" })
    return
  }
  const sequence = stores.message
    .getSnapshot()
    .reduce(
      (last, m) =>
        m.threadId === threadId ? Math.max(last, m.sequence) : last,
      0,
    )
  const message: CommandResultMessage = {
    id: `local-command-${++commandResultId}`,
    threadId,
    sequence,
    authorType: "system",
    authorLabel: `/${name}`,
    body,
    hopCount: 0,
    createdAt: new Date().toISOString(),
    card: result.card ?? {
      kind: "command",
      name,
      payload: result.text,
    },
  }
  stores.commandResult.set((items) => [...items, message])
}
