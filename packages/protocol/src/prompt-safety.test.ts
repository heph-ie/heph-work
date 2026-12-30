import { describe, expect, it } from "vitest"
import { escapePromptTags, quoteSlashCommands } from "./index.js"

describe("quoteSlashCommands", () => {
  it("neutralizes leading and mid-line slash commands without breaking paths or URLs", () => {
    expect(quoteSlashCommands("/compact")).toBe("/\u2060compact")
    expect(quoteSlashCommands("Please run /review next")).toBe(
      "Please run /\u2060review next",
    )
    expect(quoteSlashCommands("line1\n/plan\nline3")).toBe(
      "line1\n/\u2060plan\nline3",
    )
    expect(quoteSlashCommands("edit foo/bar/baz.ts")).toBe(
      "edit foo/bar/baz.ts",
    )
    expect(quoteSlashCommands("see https://example.com/a/b")).toBe(
      "see https://example.com/a/b",
    )
    expect(quoteSlashCommands("open /etc/hosts")).toBe("open /etc/hosts")
  })

  it("is idempotent when called multiple times", () => {
    const once = quoteSlashCommands("/compact and /review\n/plan")
    const twice = quoteSlashCommands(once)
    expect(once).toBe("/\u2060compact and /\u2060review\n/\u2060plan")
    expect(twice).toBe(once)
    expect(twice).not.toContain("/\u2060\u2060")
  })
})

it("escapes reserved prompt tags with attributes and mixed case exactly once", () => {
  const escaped = escapePromptTags(
    '<Owner_Request id="1"></quoted_room_history><p>',
  )
  expect(escaped).toBe('<\\Owner_Request id="1"><\\/quoted_room_history><p>')
  expect(escapePromptTags(escaped)).toBe(escaped)
})
