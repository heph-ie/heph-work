/** @vitest-environment jsdom */
import type { DecisionGate, Turn, TurnEvent } from "@heph/protocol"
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
import {
  type ActivitySegment,
  projectTurnSegments,
  type ToolTraceSummary,
} from "../lib/turn-segments.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { TurnStream } from "./TurnStream.js"
import { WorkLog } from "./WorkLog.js"

let stores = createWorkbenchStores()
const openDiff = vi.fn()
const openFiles = vi.fn()
vi.mock("../app-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-context.js")>()),
  useApp: () => ({
    stores,
    openDiff,
    openFiles,
    t: en,
    preferences: { timeFormat: "24h" },
  }),
}))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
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
  events: [
    {
      id: "segment",
      kind: "thinking",
      turnId: "turn",
      sequence: 2,
      payload: { text: "Checking tests" },
      createdAt: "2026-12-28T12:01:00Z",
    },
    {
      id: "tool",
      kind: "tool_call",
      turnId: "turn",
      sequence: 3,
      payload: {},
      createdAt: "2026-12-28T12:01:14Z",
    },
  ],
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
  vi.useFakeTimers()
  vi.setSystemTime("2026-12-28T12:01:16Z")
  const view = render(<WorkLog {...props} />)
  const live = screen.getByTestId("thinking-state")
  expect(live.querySelector(".lucide-terminal")).toBeTruthy()
  expect(live.querySelector(".lucide-globe")).toBeNull()
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("16s")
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
      turn={{ ...turn, status: "completed", durationMs: 74000 }}
    />
  )
  view.rerender(settled)
  expect(screen.getByText(/Worked 14s/)).toBeTruthy()
  expect(disclosure.get("thread:turn:segment")).toBe(true)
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
    path: "a.ts",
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
      segment={{
        ...segment,
        tools: [read, { ...read, id: "read2", path: "b.ts" }, failed],
      }}
    />,
  )
  expect(screen.getByText("Read 2 files", { selector: "summary" })).toBeTruthy()
  const row = screen.getByTestId("tool-trace-item-tc")
  expect(row.querySelector(".text-status-fail-fg")).toBeTruthy()
  expect(
    within(row).getByTestId("tool-approval-chip-gate").textContent,
  ).toContain(en.approved)
  fireEvent.click(within(row).getByRole("button"))
  expect(
    within(row).getByText("failure details", { selector: "pre" }),
  ).toBeTruthy()
  expect(screen.getByText('{"cmd":"pnpm test"}')).toBeTruthy()
})

it("keeps activity between prose blocks through settlement even when the canonical reply differs", () => {
  stores.turn.set(() => [turn])
  const { container } = render(<TurnStream compact threadId={turn.threadId} />)
  expect(screen.getByTestId("thinking-state").textContent).toContain(
    en.thinking,
  )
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
  expect(screen.queryByText("Corrected")).toBeNull()
  expect(container.textContent).toMatch(/First.*Plan.*Last/)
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
  const handoff = screen.getByTestId("handoff-strip")
  expect(handoff.className).not.toMatch(/before:|after:/)
  const strip = within(handoff)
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
  const row = screen.getByTestId("human-msg-human")
  const clip = '[class*="max-h-[220px]"]'
  expect(row.querySelector(clip)).toBeTruthy()
  const more = screen.getByRole("button", { name: en.showMore })
  expect(more.getAttribute("aria-expanded")).toBe("false")
  fireEvent.click(more)
  expect(row.querySelector(clip)).toBeNull()
  const less = screen.getByRole("button", { name: en.showLess })
  expect(less.getAttribute("aria-expanded")).toBe("true")
  fireEvent.click(less)
  expect(screen.getByTestId("copy-msg-human")).toBeTruthy()
  expect(more.getAttribute("aria-expanded")).toBe("false")
})

function activity(...tools: object[]): ActivitySegment {
  const events: TurnEvent[] = tools.map((tool, i) => ({
    id: `e${i}`,
    turnId: turn.id,
    kind: "tool_call",
    sequence: i,
    payload: { toolCallId: `t${i}`, status: "completed", ...tool },
    createdAt: `2026-12-28T12:01:0${i}Z`,
  }))
  const entry = projectTurnSegments(events)[0]
  if (entry.kind !== "activity") throw new Error("Expected activity")
  return entry
}
const context = { workspaceId: "ws", channelId: "ch", worktreePath: "/repo" }
const settled = {
  ...props,
  ...context,
  isRunning: false,
  defaultExpanded: true,
}

