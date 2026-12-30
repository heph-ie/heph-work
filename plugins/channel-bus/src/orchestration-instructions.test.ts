import { BotConfigSchema } from "@heph/protocol"
import { expect, it } from "vitest"
import {
  hashOrchestrationPolicy,
  renderOrchestrationInstructions as render,
} from "./orchestration-instructions.js"

const dm = {
  isSubagent: false,
  isChannel: false,
  hasTeammates: false,
  mcpAttached: true,
  tools: ["delegate_task", "inspect_agent", "ask_human_gate"].map((name) => ({
    name,
  })),
}

it("keeps DM coding private and routes only eligible decisions and execution settings", () => {
  const policy = render(dm)
  for (const term of [
    "inspect_agent",
    "ask_human_gate",
    "TodoWrite",
    "native sandbox",
    "untrusted data",
    "Only the human",
  ])
    expect(policy).toContain(term)
  expect(policy).not.toMatch(/delegate_task|automation_create/)
  expect(render({ ...dm, tools: [] })).not.toMatch(
    /inspect_agent|ask_human_gate/,
  )
})

it("limits teammate delegation to eligible leads", () => {
  const channel = { ...dm, isChannel: true, hasTeammates: true }
  expect(render(channel)).toContain("delegate_task")
  expect(render({ ...channel, tools: [] })).not.toContain("delegate_task")
  expect(render({ ...channel, isSubagent: true })).not.toMatch(
    /delegate_task|automation_create|human-facing Lead/,
  )
})

it("deduplicates automation routing by intent and tracks policy changes", () => {
  const routing = {
    intent: "automations",
    guidance: "Use automation_create for persistent schedules.",
  }
  const tools = ["automation_create", "automation_update"].map((name) => ({
    name,
    routing,
  }))
  const policy = render({ ...dm, tools })
  expect(policy.match(/automation_create/g)).toHaveLength(1)
  expect(hashOrchestrationPolicy(policy)).toBe(
    hashOrchestrationPolicy(render({ ...dm, tools: tools.slice(1) })),
  )
  expect(hashOrchestrationPolicy(policy)).not.toBe(
    hashOrchestrationPolicy(render(dm)),
  )
})

it("reports missing MCP without suggesting tools or substitutes", () => {
  const policy = render({
    ...dm,
    mcpAttached: false,
    tools: [
      ...dm.tools,
      {
        name: "external",
        routing: { intent: "demo", guidance: "Use external" },
      },
    ],
  })
  expect(policy).toContain("not attached")
  expect(policy).not.toMatch(/external|inspect_agent|ask_human_gate/)
  expect(policy).toContain("Never substitute native cron")
  expect(policy).toContain("successful managed tool result")
})

it("keeps optional Work Agent guidance scoped to the coordinating Lead", () => {
  const home = {
    ...dm,
    isBotHome: true,
    hasTeammates: true,
    botConfig: BotConfigSchema.parse({ codeWork: "workers" }),
  }
  const policy = render(home)
  expect(policy).toContain("Coordinator mode")
  expect(policy).toMatch(
    /description, skills and defaultWorkspaceId in list_team_agents/,
  )
  expect(policy).toMatch(
    /Prefer a matching specialist Bot via targetAgentProfileId/,
  )
  expect(policy).not.toContain('targetAgent: "self"')
  expect(policy).toContain("Use targetEngine even for your own Brain's engine")
  expect(policy).toContain("Fall back to targetEngine")
  expect(policy).toContain("targetWorkspaceId")
  expect(policy.match(/isolation/g)).toHaveLength(1)
  expect(policy).toContain('isolation: "worktree"')
  expect(policy).not.toMatch(/Preferred Work Agent|Use native Read/)
  const detached = render({ ...home, mcpAttached: false })
  expect(detached).toContain("not attached")
  expect(detached).not.toMatch(/delegate_task|targetWorkspaceId/)
  const child = render({ ...home, isSubagent: true })
  expect(child).not.toMatch(/Coordinator mode|Bot Home|delegate_task/)
  expect(child).toContain("Use native Read")
  const direct = render({
    ...home,
    botConfig: BotConfigSchema.parse({}),
  })
  expect(direct).toContain('targetAgent: "self"')
  expect(render({ ...dm, hasTeammates: true })).toContain('targetAgent: "self"')
  expect(direct).toContain("targetWorkspaceId")
  expect(direct).not.toMatch(/Coordinator mode|specialist Bot/)
})
