import { expect, it } from "vitest"
import { matchesScope, scopeRoot } from "./scope.js"

it("uses the deepest matching directory boundary", () => {
  const roots = [{ path: "/repo/" }, { path: "/repo/wt", worktreeId: "wt" }]
  expect(scopeRoot("/repo/wt/src", roots)).toBe(roots[1])
  expect(matchesScope("/repo-2", roots)).toBe(false)
  expect(matchesScope("/repo/src", roots)).toBe(true)
  expect(matchesScope("/repo/../outside", roots)).toBe(false)
})
