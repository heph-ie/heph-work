import { describe, expect, it } from "vitest"
import {
  isPermissionNativeMode,
  isReadonlyNativeMode,
  mapAccessLevelToNativeMode,
  type PermissionPolicy,
} from "./index.js"

const cases: [string, PermissionPolicy, string[]][] = [
  ["claude-code", "readonly", ["plan", "default"]],
  ["claude-code", "ask", ["default"]],
  ["claude-code", "accept_edits", ["acceptEdits", "accept_edits"]],
  [
    "claude-code",
    "full_access",
    ["bypassPermissions", "bypass_permissions", "dontAsk"],
  ],
  ["codex", "readonly", ["read-only", "readonly"]],
  ["codex", "ask", ["on-request", "read-only", "default"]],
  ["codex", "accept_edits", ["auto", "workspace-write"]],
  ["codex", "full_access", ["full-access", "danger-full-access"]],
  ["antigravity", "readonly", ["default"]],
  ["antigravity", "ask", ["default"]],
  ["antigravity", "accept_edits", ["auto_edit", "auto"]],
  ["antigravity", "full_access", ["yolo"]],
]
const modes = cases.flatMap(([, , ids]) => ids)

describe("native permission modes", () => {
  it.each(cases)(
    "maps %s %s by priority and returns the first original id",
    (provider, level, ids) => {
      for (const [index, id] of ids.entries()) {
        const first = `  ${id.toUpperCase()} `
        const offered = [...ids.slice(index + 1).reverse(), first, id]
        expect(
          mapAccessLevelToNativeMode(
            ` ${provider.toUpperCase()} `,
            level,
            offered,
          ),
        ).toBe(first)
      }
      expect(mapAccessLevelToNativeMode(provider, level, [])).toBeUndefined()
      expect(
        mapAccessLevelToNativeMode(
          provider,
          level,
          modes.filter((id) => !ids.includes(id)),
        ),
      ).toBeUndefined()
    },
  )
  it.each([
    "opencode",
    "pi",
    "generic",
    "",
    "claude",
    "fake-claude-code",
    "codex2",
    "my-antigravity",
    "constructor",
    "__proto__",
  ])("fails closed for %s", (provider) => {
    for (const level of [
      "readonly",
      "ask",
      "accept_edits",
      "full_access",
    ] as const) {
      expect(mapAccessLevelToNativeMode(provider, level, modes)).toBeUndefined()
    }
  })
  it("hides permission tiers but keeps interaction modes available", () => {
    for (const id of [
      ...modes,
      "accept-edits",
      "dont_ask",
      "auto-edit",
      "full_access",
    ]) {
      expect(isPermissionNativeMode("generic", ` ${id.toUpperCase()} `)).toBe(
        id !== "plan",
      )
    }
    for (const id of ["ask-only", "chat", "architect", "my-auto", ""])
      expect(isPermissionNativeMode("codex", id)).toBe(false)
  })
  it("only treats exact readonly ids as readonly", () => {
    for (const id of ["read-only", "readonly", "plan", "ask-only"])
      expect(isReadonlyNativeMode(` ${id.toUpperCase()} `)).toBe(true)
    for (const id of ["default", "read_only", "planning", "auto", ""])
      expect(isReadonlyNativeMode(id)).toBe(false)
  })
})
