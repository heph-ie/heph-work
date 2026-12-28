/** @vitest-environment jsdom */
import type { DecisionGate, Turn } from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { en } from "../i18n/en.js"
import type { ActivitySegment, ToolTraceSummary } from "../lib/turn-segments.js"
import { createWorkbenchStores } from "../stores.js"
import { TurnStream } from "./TurnStream.js"
import { WorkLog } from "./WorkLog.js"

let stores = createWorkbenchStores()
vi.mock("../app-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-context.js")>()),
  useApp: () => ({ stores, t: en, preferences: { timeFormat: "24h" } }),
}))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  stores = createWorkbenchStores()
})
const turn: Turn = {
  id: "turn",
  threadId: "thread",
  memberSessionId: "session",
  agentProfileId: "agent",
  triggerSequence: 1,
  status: "running",
  handedOff: false,
  createdAt: "2026-12-28T12:00:00Z",
}
const tool: ToolTraceSummary = {
  id: "tc",
  name: "Bash",
  status: "in_progress",
  target: "pnpm test",
  rawInputPreview: '{"cmd":"pnpm test"}',
  resultDetail: null,
  resultExcerpt: null,
}
const segment: ActivitySegment = {
  kind: "activity",
  id: "segment",
  events: [],
  thinkingText: "Checking tests",
  tools: [tool],
  isTail: true,
}
const props = {
  segment,
  turn,
  isRunning: true,
  gates: [],
  defaultExpanded: false,
}

it("shows elapsed time and a local tool only at the live frontier", () => {
  const view = render(<WorkLog {...props} />)
  const live = screen.getByTestId("thinking-state")
  expect(live.querySelector(".lucide-terminal")).toBeTruthy()
  expect(live.querySelector(".lucide-globe")).toBeNull()
  expect(screen.getByTestId("thinking-elapsed").textContent).toMatch(/^\d+s$/)
  view.rerender(<WorkLog {...props} segment={{ ...segment, isTail: false }} />)
  expect(screen.queryByTestId("thinking-state")).toBeNull()
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")
})

it("retains manual expansion on completion and remount", () => {
  const disclosure = new Map<string, boolean>()
  const view = render(<WorkLog {...props} disclosure={disclosure} />)
  fireEvent.click(screen.getByRole("button"))
  const settled = (
    <WorkLog
      {...props}
      disclosure={disclosure}
      isRunning={false}
      turn={{ ...turn, status: "completed", durationMs: 14000 }}
    />
  )
  view.rerender(settled)
  expect(screen.getByText("Worked 14s · 2 steps")).toBeTruthy()
  expect(screen.getByTestId("thinking-block-turn")).toBeTruthy()
  view.unmount()
  render(settled)
  expect(screen.getByTestId("thinking-block-turn")).toBeTruthy()
})

it("groups completed reads and exposes failure details with matching approval", () => {
  const read = {
    ...tool,
    name: "Read",
    status: "completed" as const,
    id: "read",
  }
  const failed = {
    ...tool,
    status: "failed" as const,
    resultDetail: "failure details",
  }
  const gate: DecisionGate = {
    id: "gate",
    title: "Run tests",
    threadId: turn.threadId,
    workspaceId: "ws",
    turnId: turn.id,
    kind: "permission",
    status: "resolved",
    payload: { toolCallId: "tc" },
    resolution: { outcome: "approved" },
    createdAt: turn.createdAt,
  }
  render(
    <WorkLog
      {...props}
      isRunning={false}
      defaultExpanded
      gates={[gate]}
      segment={{ ...segment, tools: [read, { ...read, id: "read2" }, failed] }}
    />,
  )
  expect(screen.getByText("Read 2 files")).toBeTruthy()
  const row = screen.getByTestId("tool-trace-item-tc")
  expect(row.querySelector(".text-status-fail-fg")).toBeTruthy()
  expect(
    within(row).getByTestId("tool-approval-chip-gate").textContent,
  ).toContain(en.approved)
  fireEvent.click(within(row).getByRole("button"))
  expect(screen.getByText("failure details")).toBeTruthy()
  expect(screen.getByText('{"cmd":"pnpm test"}')).toBeTruthy()
})

