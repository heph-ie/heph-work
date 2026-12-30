import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BotConfigSchema } from "@heph/protocol"
import { openStore } from "@heph/store"
import { expect, it, onTestFinished, vi } from "vitest"
import { createBotFiles } from "./bot-files.js"

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "bot-files-"))
  const store = openStore(":memory:")
  const logger = vi.fn()
  const files = createBotFiles(store, home, logger)
  const unsubscribe = store.events.subscribe(files.onEvent)
  onTestFinished(async () => {
    unsubscribe()
    await files.flush()
    store.close()
    await rm(home, { recursive: true, force: true })
  })
  const { id } = store.agents.create({
    name: "Planner",
    providerId: "pi",
    systemPrompt: "Organize tasks",
    botConfig: BotConfigSchema.parse({ memoryEnabled: true }),
  })
  const root = join(home, "bots", id)
  const memory = {
    scope: "bot",
    agentProfileId: id,
    title: "Tone",
    body: "Keep it\nshort",
    category: "preference",
    createdBy: "human",
  } as const
  return { id, root, store, files, memory, logger, home }
}

it("projects only committed active entries and clears obsolete files", async () => {
  const { id, root, store, files, memory, logger } = await fixture()
  const entry = store.memories.save(memory)
  await files.flush()
  await expect(readdir(root)).rejects.toMatchObject({ code: "ENOENT" })
  await mkdir(root, { recursive: true })
  store.agents.openHome(id, root)
  await files.refresh(id)
  const readMemory = () => readFile(join(root, "MEMORY.md"), "utf8")
  const readSoul = () => readFile(join(root, "SOUL.md"), "utf8")
  expect(await readSoul()).toBe("Organize tasks")
  expect(await readMemory()).toContain(
    `## preference\n\n- Tone: Keep it short (${entry.updatedAt})`,
  )
  expect(() =>
    store.orchestrator.transaction(() => {
      store.memories.forget(entry.id)
      throw new Error("abort")
    }),
  ).toThrow("abort")
  await files.flush()
  expect(await readMemory()).toContain("Tone")
  store.agents.update(id, { systemPrompt: "Plan ahead" })
  store.memories.forget(entry.id)
  await files.flush()
  expect(await readSoul()).toBe("Plan ahead")
  expect(await readMemory()).not.toContain("Tone")
  store.memories.restore(entry.id)
  await files.flush()
  expect(await readMemory()).toContain("Tone")
  store.memories.delete(entry.id)
  await files.flush()
  expect(await readMemory()).not.toContain("Tone")
  store.agents.update(id, {
    systemPrompt: "",
    botConfig: BotConfigSchema.parse({}),
  })
  await files.flush()
  expect(await readdir(root)).toEqual([])
  expect(logger).not.toHaveBeenCalled()
})

it("logs a redirected home without leaking files or blocking commits", async () => {
  const { root, store, files, memory, logger, home } = await fixture()
  await mkdir(join(home, "bots"))
  await symlink(home, root, "junction")
  const { id } = store.memories.save(memory)
  await files.flush()
  expect(store.memories.get(id)).toMatchObject(memory)
  expect(await readdir(home)).toEqual(["bots"])
  expect(logger).toHaveBeenCalledOnce()
})
