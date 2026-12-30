import { lstat, rm } from "node:fs/promises"
import { join } from "node:path"
import type { Logger } from "@heph/kernel"
import { writeFileAtomic } from "@heph/node-kit/fs"
import type { MemoryEntry, StoreDomainEvent } from "@heph/protocol"
import type { HephStore } from "@heph/store"

function memoryMarkdown(entries: MemoryEntry[]) {
  const lines = ["# Memory"]
  for (const [category, items] of Map.groupBy(entries, (e) => e.category)) {
    lines.push("", `## ${category}`, "")
    for (const { title, body, updatedAt } of items) {
      const text = `${title}: ${body}`.replace(/\s+/g, " ")
      lines.push(`- ${text} (${updatedAt})`)
    }
  }
  return `${lines.join("\n")}\n`
}

async function project(path: string, content?: string) {
  if (content?.trim()) await writeFileAtomic(path, content)
  else await rm(path, { force: true })
}

export function createBotFiles(
  store: HephStore,
  homeDir: string,
  logger: Logger,
) {
  const bots = join(homeDir, "bots")
  let pending = Promise.resolve()

  async function write(agentProfileId: string) {
    const agent = store.agents.get(agentProfileId)
    if (agent?.kind !== "role") return
    const root = join(bots, agent.id)
    // Only project to an existing, private home. Never follow a redirected home.
    try {
      for (const path of [bots, root]) {
        if (!(await lstat(path)).isDirectory()) {
          throw new Error("Expected a Bot Home directory")
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    const entries = store.memories.list({ scope: "bot", agentProfileId })
    const memory =
      agent.botConfig?.memoryEnabled || entries.length
        ? memoryMarkdown(entries)
        : undefined
    await project(join(root, "MEMORY.md"), memory)
    await project(join(root, "SOUL.md"), agent.systemPrompt)
  }

  // Serialize post-commit writes so a slow save cannot undo a later forget.
  function refresh(id: string) {
    pending = pending
      .then(() => write(id))
      .catch((error) => {
        logger(`Could not project files for Bot ${id}`, error)
      })
    return pending
  }

  function onEvent(event: StoreDomainEvent) {
    if (event.type === "agent_profile.updated") {
      void refresh(event.payload.agentProfile.id)
    } else if (event.type === "memory_entry.upserted") {
      const { agentProfileId } = event.payload.memoryEntry
      if (agentProfileId) void refresh(agentProfileId)
    } else if (
      event.type === "memory_entry.deleted" &&
      event.payload.agentProfileId
    ) {
      void refresh(event.payload.agentProfileId)
    }
  }

  return { refresh, onEvent, flush: () => pending }
}