function approval(id: string, toolCallId?: string): DecisionGate {
  return {
    id,
    title: "Read sources",
    kind: "permission",
    status: "resolved",
    turnId: turn.id,
    threadId: turn.threadId,
    workspaceId: context.workspaceId,
    payload: toolCallId ? { toolCallId } : {},
    resolution: { outcome: "allow_once" },
    createdAt: turn.createdAt,
  }
}

it("keeps each approval on its target when repeated reads share one row", () => {
  const read = (path: string) => ({ title: "Read", rawInput: { path } })
  render(
    <WorkLog
      {...settled}
      gates={[approval("first", "t0"), approval("again", "t2")]}
      segment={activity(read("a.ts"), read("b.ts"), read("a.ts"))}
    />,
  )
  const repeated = screen.getByText("×2").parentElement
  expect(repeated).toBe(screen.getByText("a.ts").parentElement)
  const approvals = screen.getAllByText(en.approved)
  expect(approvals).toHaveLength(2)
  for (const chip of approvals) expect(chip.parentElement).toBe(repeated)
})

it("can render a standalone resolved permission without activity events", () => {
  render(
    <WorkLog
      {...settled}
      segment={{ ...segment, events: [], thinkingText: "", tools: [] }}
      gates={[approval("orphan")]}
    />,
  )
  expect(screen.getByText("Read sources")).toBeTruthy()
  expect(screen.getByTestId("tool-approval-chip-orphan").textContent).toBe(
    en.approved,
  )
})

it.each(["empty", "text_delta", "thinking"] as const)(
  "shows resolved permissions once with no tool call (%s), then attaches a late call",
  (kind) => {
    stores.turn.set(() => [{ ...turn, status: "completed" }])
    stores.gate.set(() => [
      approval("missing", "t0"),
      { ...approval("anonymous"), status: "cancelled" },
      { ...approval("pending"), status: "pending" },
      { ...approval("question"), kind: "question" },
    ])
    if (kind !== "empty")
      stores.turnEvent.set(() => [
        { ...segment.events[0], kind, payload: { text: "Checked" } },
      ])
    render(<TurnStream compact threadId={turn.threadId} />)
    expect(screen.getByTestId("tool-approval-chip-missing").textContent).toBe(
      en.approved,
    )
    expect(screen.getByTestId("tool-approval-chip-anonymous").textContent).toBe(
      en.cancelled,
    )
    expect(screen.getAllByTestId(/^tool-approval-chip-/)).toHaveLength(3)
    const late = activity({ title: "Read", rawInput: { path: "a.ts" } })
    act(() => stores.turnEvent.set((events) => [...events, ...late.events]))
    const row = screen.getByTestId("tool-trace-item-t0")
    expect(within(row).getByTestId("tool-approval-chip-missing")).toBeTruthy()
    expect(screen.getAllByTestId(/^tool-approval-chip-/)).toHaveLength(3)
  },
)

it("uses the dock as the only waiting indicator for pending gates", () => {
  render(
    <WorkLog
      {...props}
      gates={[{ ...approval("pending"), status: "pending" }]}
    />,
  )
  expect(screen.queryByTestId("thinking-state")).toBeNull()
  expect(screen.queryByText(en.waitingForInput)).toBeNull()
})

it("shows a single expandable receipt for a resolved question in a collapsed log", () => {
  const gate = {
    ...approval("decision"),
    kind: "question" as const,
    payload: { question: "Which file?" },
    resolution: { outcome: "answered", answer: "private" },
  }
  render(<WorkLog {...settled} defaultExpanded={false} gates={[gate]} />)
  const receipt = screen.getByTestId("tool-approval-chip-decision")
  expect(receipt.textContent).toBe(en.answered)
  const details = receipt.closest("details")
  expect(details?.open).toBe(false)
  fireEvent.click(screen.getByText("Read sources"))
  expect(details?.open).toBe(true)
  expect(details?.textContent).toContain("Which file?")
  expect(details?.textContent).not.toContain("private")
})

it("updates file links when the workspace root arrives or changes", () => {
  const read = activity({ title: "Read", rawInput: { path: "/repo/a.ts" } })
  render(<WorkLog {...settled} worktreePath={undefined} segment={read} />)
  expect(screen.queryByRole("button")).toBeNull()
  const workspace = {
    kind: "project" as const,
    id: "ws",
    name: "Sources",
    rootPath: "/repo",
    createdAt: turn.createdAt,
  }
  act(() => stores.workspace.set(() => [workspace]))
  fireEvent.click(screen.getByRole("button", { name: "a.ts" }))
  expect(openFiles).toHaveBeenCalledWith({
    ...context,
    threadId: turn.threadId,
    filePath: "a.ts",
  })
  act(() => stores.workspace.set(() => [{ ...workspace, rootPath: "/other" }]))
  expect(screen.queryByRole("button")).toBeNull()
})

