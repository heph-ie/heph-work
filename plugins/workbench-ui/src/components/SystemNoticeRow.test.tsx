/** @vitest-environment jsdom */
import type { MessageNotice } from "@heph/protocol"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { dictionaryFor } from "../i18n/index.js"
import { createWorkbenchStores } from "../stores.js"
import { TurnStream } from "./TurnStream.js"

const stores = createWorkbenchStores()
const navigate = vi.fn()
let t = dictionaryFor("en")
vi.mock("../app-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-context.js")>()),
  useApp: () => ({ stores, navigate, t, preferences: { timeFormat: "24h" } }),
}))
afterEach(cleanup)

it.each(["en", "zh-CN"] as const)(
  "prioritizes structured notices over raw bodies in %s",
  (locale) => {
    t = dictionaryFor(locale)
    const childThreadId = "private-child-id"
    const task = { childThreadId, taskId: "private-task-id", title: "Audit" }
    const notices: MessageNotice[] = [
      {
        kind: "fork_created",
        childThreadId,
        childTitle: "Review",
        sourceTurnId: "turn",
        inheritedEventCount: 2,
      },
      {
        kind: "fork_merged",
        sourceThreadId: childThreadId,
        targetThreadId: "parent",
        sourceTitle: "Review",
        summary: "Tests passed",
        hasDelta: true,
      },
      {
        kind: "gate_resolved",
        gateId: "private-gate-id",
        gateKind: "permission",
        outcome: "approved",
      },
      { kind: "context_handoff", toVersion: 3, preview: "Findings" },
      {
        kind: "delegation_started",
        ...task,
        targetAgentName: "Ada",
        targetAgentProfileId: "a",
        isolation: "shared",
      },
      {
        kind: "delegation_question",
        ...task,
        questionId: "private-question-id",
      },
      { kind: "delegation_settled", ...task, status: "completed" },
    ]
    stores.thread.set(() => [
      {
        id: childThreadId,
        channelId: "channel",
        workspaceId: "workspace",
        createdAt: "",
      },
    ])
    stores.message.set(() =>
      notices.map((notice, i) => ({
        id: String(i),
        threadId: "parent",
        sequence: i + 1,
        authorType:
          notice.kind === "gate_resolved" ? "gate_resolution" : "system",
        authorLabel: "System",
        body: '{"private-secret":"ignored"}',
        notice,
        createdAt: "",
        hopCount: 0,
      })),
    )
    const { container } = render(<TurnStream compact threadId="parent" />)
    expect(container.textContent).not.toContain("private-")
    for (const value of [
      t.forkedBranch("Review"),
      t.mergedBranch("Review"),
      "Tests passed",
      t.handoffContext,
      "v3",
      "Findings",
      "Ada",
      t.waitingQuestion,
      t.done,
    ])
      expect(container.textContent).toContain(value)
    expect(container.textContent).not.toContain(t.approved)
    expect(screen.queryByTestId("gate-resolved-notice")).toBeNull()
    expect(
      container.querySelector('[class*="before:"], [class*="after:"]'),
    ).toBeNull()
    expect(container.querySelectorAll('[class*="border-t-"]')).toHaveLength(3)
    const buttons = screen.getAllByRole("button")
    expect(buttons).toHaveLength(5)
    for (const button of buttons) {
      navigate.mockClear()
      fireEvent.click(button)
      expect(navigate).toHaveBeenCalledWith({
        kind: "channel",
        channelId: "channel",
        threadId: childThreadId,
      })
    }
  },
)