it("keeps activity between prose blocks and replaces corrected text exactly once", () => {
  stores.turn.set(() => [turn])
  const { container } = render(<TurnStream compact threadId={turn.threadId} />)
  expect(screen.getAllByTestId("thinking-state")).toHaveLength(1)
  act(() =>
    stores.turnEvent.set(() => [
      {
        id: "a",
        kind: "text_delta",
        payload: { text: "First" },
        sequence: 1,
        turnId: turn.id,
        createdAt: turn.createdAt,
      },
      {
        id: "b",
        kind: "thinking",
        payload: { text: "Plan" },
        sequence: 2,
        turnId: turn.id,
        createdAt: turn.createdAt,
      },
    ]),
  )
  fireEvent.click(
    within(screen.getByTestId("thinking-state")).getByRole("button"),
  )
  act(() =>
    stores.turnEvent.set((events) => [
      ...events,
      {
        id: "c",
        kind: "text_delta",
        payload: { text: "Last" },
        sequence: 3,
        turnId: turn.id,
        createdAt: turn.createdAt,
      },
    ]),
  )
  expect(container.textContent).toMatch(/First.*Plan.*Last/)
  expect(screen.queryByTestId("thinking-state")).toBeNull()
  act(() => {
    stores.turn.set(() => [{ ...turn, status: "completed" }])
    stores.message.set(() => [
      {
        id: "reply",
        threadId: turn.threadId,
        sequence: 2,
        authorType: "agent",
        agentProfileId: turn.agentProfileId,
        authorLabel: "Assistant",
        body: "Corrected",
        hopCount: 0,
        createdAt: turn.createdAt,
      },
    ])
  })
  expect(screen.getByText("Corrected")).toBeTruthy()
  expect(container.textContent).toMatch(/Plan.*Corrected/)
  expect(container.textContent).not.toMatch(/First|Last/)
  expect(
    screen
      .getByTestId("copy-msg-reply")
      .parentElement?.classList.contains("opacity-100"),
  ).toBe(true)
})

it("attributes a handoff to the triggering author and the actual recipient", () => {
  const source = {
    id: "source",
    threadId: turn.threadId,
    authorType: "agent" as const,
    authorLabel: "Sender",
    agentProfileId: "sender",
    sequence: 1,
    hopCount: 0,
    body: "Please review",
    createdAt: turn.createdAt,
  }
  stores.message.set(() => [
    source,
    {
      ...source,
      id: "reply",
      authorLabel: "Reviewer",
      agentProfileId: turn.agentProfileId,
      hopCount: 1,
      sequence: 2,
      body: "Reviewed",
    },
  ])
  stores.turn.set(() => [
    { ...turn, triggerMessageId: source.id, status: "completed" },
  ])
  render(<TurnStream compact threadId={turn.threadId} />)
  const strip = within(screen.getByTestId("handoff-strip"))
  expect(strip.getByText("Sender", { selector: "span" })).toBeTruthy()
  expect(strip.getByText("Reviewer")).toBeTruthy()
  expect(
    within(screen.getByTestId("turn-turn")).getByText("Reviewed"),
  ).toBeTruthy()
  expect(
    screen
      .getByTestId("copy-msg-source")
      .parentElement?.classList.contains("opacity-0"),
  ).toBe(true)
})

it("folds a tall human prompt without losing its copy action", () => {
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(260)
  stores.message.set(() => [
    {
      id: "human",
      threadId: turn.threadId,
      authorType: "human",
      authorLabel: "Human",
      sequence: 1,
      hopCount: 0,
      body: "Long prompt line\n".repeat(10).trim(),
      createdAt: turn.createdAt,
    },
  ])
  render(<TurnStream compact threadId={turn.threadId} />)
  const more = screen.getByRole("button", { name: en.showMore })
  expect(more.getAttribute("aria-expanded")).toBe("false")
  fireEvent.click(more)
  const less = screen.getByRole("button", { name: en.showLess })
  expect(less.getAttribute("aria-expanded")).toBe("true")
  fireEvent.click(less)
  expect(screen.getByTestId("copy-msg-human")).toBeTruthy()
  expect(more.getAttribute("aria-expanded")).toBe("false")
})
