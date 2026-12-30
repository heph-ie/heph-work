import { expect, it } from "vitest"
import {
  AgentCreateSchema,
  AgentPatchSchema,
  BotConfigSchema,
  isBotProfile,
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
  expect(BotConfigSchema.parse({})).toEqual({ codeWork: "self" })
  const botConfig = { codeWork: "workers" }
  expect(
    AgentCreateSchema.parse({ name: "Planner", providerId: "pi", botConfig })
      .botConfig,
  ).toEqual(botConfig)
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
