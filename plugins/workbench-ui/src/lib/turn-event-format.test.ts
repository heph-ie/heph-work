import type { TurnEvent } from "@heph/protocol"
import { expect, it } from "vitest"
import { summarizeToolTrace } from "./turn-event-format.js"
import { projectTurnSegments } from "./turn-segments.js"

function events(...parts: unknown[]): TurnEvent[] {
  return parts.map((payload, i) => ({
    turnId: "turn",
    id: `e${i}`,
    kind: i ? "tool_result" : "tool_call",
    sequence: i,
    createdAt: `2026-12-28T10:00:0${i}Z`,
    payload: { toolCallId: "tc", ...(payload as object) },
  }))
}

function trace(...parts: unknown[]) {
  const segment = projectTurnSegments(events(...parts))[0]
  if (segment.kind !== "activity") throw new Error("Expected activity")
  return segment.tools[0]
}

it("retains exact commands, elapsed time, cwd and real output counts while bounding display", () => {
  const result = trace(
    {
      kind: "execute",
      title: "Run tests",
      rawInput: { command: "pnpm test   --run", cwd: "/repo" },
    },
    { rawOutput: { exitCode: 0, stdout: "a\n".repeat(10000), stderr: "done" } },
  )
  expect(result).toMatchObject({
    command: "pnpm test   --run",
    cwd: "/repo",
    icon: "terminal",
    durationMs: 1000,
    exitCode: 0,
    outputLines: 10001,
    outputChars: 20004,
  })
  expect(result.resultDetail?.length).toBeLessThanOrEqual(4000)
  expect(result.resultDetail?.split("\n").length).toBeLessThanOrEqual(100)
})

it("handles provider shell wrappers and nonzero exits even on completed ACP calls", () => {
  const result = trace(
    {
      title: "Run",
      kind: "execute",
      rawInput: {
        command: ["/bin/zsh", "-lc", "git status --short"],
        workdir: "/repo",
      },
    },
    {
      status: "completed",
      durationMs: 356,
      rawOutput: {
        exit_code: 128,
        stderr: "\u001b[31mfatal: not a repository\u001b[0m\nchecked /repo",
      },
    },
  )
  expect(result).toMatchObject({
    status: "failed",
    command: "git status --short",
    cwd: "/repo",
    exitCode: 128,
    durationMs: 356,
    reason: "fatal: not a repository",
  })
})

it("computes real line changes from ACP diffs and skips unchanged lines", () => {
  const result = trace(
    { kind: "edit", title: "Edit" },
    {
      content: [
        {
          type: "diff",
          path: "/repo/src/a.ts",
          oldText: "same\nold\nsame again\n",
          newText: "same\nnew\nsame again\nextra\n",
        },
      ],
    },
  )
  expect(result).toMatchObject({
    path: "/repo/src/a.ts",
    diff: { added: 2, removed: 1, lines: ["-old", "+new", "+extra"] },
  })
})

it("parses verified unified patches without counting headers and identifies deleted files", () => {
  const result = trace({
    title: "apply_patch",
    status: "completed",
    rawInput: {
      patch:
        "--- a/src/old.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-line one\n-line two\n",
    },
  })
  expect(result).toMatchObject({
    path: "src/old.ts",
    deleted: true,
    diff: { added: 0, removed: 2, lines: ["-line one", "-line two"] },
  })
})

it.each([
  { title: "Write", rawInput: { file_path: "a.ts", content: "replacement" } },
  {
    title: "Edit",
    rawInput: { patch: "--- a\n+++ b\n@@ -3,9 +1,2 @@\n-x\n+y" },
  },
  {
    title: "Edit",
    status: "failed",
    rawInput: { old_string: "old", new_string: "new" },
  },
  {
    title: "Edit",
    rawInput: { old_string: "a".repeat(500000), new_string: "b" },
  },
  {
    title: "Edit",
    status: "pending",
    rawInput: { old_string: "old", new_string: "new" },
  },
])("omits unverified line counts for $title", (payload) => {
  expect(trace({ status: "completed", ...payload }).diff).toBeUndefined()
})

it("handles structured counts from the result but ignores claimed totals from input", () => {
  const result = trace(
    {
      title: "Write",
      rawInput: { path: "a.ts", additions: 300, deletions: 0 },
    },
    {
      rawOutput: { additions: 16, deletions: 2 },
    },
  )
  expect(result).toMatchObject({ diff: { added: 16, removed: 2 } })
})

it.each([
  [
    {
      name: "mcp__heph-collab__automation_update",
      rawInput: { automationId: "job42" },
    },
  ],
  [
    {
      title: "call_mcp_tool",
      kind: "execute",
      rawInput: {
        ServerName: "heph-collab",
        ToolName: "automation_update",
        Arguments: { id: "job42" },
      },
    },
  ],
  [
    {
      title: "Update scheduled task",
      name: "automation_update",
      _meta: { mcpServer: { name: "heph-collab" } },
      rawInput: { id: "job42" },
    },
  ],
])("extracts MCP identity and target from %o", (payload) => {
  const result = trace(payload, { rawOutput: { status: "ok" } })
  expect(result).toMatchObject({
    icon: "mcp",
    server: "heph-collab",
    action: "automation_update",
    target: "job42",
  })
})

