/** @vitest-environment jsdom */
import { cleanup, render } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { resolveContextUsage } from "../lib/context-usage.js"
import { AgentAvatar } from "./AgentAvatar.js"

afterEach(cleanup)
const props = { name: "Claude", providerId: "claude-code" }
function info(used: number) {
  return resolveContextUsage(
    {
      threadId: "thread",
      agentProfileId: "agent",
      contextUsage: { used, size: 100, updatedAt: "now" },
    },
    [],
  )
}
it.each([
  ["engine", 31, "run"],
  ["role", 70, "warn"],
  ["role", 91, "fail"],
] as const)("draws the %s ring at %i%%", (kind, percent, status) => {
  const { container, queryByTestId } = render(
    <AgentAvatar
      {...props}
      kind={kind}
      contextUsage={info(percent)}
      ringBg="var(--bg-page)"
    />,
  )
  const ring = container.querySelector(`svg[data-context-percent="${percent}"]`)
  expect(ring?.getAttribute("width")).toBe("36")
  const arc = ring?.querySelector("circle:last-child")
  expect(arc?.getAttribute("stroke")).toBe(`var(--status-${status}-dot)`)
  expect(arc?.getAttribute("transform")).toBe("rotate(-90 18 18)")
  expect(Number(arc?.getAttribute("stroke-dashoffset"))).toBeCloseTo(
    34 * Math.PI * (1 - percent / 100),
  )
  const badge = queryByTestId("agent-avatar-badge")
  if (kind === "role")
    expect(badge?.style.boxShadow).toContain("var(--bg-page)")
  else expect(badge).toBeNull()
})
it("omits the ring for empty usage and xs avatars", () => {
  const { container } = render(
    <>
      <AgentAvatar {...props} />
      <AgentAvatar {...props} kind="engine" size="xs" contextUsage={info(50)} />
      <AgentAvatar {...props} size="xs" contextUsage={info(50)} />
    </>,
  )
  expect(container.querySelector("[data-context-percent]")).toBeNull()
})
