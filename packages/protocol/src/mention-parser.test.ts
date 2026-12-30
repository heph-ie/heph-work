import { expect, it } from "vitest"
import { isAgentAvailable, resolveMentions } from "./index.js"

const alex = { id: "workspace-id", name: "Alex" }
const other = { id: "global-id", name: "alex" }
const reviewer = { id: "reviewer-id", name: "Alex Chen" }

it("selects only live workspace and global agents", () => {
  const agent = {
    ...alex,
    kind: "role" as const,
    providerId: "pi",
    permissionPolicy: "ask" as const,
    createdAt: "now",
  }
  expect(isAgentAvailable(agent, "ws")).toBe(true)
  expect(isAgentAvailable({ ...agent, workspaceId: "ws" }, "ws")).toBe(true)
  expect(isAgentAvailable({ ...agent, workspaceId: "other" }, "ws")).toBe(false)
  expect(isAgentAvailable({ ...agent, archivedAt: "today" }, "ws")).toBe(false)
  expect(isAgentAvailable(undefined, "ws")).toBe(false)
})

it("requires a single ID to disambiguate a same-name mention in either order", () => {
  for (const members of [
    [alex, other],
    [other, alex],
  ]) {
    expect(() => resolveMentions("@Alex", members)).toThrow(/ambiguous.*ID/i)
    expect(resolveMentions("@ALEX", members, [other.id])).toEqual([other])
    expect(resolveMentions("@workspace-id", members)).toEqual([alex])
  }
})

it("prefers IDs over names and deduplicates explicit and prose recipients", () => {
  const members = [alex, reviewer, { id: "third", name: alex.id }]
  expect(
    resolveMentions("@workspace-id @alex chen @Alex Chen", members, [
      "unknown",
      alex.id,
    ]),
  ).toEqual([alex, reviewer])
})

it("ignores ambiguous mentions in Markdown code and partial matches", () => {
  expect(
    resolveMentions("`@Alex` @alex-longer\n~~~\n@alex\n~~~\n@alex chen", [
      alex,
      other,
      reviewer,
    ]),
  ).toEqual([reviewer])
})

it("keeps delegation labels distinct from member mentions with overlapping names", () => {
  const members = [alex, reviewer]
  const labels = ["Alex Chen"]
  expect(
    resolveMentions("让@Alex Chen", members, [], undefined, labels),
  ).toEqual([])
  expect(
    resolveMentions("@Alex Chen @alex", members, [], undefined, labels),
  ).toEqual([alex])
  expect(
    resolveMentions("@Alex Chen", members, [reviewer.id], undefined, labels),
  ).toEqual([reviewer])
})
