import { expect, it } from "vitest"
import {
  AgentCreateSchema,
  AgentPatchSchema,
  BotConfigSchema,
  isBotProfile,
  isProjectAllowedForBot,
  isProjectWorkspace,
  personaConfigHash,
  WorkspaceSchema,
} from "./index.js"

it("defaults workspaces to project and distinguishes Bots from engines", () => {
  const project = WorkspaceSchema.parse({
    id: "p",
    name: "P",
    rootPath: "/p",
    createdAt: "now",
  })
  expect(project.kind).toBe("project")
  expect(isProjectWorkspace(project)).toBe(true)
  expect(isProjectWorkspace({ kind: "bot_home" })).toBe(false)
  expect(isBotProfile({ kind: "role" })).toBe(true)
  expect(isBotProfile({ kind: "engine" })).toBe(false)
})

it("validates optional Work Agent execution settings on create and patch", () => {
  const defaults = { projectAccess: "all", memoryEnabled: false }
  expect(BotConfigSchema.parse({})).toEqual({ ...defaults, codeWork: "self" })
  const botConfig = { codeWork: "workers" }
  expect(
    AgentCreateSchema.parse({ name: "Planner", providerId: "pi", botConfig })
      .botConfig,
  ).toEqual({ ...defaults, ...botConfig })
  for (const worker of [
    { providerId: " " },
    { providerId: "pi", configOptions: { unrecognized: "a" } },
    { providerId: "pi", permissionPolicy: "admin" },
  ]) {
    expect(
      AgentPatchSchema.safeParse({ botConfig: { ...botConfig, worker } })
        .success,
    ).toBe(false)
  }
})

it("normalizes skill names and binds the project and skill set to the persona", () => {
  const hash = (skillNames?: string[], defaultWorkspaceId?: string) =>
    personaConfigHash({
      providerId: "pi",
      permissionPolicy: "ask",
      botConfig: BotConfigSchema.parse({ skillNames, defaultWorkspaceId }),
    })
  expect(hash([])).toBe(hash())
  expect(hash(["b", "a"])).toBe(hash([" a ", "b", "a"]))
  expect(hash(["a"])).not.toBe(hash(["b"]))
  expect(hash(["a"], "p")).not.toBe(hash(["a"], "q"))
  expect(() => hash([" "])).toThrow()
  expect(() => hash(Array(33).fill("x"))).toThrow()
  expect(() => hash([], "")).toThrow()
})

it("defaults to unrestricted access and keeps check-ins opt-in", () => {
  const bot = (config: unknown) => ({
    kind: "role" as const,
    botConfig: BotConfigSchema.parse(config),
  })
  expect(bot({ checkIns: {} }).botConfig.checkIns).toEqual({
    enabled: false,
    intervalMinutes: 60,
  })
  expect(isProjectAllowedForBot(undefined, "p")).toBe(true)
  expect(isProjectAllowedForBot(bot({}), "p")).toBe(true)
  const none = bot({ projectAccess: "none" })
  expect(isProjectAllowedForBot(none, "p")).toBe(false)
  expect(isProjectAllowedForBot({ ...none, kind: "engine" }, "p")).toBe(true)
  const selected = bot({
    projectAccess: "selected",
    allowedWorkspaceIds: ["p", "p"],
  })
  expect(selected.botConfig.allowedWorkspaceIds).toEqual(["p"])
  expect(isProjectAllowedForBot(selected, "p")).toBe(true)
  expect(isProjectAllowedForBot(selected, "q")).toBe(false)
  expect(isProjectAllowedForBot(bot({ projectAccess: "selected" }), "p")).toBe(
    false,
  )
  for (const checkIns of [
    { intervalMinutes: 14 },
    { intervalMinutes: 1441 },
    { quietHours: { start: "25:00", end: "08:00" } },
  ]) {
    expect(() => bot({ checkIns })).toThrow()
  }
  expect(() => bot({ allowedWorkspaceIds: Array(65).fill("p") })).toThrow()
})

it("binds project access and memory to persona independently of scheduling", () => {
  const hash = (config: unknown) =>
    personaConfigHash({
      providerId: "pi",
      permissionPolicy: "ask",
      botConfig: BotConfigSchema.parse(config),
    })
  const selected = {
    projectAccess: "selected",
    allowedWorkspaceIds: ["p", "q"],
  }
  expect(hash({})).not.toBe(hash({ memoryEnabled: true }))
  expect(hash({})).not.toBe(hash({ projectAccess: "none" }))
  expect(hash({})).toBe(hash({ checkIns: { enabled: true } }))
  expect(hash(selected)).toBe(
    hash({ ...selected, allowedWorkspaceIds: ["q", "p"] }),
  )
  expect(hash(selected)).not.toBe(
    hash({ ...selected, allowedWorkspaceIds: ["p"] }),
  )
})