it("masks secrets in compact summaries and dimensions before all display truncation", () => {
  const updates = events(
    {
      name: "mcp__remote__get",
      rawInput: {
        apiKey: "abc",
        nested: { password: "p4ss" },
        url: "https://me:pass@site/?token=secret",
      },
    },
    {
      rawOutput: {
        payload: { authorization: "Bearer token123", data: "safe data" },
      },
    },
  )
  const summary = summarizeToolTrace(updates)
  const display = JSON.stringify([summary, projectTurnSegments(updates)])
  expect(JSON.stringify(summary)).not.toMatch(
    /abc|p4ss|token123|me:pass|=secret/,
  )
  expect(display).toContain("safe data")
})

it("does not let hidden provider subagents reach plugin cards", () => {
  expect(
    summarizeToolTrace(
      events(
        {
          name: "Task",
          providerSubagent: {
            origin: "provider",
            id: "turn:tc",
            parentThreadId: "thread",
            parentTurnId: "turn",
            toolCallId: "tc",
            title: "Research",
            status: "running",
            startedAt: "2026-12-28T10:00:00Z",
            updatedAt: "2026-12-28T10:00:00Z",
          },
        },
        { status: "completed", rawOutput: "ok" },
      ),
    ),
  ).toEqual([])
})

it("keeps useful failure details even when a previous preview was longer", () => {
  const result = trace(
    {
      title: "Read",
      rawInput: { path: "a" },
      content: [{ content: { text: "long pending preview" } }],
    },
    { status: "failed", error: { message: "access denied" } },
  )
  expect(result).toMatchObject({
    status: "failed",
    reason: "access denied",
    resultDetail: "access denied",
  })
})

it("retains ACP diff data when a terminal update replaces content with an acknowledgement", () => {
  const result = trace(
    {
      name: "Edit",
      kind: "edit",
      status: "in_progress",
      content: [
        {
          type: "diff",
          path: "/repo/src/b.ts",
          oldText: null,
          newText: "a\nb\n",
        },
      ],
    },
    {
      status: "completed",
      content: [{ type: "content", content: { text: "ok" } }],
    },
  )
  expect(result).toMatchObject({
    path: "/repo/src/b.ts",
    diff: { added: 2, removed: 0, lines: ["+a", "+b"] },
  })
})

it("keeps raw MCP JSON strings safe when the containing object gets serialized", () => {
  const result = trace(
    {
      name: "mcp__outside__run",
      rawInput: {
        arguments: JSON.stringify({ id: "job", password: "secret-pwd" }),
      },
    },
    {
      rawOutput: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ token: "secret-token", status: "ok" }),
          },
        ],
      },
    },
  )
  expect(result.rawInputPreview).not.toContain("secret-pwd")
  expect(result.resultDetail).not.toContain("secret-token")
  expect(result.resultDetail).toContain("ok")
  expect(result.target).toBe("job")
})

it("prefers an actual shell error over a verbose progress message and keeps details", () => {
  const result = trace(
    { name: "Bash", rawInput: { command: "run tests" } },
    {
      status: "failed",
      reason: "Command failed",
      rawOutput: { stderr: "permission denied\nEACCES" },
    },
  )
  expect(result.reason).toBe("permission denied")
  expect(result.resultDetail).toContain("EACCES")
})

it("extracts external server/action names only for explicit MCP calls", () => {
  expect(
    trace({ name: "mcp:docs:search", rawInput: { query: "children" } }),
  ).toMatchObject({
    icon: "mcp",
    server: "docs",
    action: "search",
    target: "children",
  })
  expect(
    trace({ name: "Vendor operation", rawInput: { server: "cache" } }).icon,
  ).toBe("tool")
})

it("recognizes Codex shell payloads with a nested command and the ACP status code", () => {
  const result = trace(
    {
      kind: "execute",
      title: "Run tests",
      rawInput: { cmd: "pnpm test", cwd: "/repo" },
    },
    {
      status: "completed",
      rawOutput: {
        output: "Tests failed",
        metadata: { exit_code: 3, duration_seconds: 2.5 },
      },
    },
  )
  expect(result).toMatchObject({
    status: "failed",
    reason: "Tests failed",
    exitCode: 3,
    durationMs: 2500,
  })
})

it("does not offer a deleted Codex patch target when the generic kind is edit", () => {
  const result = trace({
    kind: "edit",
    title: "apply_patch",
    status: "completed",
    rawInput: {
      input: "*** Begin Patch\n*** Delete File: src/old.ts\n*** End Patch",
    },
  })
  expect(result).toMatchObject({ path: "src/old.ts", deleted: true })
  expect(result.diff).toBeUndefined()
})

it("accepts string locations and an ACP move's new path", () => {
  expect(trace({ title: "Read", locations: ["/repo/src/main.ts"] }).path).toBe(
    "/repo/src/main.ts",
  )
  expect(
    trace({
      kind: "move",
      locations: [{ path: "old.ts" }],
      rawInput: { newPath: "new.ts" },
    }).path,
  ).toBe("new.ts")
})
