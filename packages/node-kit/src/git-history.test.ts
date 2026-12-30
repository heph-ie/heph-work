import { expect, it } from "vitest"
import { parseGitLog } from "./git-history.js"

it.each([40, 64])(
  "preserves empty fields, punctuation and parents for %i-digit object IDs",
  (n) => {
    const root = "a".repeat(n)
    const merge = "b".repeat(n)
    const other = "c".repeat(n)
    const name = "作者\t|"
    const email = "a+b@example.org"
    const date = "2026-01-01T00:00:00Z"
    const subject = "merge\tfeat|修复\x1f"
    const output = [
      merge,
      `${root} ${other}`,
      name,
      email,
      date,
      subject,
      root,
      "",
      name,
      email,
      date,
      "",
      "",
    ].join("\0")
    expect(parseGitLog(output)).toEqual([
      {
        sha: merge,
        parents: [root, other],
        authorName: name,
        authorEmail: email,
        authoredAt: date,
        subject,
      },
      {
        sha: root,
        parents: [],
        authorName: name,
        authorEmail: email,
        authoredAt: date,
        subject: "",
      },
    ])
  },
)

it("rejects truncated and malformed records", () => {
  expect(parseGitLog("")).toEqual([])
  expect(() => parseGitLog("truncated")).toThrow(/Incomplete/)
  expect(() => parseGitLog("broken\0\0\0\0\0\0")).toThrow(/object ID/)
})