it("drops only deleted thread disclosures and clears the rest on daemon reset", () => {
  const disclosure = stores.workLogDisclosure
  const view = render(<WorkLog {...props} disclosure={disclosure} />)
  fireEvent.click(screen.getByRole("button"))
  const other = { ...turn, threadId: "thread-other" }
  view.rerender(<WorkLog {...props} turn={other} disclosure={disclosure} />)
  fireEvent.click(screen.getByRole("button"))
  view.unmount()
  stores.applyEnvelope({
    id: "delete",
    seq: 1,
    type: "thread.deleted",
    workspaceId: context.workspaceId,
    createdAt: turn.createdAt,
    payload: { threadId: turn.threadId, channelId: context.channelId },
  })
  expect([...disclosure]).toEqual([["thread-other:turn:segment", true]])
  stores.resetEphemeral()
  expect(disclosure.size).toBe(0)
})

it("prunes disclosures when a refreshed thread list omits a deleted thread", () => {
  const thread = {
    id: turn.threadId,
    workspaceId: context.workspaceId,
    channelId: context.channelId,
    createdAt: turn.createdAt,
  }
  stores.thread.set(() => [thread, { ...thread, id: "other" }])
  stores.workLogDisclosure.set("thread:turn:segment", true)
  stores.workLogDisclosure.set("other:turn:segment", false)
  stores.thread.set(() => [thread, { ...thread, id: "new" }])
  expect([...stores.workLogDisclosure]).toEqual([["thread:turn:segment", true]])
})

it("keeps disclosure independent across segment and thread changes", () => {
  const disclosure = new Map<string, boolean>()
  const view = render(<WorkLog {...props} disclosure={disclosure} />)
  fireEvent.click(screen.getByRole("button"))
  for (const updates of [
    { turn: { ...turn, threadId: "other" } },
    { segment: { ...segment, id: "next" } },
  ]) {
    view.rerender(<WorkLog {...props} {...updates} disclosure={disclosure} />)
    expect(screen.queryByTestId("thinking-block-turn")).toBeNull()
  }
  view.rerender(<WorkLog {...props} disclosure={disclosure} />)
  expect(screen.getByTestId("thinking-block-turn")).toBeTruthy()
})

it("pauses waiting turns including their expanded running tool indicators", () => {
  const view = render(
    <WorkLog {...settled} turn={{ ...turn, status: "waiting_gate" }} />,
  )
  expect(screen.getByTestId("thinking-state").textContent).toContain(
    en.waitingForInput,
  )
  expect(
    view.container.querySelector('[class*="animate-pulse"], .thinking-shimmer'),
  ).toBeNull()
})

it("deduplicates full read paths, keeps repeats and navigates inside the correct worktree", () => {
  const reads = [
    "/repo/a/src/index.ts",
    "/repo/b/src/index.ts",
    "/repo/a/src/index.ts",
  ].map((path) => ({
    title: "Read",
    locations: [{ path }],
    rawOutput: "private file body",
  }))
  const view = render(
    <WorkLog
      {...settled}
      defaultExpanded={false}
      segment={activity(...reads)}
    />,
  )
  fireEvent.click(screen.getByRole("button", { expanded: false }))
  expect(view.container.textContent).not.toContain("private file body")
  expect(screen.getByText("×2")).toBeTruthy()
  const files = screen.getAllByRole("button", { name: /src\/index.ts/ })
  expect(files).toHaveLength(2)
  fireEvent.click(files[0])
  expect(openFiles).toHaveBeenCalledWith({
    ...context,
    threadId: "thread",
    filePath: "a/src/index.ts",
  })
})

it("keeps distinct search terms and avoids adding repeated hits twice", () => {
  const searches = ["needle", "needle", "thread"].map((pattern, i) => ({
    title: "Grep",
    rawInput: { pattern },
    rawOutput: { matchCount: i < 2 ? 6 : 1 },
  }))
  render(<WorkLog {...settled} segment={activity(...searches)} />)
  const header = screen.getByRole("button", { expanded: true })
  expect(header.textContent).toContain(en.searchedCount(2))
  expect(header.textContent).toContain(en.hitCount(7))
  expect(screen.getAllByText("needle")).toHaveLength(1)
})

it("shows at most eight changed lines and opens the scoped Diff drawer", () => {
  const edit = activity({
    title: "Edit",
    content: [
      {
        type: "diff",
        path: "/repo/src/a.ts",
        oldText: "keep\nold\n",
        newText: `keep\n${"new\n".repeat(13)}`,
      },
    ],
  })
  render(<WorkLog {...settled} defaultExpanded={false} segment={edit} />)
  const row = screen.getByTestId("tool-trace-item-t0")
  expect(row.textContent).toMatch(/\+13.*−1/)
  fireEvent.click(within(row).getByRole("button", { expanded: false }))
  expect(row.querySelector("pre")?.textContent?.split("\n")).toHaveLength(8)
  fireEvent.click(within(row).getByRole("button", { name: en.openDiff }))
  expect(openDiff).toHaveBeenCalledWith({ ...context, threadId: "thread" })
  fireEvent.click(within(row).getByRole("button", { name: en.openFile }))
  expect(openFiles).toHaveBeenCalledWith({
    ...context,
    threadId: "thread",
    filePath: "src/a.ts",
  })
})

it("never offers to open deleted files or invents missing counts", () => {
  const edit = activity({ title: "Delete", rawInput: { path: "/repo/old.ts" } })
  render(<WorkLog {...settled} segment={edit} />)
  const row = screen.getByTestId("tool-trace-item-t0")
  expect(row.textContent).toContain("old.ts")
  expect(row.textContent).not.toMatch(/[+−]\d/)
  expect(within(row).queryByRole("button", { name: en.openFile })).toBeNull()
  expect(within(row).getByRole("button", { name: en.openDiff })).toBeTruthy()
})

it("shows the command stem, exit code and real duration then bounded, masked shell output", () => {
  const bash = activity({
    title: "Bash",
    rawInput: { command: "pnpm test --filter core", cwd: "/repo/dir" },
    durationMs: 1500,
    rawOutput: { exitCode: 0, stdout: `TOKEN=private\n${"x\n".repeat(5000)}` },
  })
  render(<WorkLog {...settled} defaultExpanded={false} segment={bash} />)
  const row = screen.getByTestId("tool-trace-item-t0")
  expect(row.textContent).toContain("pnpm test")
  expect(row.textContent).not.toContain("--filter")
  expect(row.textContent).toContain(en.exitCode(0))
  expect(row.textContent).toContain("1.5s")
  fireEvent.click(within(row).getByRole("button"))
  expect(row.textContent).toContain("pnpm test --filter core")
  expect(row.textContent).toContain(en.workingDirectoryLabel)
  expect(row.textContent).toContain("/repo/dir")
  expect(row.textContent).toContain(en.outputSize(5001, 10015))
  expect(row.textContent).not.toContain("private")
  expect(row.textContent?.length).toBeLessThan(4300)
})

it("renders a redacted MCP invocation and its matching receipt", () => {
  const mcp = activity({
    title: "mcp__heph-collab__automation_update",
    rawInput: { id: "nightly", token: "supersecret" },
    rawOutput: { status: "scheduled", password: "secretpw" },
    durationMs: 340,
  })
  const gate: DecisionGate = {
    id: "gate",
    kind: "permission",
    title: "Review",
    status: "resolved",
    turnId: turn.id,
    threadId: turn.threadId,
    workspaceId: "ws",
    payload: { toolCallId: "t0" },
    resolution: { outcome: "approved" },
    createdAt: turn.createdAt,
  }
  render(
    <WorkLog
      {...settled}
      defaultExpanded={false}
      gates={[gate]}
      segment={mcp}
    />,
  )
  const row = screen.getByTestId("tool-trace-item-t0")
  expect(row.textContent).toMatch(/heph-collab · automation_update.*nightly/)
  expect(row.textContent).toContain("340ms")
  expect(row.textContent).toContain(en.approved)
  fireEvent.click(within(row).getByRole("button"))
  expect(row.textContent).toContain("scheduled")
  expect(row.textContent).not.toMatch(/supersecret|secretpw/)
})

it("exposes the failure target and reason even under a collapsed parent log", () => {
  const failure = activity({
    title: "exec_command",
    status: "failed",
    rawInput: { cmd: "pnpm test --run" },
    rawOutput: { stderr: "Cannot find config\nDetailed error", exitCode: 2 },
  })
  const combined = { ...segment, tools: [...failure.tools, tool] }
  render(<WorkLog {...settled} defaultExpanded={false} segment={combined} />)
  const trace = screen.getByTestId("tool-trace-turn")
  expect(screen.queryByTestId("tool-trace-item-tc")).toBeNull()
  const row = screen.getByTestId("tool-trace-item-t0")
  expect(row.textContent).toContain("pnpm test")
  expect(row.textContent?.match(/pnpm test/g)).toHaveLength(1)
  expect(row.textContent).toContain("Cannot find config")
  expect(row.textContent).not.toContain("Detailed error")
  fireEvent.click(within(row).getByRole("button"))
  expect(row.textContent).toContain("Detailed error")
  fireEvent.click(within(trace).getByRole("button", { expanded: false }))
  expect(screen.getAllByTestId("tool-trace-item-t0")).toHaveLength(1)
})

it("keeps an unknown provider label and status, escaping bounded content and preserving the call ID", () => {
  const unknown = activity({
    title: "Vendor operation",
    toolCallId: "opaque-42",
    rawOutput: `<img src=x onerror=alert(1)>${"a".repeat(50000)}`,
  })
  render(<WorkLog {...settled} defaultExpanded={false} segment={unknown} />)
  const row = screen.getByTestId("tool-trace-item-opaque-42")
  expect(row.textContent).toContain("Vendor operation")
  expect(row.textContent).toContain(en.done)
  fireEvent.click(within(row).getByRole("button"))
  expect(row.textContent).toContain("opaque-42")
  expect(row.textContent).toContain("<img")
  expect(row.querySelector("img")).toBeNull()
  expect(row.textContent?.length).toBeLessThan(4200)
})

it("pins a permission-blocked tool even when no ACP failure update arrives", () => {
  const gate: DecisionGate = {
    id: "blocked",
    kind: "permission",
    title: "Request",
    status: "resolved",
    turnId: turn.id,
    threadId: turn.threadId,
    workspaceId: "ws",
    payload: { toolCallId: "t0" },
    resolution: { outcome: "reject_once", reason: "No write access" },
    createdAt: turn.createdAt,
  }
  const pending = activity({
    title: "Bash",
    status: "pending",
    rawInput: { command: "pnpm test" },
  })
  render(
    <WorkLog
      {...settled}
      gates={[gate]}
      defaultExpanded={false}
      segment={pending}
    />,
  )
  const row = screen.getByTestId("tool-trace-item-t0")
  expect(row.textContent).toContain("No write access")
  expect(row.textContent).toContain("pnpm test")
  expect(row.textContent).toContain(en.denied)
})

it("only needs one disclosure to reach the files in a standalone exploration", () => {
  const read = (path: string) => ({ title: "Read", rawInput: { path } })
  render(
    <WorkLog
      {...settled}
      defaultExpanded={false}
      segment={activity(read("src/a.ts"), read("src/b.ts"))}
    />,
  )
  fireEvent.click(screen.getByRole("button", { name: /Read 2 files/ }))
  expect(
    screen
      .getByRole("button", { name: "src/a.ts" })
      .closest("details:not([open])"),
  ).toBeNull()
})

it("rejects file previews for paths outside the selected workspace", () => {
  const unsafe = activity({
    title: "Read",
    rawInput: { path: "/repo-other/key" },
  })
  render(<WorkLog {...settled} segment={unsafe} />)
  const row = screen.getByTestId("tool-trace-item-t0")
  expect(row.textContent).toContain("/repo-other/key")
  expect(within(row).queryByRole("button")).toBeNull()
})

it("opens settled thinking lazily without losing the completed reply", async () => {
  const completed: Turn = {
    ...turn,
    status: "completed",
    completedReply: "Existing reply",
  }
  stores.turn.set(() => [completed])
  const pending = Promise.withResolvers<unknown>()
  const call = vi.fn().mockReturnValue(pending.promise)
  stores.turnHistory.seed({ call } as unknown as DaemonRpcClient, {
    daemonInstanceId: "daemon",
    snapshotSeq: 4,
    turns: [completed],
    turnEventSummaries: [
      { turnId: turn.id, eventCount: 1, kinds: ["thinking"], toolCount: 0 },
    ],
  })
  expect(call).not.toHaveBeenCalled()
  render(<TurnStream compact threadId={turn.threadId} />)
  expect(screen.getByText("Existing reply")).toBeTruthy()
  expect(call).toHaveBeenCalledTimes(1)
  await act(async () => {
    pending.resolve({
      daemonInstanceId: "daemon",
      snapshotSeq: 4,
      events: [segment.events[0]],
      hasMore: false,
      nextAfterSequence: 1,
    })
    await pending.promise
  })
  expect(screen.getByText("Existing reply")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: en.thought }))
  expect(screen.getByTestId("thinking-block-turn").textContent).toContain(
    "Checking tests",
  )
})
